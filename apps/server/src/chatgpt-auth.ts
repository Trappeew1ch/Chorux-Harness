import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import type { Storage } from "@chorux/storage";
import type { SecretStore } from "@chorux/security";
import { z } from "zod";
import { httpFailure, parseChatGptModels, ProviderFailure } from "@chorux/llm";

const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;

const accountSchema = z.object({
  clientId: z.string().regex(/^oaiapp_[A-Za-z0-9_-]+$/),
  subject: z.string().min(1),
  email: z.string().optional(),
  consentRequired: z.boolean().optional(),
  tokens: z.object({
    access: z.string().min(1),
    refresh: z.string().min(1),
    identity: z.string().min(1),
    expiresAt: z.number(),
    scope: z.string(),
  }).optional(),
});

type Account = z.infer<typeof accountSchema>;

const TERMINAL_REFRESH_ERRORS = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
]);


function hasPlanScope(scope: unknown) {
  if (typeof scope !== "string") return false;
  const granted = scope.split(/\s+/);
  return granted.includes(PLAN_SCOPE) && granted.includes("resource.invoke");
}

async function readJsonObject(response: Response, description: string): Promise<Record<string, unknown>> {
  const body: unknown = await response.json().catch(() => undefined);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error(`ChatGPT returned invalid JSON for ${description}. Try again.`);
  }
  return body as Record<string, unknown>;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type SignIn = { stop: () => void };
const random = () => randomBytes(32).toString("base64url");
const matches = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function isChatGptConnection(id: string): boolean {
  return /^chatgpt(?:_[a-z0-9]{6,32})?$/.test(id);
}

export class ChatGptAuth {
  private accounts = new Map<string, Account | null>();
  private legacyKeychainAccounts = new Set<string>();
  private pending = new Map<string, SignIn>();
  private failures = new Map<string, string>();
  private refreshes = new Map<string, Promise<string>>();
  private signingOut = new Set<string>();
  private readonly request: Fetch;
  private readonly open: (url: string) => Promise<void>;

  constructor(private storage: Storage, private secrets: SecretStore, private directory: string, deps?: {
    request?: Fetch;
    open?: (url: string) => Promise<void>;
  }) {
    this.request = deps?.request ?? ((url, init) => fetch(url, init));
    this.open = deps?.open ?? ((url) => new Promise((resolve, reject) => {
      const command = process.platform === "darwin" ? "/usr/bin/open"
        : process.platform === "win32" ? "rundll32.exe" : "xdg-open";
      const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
      execFile(command, args, { timeout: 8_000 }, (error) => error ? reject(new Error("Could not open the browser for ChatGPT sign-in.")) : resolve());
    }));
  }

  private accountKey(id: string) {
    if (!isChatGptConnection(id)) throw new Error("Invalid ChatGPT connection.");
    return `chatgpt-plan-${id}`;
  }

  private async account(id: string): Promise<Account | null> {
    const key = this.accountKey(id);
    if (this.accounts.has(id)) return this.accounts.get(id) ?? null;
    const file = await readFile(join(this.directory, `${key}.json`), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    const raw = file ?? (this.secrets.platform === "darwin" ? await this.secrets.get(key) : null);
    if (file === null && raw !== null) this.legacyKeychainAccounts.add(id);
    let record: Account | null = null;
    if (raw !== null) {
      try {
        record = accountSchema.parse(JSON.parse(raw));
      } catch {
        this.failures.set(id, "The saved ChatGPT session is unreadable. Sign in again to replace it.");
      }
    }
    this.accounts.set(id, record);
    return record;
  }

  private async save(id: string, account: Account) {
    const key = this.accountKey(id);
    // The macOS security CLI limits interactive line length below the size of an OAuth session.
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    const path = join(this.directory, `${key}.json`);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(account), { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } finally { await unlink(temporary).catch(() => undefined); }
    this.accounts.set(id, account);
    if (this.legacyKeychainAccounts.has(id)) {
      // The persisted file is authoritative even if removing the obsolete copy fails.
      await this.secrets.delete(key).then(
        () => { this.legacyKeychainAccounts.delete(id); },
        () => undefined,
      );
    }
  }

  private hostId() {
    const existing = this.storage.getKV<string | null>("chatgpt:host", null);
    if (existing) return existing;
    const generated = `urn:uuid:${randomUUID()}`;
    this.storage.setKV("chatgpt:host", generated);
    return generated;
  }

  async status(id: string) {
    const account = await this.account(id);
    return {
      connected: Boolean(account?.tokens), pending: this.pending.has(id),
      email: account?.email, error: this.failures.get(id),
    };
  }

  async start(id: string): Promise<void> {
    await this.refreshes.get(id)?.catch(() => undefined);
    const previous = await this.account(id);
    if (this.signingOut.has(id)) throw new Error("Wait for ChatGPT sign-out to complete.");
    if (this.pending.has(id)) return;
    const state = random(), nonce = random(), verifier = random();
    this.failures.delete(id);
    let exchanged = false;
    let timer: ReturnType<typeof setTimeout>;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 45,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (request.method !== "GET" || url.pathname !== "/auth/callback") return new Response(null, { status: 404 });
        const received = url.searchParams.get("state");
        if (!received || !/^[\w-]+$/.test(received) || !matches(state, received) || exchanged) {
          return new Response("This sign-in request is invalid or has already been used.", { status: 400 });
        }
        exchanged = true;
        try {
          const code = url.searchParams.get("code");
          const clientId = url.searchParams.get("client_id") ?? previous?.clientId;
          if (url.searchParams.has("error") || !code) throw new Error("ChatGPT sign-in was cancelled or permission was declined.");
          if (!clientId || !/^oaiapp_[A-Za-z0-9_-]+$/.test(clientId) || (previous && previous.clientId !== clientId)) {
            throw new Error("ChatGPT returned a different or incomplete client registration.");
          }
          const payload = await this.exchange({
            grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect,
          });
          const claims = await this.validateIdentity(payload.id_token, clientId, nonce);
          if (previous && previous.subject !== claims.sub) throw new Error("ChatGPT returned a different account.");
          const registration = { clientId, subject: claims.sub, email: claims.email };
          if (!hasPlanScope(payload.scope)) {
            await this.save(id, { ...registration, consentRequired: true });
            throw new Error("Enable ChatGPT plan usage during sign-in, then try again.");
          }
          await this.save(id, { ...registration, tokens: this.readTokens(payload) });
          return new Response("ChatGPT connected. You can return to Chorux.", { headers: { "cache-control": "no-store" } });
        } catch (error) {
          this.failures.set(id, error instanceof Error ? error.message : "ChatGPT sign-in failed.");
          return new Response("ChatGPT sign-in did not complete. Return to Chorux for details.", { status: 400, headers: { "cache-control": "no-store" } });
        } finally {
          setTimeout(close, 100).unref?.();
        }
      },
    });
    const close = () => {
      clearTimeout(timer);
      if (this.pending.get(id)?.stop === close) this.pending.delete(id);
      void server.stop();
    };
    const redirect = `http://127.0.0.1:${server.port}/auth/callback`;
    const authorize = new URL(`${ISSUER}/api/accounts/authorize`);
    authorize.search = new URLSearchParams({
      client_id: previous?.clientId ?? "dynamic_agent_client",
      ...(previous ? {} : { agent_name_hint: "Chorux" }),
      ...(previous?.email ? { login_hint: previous.email } : {}),
      ...(previous?.consentRequired ? { prompt: "consent" } : {}),
      ...(previous?.tokens?.identity ? { id_token_hint: previous.tokens.identity } : {}),
      ext_agent_host_id: this.hostId(), response_type: "code", redirect_uri: redirect,
      scope: SCOPES, resource: RESOURCE, state, nonce, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    this.pending.set(id, { stop: close });
    timer = setTimeout(() => {
      if (exchanged) return;
      this.failures.set(id, "ChatGPT sign-in expired. Try again.");
      close();
    }, 5 * 60_000);
    timer.unref?.();
    try { await this.open(authorize.href); }
    catch { close(); throw new Error("Could not open the browser for ChatGPT sign-in."); }
  }

  private async exchange(params: Record<string, string>) {
    const response = await this.request(`${ISSUER}/api/accounts/oauth/token`, {
      method: "POST", redirect: "error", body: new URLSearchParams({ ...params, resource: RESOURCE }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      const body = await readJsonObject(response, "the token exchange").catch(() => undefined);
      if (typeof body?.error === "string" && TERMINAL_REFRESH_ERRORS.has(body.error)) {
        throw new ProviderFailure("authorization_expired", "ChatGPT authorization expired. Sign in again.", response.status);
      }
      throw httpFailure("ChatGPT authorization", response.status);
    }
    return readJsonObject(response, "the token exchange");
  }

  private readTokens(body: Record<string, unknown>, previous?: NonNullable<Account["tokens"]>) {
    const scope = typeof body.scope === "string" ? body.scope : previous?.scope ?? "";
    if (!hasPlanScope(scope)) {
      throw new Error("Enable ChatGPT plan usage during sign-in, then try again.");
    }
    if (typeof body.access_token !== "string" || !body.access_token ||
        typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
      throw new Error("ChatGPT returned an incomplete token response.");
    }
    const refresh = typeof body.refresh_token === "string" ? body.refresh_token : previous?.refresh;
    if (!refresh) throw new Error("ChatGPT did not grant a renewable session. Sign in again.");
    return {
      access: body.access_token, refresh, scope,
      identity: previous?.identity ?? body.id_token as string,
      expiresAt: Date.now() + body.expires_in * 1000,
    };
  }

  private async metadata() {
    const response = await this.request(`${ISSUER}/.well-known/openid-configuration`, {
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Could not verify ChatGPT's authentication service.");
    const meta = await readJsonObject(response, "authentication metadata");
    if (meta.issuer !== ISSUER) throw new Error("Unexpected ChatGPT identity issuer.");
    return meta;
  }

  private verifiedEndpoint(value: unknown) {
    const url = typeof value === "string" ? URL.parse(value) : null;
    if (url?.origin !== ISSUER || url.username || url.password) throw new Error("Unexpected ChatGPT authentication endpoint.");
    return url.href;
  }

  private async validateIdentity(token: unknown, clientId: string, nonce: string) {
    const failure = () => new Error("ChatGPT identity verification failed.");
    if (typeof token !== "string") throw failure();
    const [header, payload, signature, ...extra] = token.split(".");
    if (!header || !payload || !signature || extra.length) throw failure();
    let alg: string, kid: string, claims: { iss?: string; aud?: string | string[]; azp?: string; exp?: number; nonce?: string; sub?: string; email?: string };
    try {
      ({ alg, kid } = JSON.parse(Buffer.from(header, "base64url").toString()));
      claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    } catch { throw failure(); }
    if (alg !== "RS256" || typeof kid !== "string" || !claims || claims.iss !== ISSUER || claims.nonce !== nonce
      || typeof claims.sub !== "string" || !claims.sub || typeof claims.exp !== "number" || claims.exp <= Date.now() / 1000) throw failure();
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(clientId) || ((audiences.length > 1 || claims.azp) && claims.azp !== clientId)) throw failure();
    const meta = await this.metadata();
    const response = await this.request(this.verifiedEndpoint(meta.jwks_uri), {
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw failure();
    const { keys } = await readJsonObject(response, "identity verification keys");
    if (!Array.isArray(keys)) throw failure();
    const jwk = keys.find((key) => key?.kid === kid && key.kty === "RSA" && (!key.use || key.use === "sig"));
    if (!jwk || !verify("RSA-SHA256", Buffer.from(`${header}.${payload}`),
        createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(signature, "base64url"))) throw failure();
    return { sub: claims.sub, email: typeof claims.email === "string" ? claims.email : undefined };
  }

  async token(id: string, rejected?: string): Promise<string> {
    if (this.signingOut.has(id)) throw new Error("ChatGPT sign-out is in progress.");
    const pending = this.refreshes.get(id);
    if (pending) return pending;
    const account = await this.account(id);
    if (this.signingOut.has(id)) throw new Error("ChatGPT sign-out is in progress.");
    const running = this.refreshes.get(id);
    if (running) return running;
    if (!account?.tokens) throw new ProviderFailure("authorization", "Sign in with ChatGPT in Settings → Connections.");
    const tokens = account.tokens;
    if (tokens.access !== rejected && tokens.expiresAt > Date.now() + 60_000) return tokens.access;
    if (this.pending.has(id)) throw new Error("Finish ChatGPT sign-in in your browser.");
    const refresh = (async () => {
      try {
        const next = this.readTokens(await this.exchange({
          grant_type: "refresh_token", client_id: account.clientId, refresh_token: tokens.refresh,
        }), tokens);
        await this.save(id, { ...account, tokens: next });
        return next.access;
      } catch (error) {
        if (error instanceof ProviderFailure && error.code === "authorization_expired") {
          const { tokens: _expired, ...registration } = account;
          await this.save(id, registration);
          this.failures.set(id, error.message);
        }
        throw error;
      }
    })();
    this.refreshes.set(id, refresh);
    try { return await refresh; }
    finally { this.refreshes.delete(id); }
  }

  async models(id: string) {
    let token = await this.token(id);
    const get = (access: string) => this.request(`${RESOURCE}/models`, {
      headers: { authorization: `Bearer ${access}`, accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(20_000),
    });
    let res = await get(token);
    if (res.status === 401) { token = await this.token(id, token); res = await get(token); }
    if (!res.ok) throw new Error(`Could not load the ChatGPT model catalog (HTTP ${res.status}).`);
    return parseChatGptModels(await readJsonObject(res, "the model catalog"));
  }

  async signOut(id: string): Promise<boolean> {
    if (this.pending.has(id)) throw new Error("Wait for ChatGPT sign-in to complete.");
    if (this.signingOut.has(id)) throw new Error("ChatGPT sign-out is in progress.");
    this.signingOut.add(id);
    try {
      await this.refreshes.get(id)?.catch(() => undefined);
      const record = await this.account(id);
      if (!record?.tokens) return true;
      const { tokens, ...registration } = record;
      let revoked = false;
      try {
        const meta = await this.metadata();
        const endpoint = this.verifiedEndpoint(meta.revocation_endpoint);
        for (const delay of [0, 500, 1_000]) {
          if (delay) await Bun.sleep(delay);
          const response = await this.request(endpoint, {
            method: "POST", body: new URLSearchParams({
              token: tokens.refresh, token_type_hint: "refresh_token", client_id: record.clientId,
            }), redirect: "error", signal: AbortSignal.timeout(5_000),
          }).catch(() => undefined);
          if (!response || response.status >= 500) continue;
          revoked = response.ok;
          break;
        }
      } catch { /* the Settings UI reports when remote revocation was not confirmed */ }
      await this.save(id, registration);
      this.failures.delete(id);
      return revoked;
    } finally { this.signingOut.delete(id); }
  }

  dispose() {
    for (const attempt of this.pending.values()) attempt.stop();
  }
}
