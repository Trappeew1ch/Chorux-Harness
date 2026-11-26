import { createHash, randomBytes } from "node:crypto";
import { OAuthError, abortError, isAbortError, isJsonObject } from "./errors";
import { startLoopbackListener } from "./oauth-loopback";
import type { McpAuthorization } from "./types";

export interface OAuthClientRegistration {
  clientId: string;
  clientSecret?: string;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
}

export interface OAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  expiresAt?: number;
  scope?: string;
}

export interface OAuthStoredSession {
  client?: OAuthClientRegistration;
  tokens?: OAuthTokenSet;
  authorizationServer?: string;
  authorizationResource?: string;
}

/** Persist values securely; implementations must never write them to logs. */
export interface OAuthTokenStore {
  get(resource: string): Promise<OAuthStoredSession | undefined> | OAuthStoredSession | undefined;
  set(resource: string, session: OAuthStoredSession): Promise<void> | void;
  delete(resource: string): Promise<void> | void;
}

export type BrowserOpener = (url: string) => void | Promise<void>;
export type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface OAuthManagerOptions {
  tokenStore: OAuthTokenStore;
  openBrowser: BrowserOpener;
  fetch?: typeof fetch;
  clientId?: string;
  clientSecret?: string;
  clientName?: string;
  scopes?: string[];
  resourceMetadataUrl?: string;
  /** Canonical OAuth audience when transport URL includes project filters. */
  resourceIdentifier?: string;
  authorizationServers?: string[];
  redirectUri?: string;
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  authorizationTimeoutMs?: number;
  requestTimeoutMs?: number;
  expirySkewMs?: number;
  clock?: () => number;
  randomBytes?: (size: number) => Uint8Array;
}

interface ProtectedResourceMetadata {
  resource: string;
  authorizationServers: string[];
}

interface AuthorizationServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  codeChallengeMethods?: string[];
  responseTypes?: string[];
  grantTypes?: string[];
  tokenAuthMethods?: string[];
}

const EMPTY_SESSION: OAuthStoredSession = {};
const TOKEN_RESPONSE_LIMIT = 1024 * 1024;

/** OAuth 2.1 authorization-code flow with S256 PKCE and refresh, for MCP HTTP. */
export class OAuthManager implements McpAuthorization {
  private readonly store: OAuthTokenStore;
  private readonly openBrowser: BrowserOpener;
  private readonly fetchFn: typeof fetch;
  private readonly clock: () => number;
  private readonly random: (size: number) => Uint8Array;
  private readonly authorizationTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly expirySkewMs: number;
  private readonly metadataCache = new Map<string, Promise<AuthorizationServerMetadata>>();
  private readonly refreshFlights = new Map<string, Promise<OAuthTokenSet | undefined>>();
  private readonly authorizationFlights = new Map<string, Promise<string>>();

  constructor(private readonly options: OAuthManagerOptions) {
    this.store = options.tokenStore;
    this.openBrowser = options.openBrowser;
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.clock = options.clock ?? Date.now;
    this.random = options.randomBytes ?? ((size) => randomBytes(size));
    this.authorizationTimeoutMs = Math.max(1, options.authorizationTimeoutMs ?? 120_000);
    this.requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? 30_000);
    this.expirySkewMs = Math.max(0, options.expirySkewMs ?? 30_000);
  }

  /** Stored-token path used by HTTP transports; it never launches a browser. */
  async getAccessToken(resource: string, signal?: AbortSignal): Promise<string | undefined> {
    const session = await this.store.get(resource) ?? EMPTY_SESSION;
    if (session.tokens && this.isValid(session.tokens)) return session.tokens.accessToken;
    if (!session.tokens?.refreshToken) return undefined;
    return (await this.refresh(resource, signal))?.accessToken;
  }

  /** Refreshes once per resource. invalid_grant clears tokens for re-authorization. */
  refresh(resource: string, signal?: AbortSignal): Promise<OAuthTokenSet | undefined> {
    if (signal?.aborted) return Promise.reject(abortError(signal.reason));
    const existing = this.refreshFlights.get(resource);
    if (existing) return existing;
    const flight = this.performRefresh(resource, signal);
    this.refreshFlights.set(resource, flight);
    void flight.then(() => this.refreshFlights.delete(resource), () => this.refreshFlights.delete(resource));
    return flight;
  }

  /** Interactive flow. Concurrent calls for one resource share a single browser attempt. */
  async authorize(resource: string, signal?: AbortSignal, resourceMetadataUrl?: string): Promise<string> {
    if (signal?.aborted) throw abortError(signal.reason);
    const existing = this.authorizationFlights.get(resource);
    if (existing) return existing;
    const current = await this.store.get(resource);
    if (current?.tokens && this.isValid(current.tokens)) return current.tokens.accessToken;
    const concurrent = this.authorizationFlights.get(resource);
    if (concurrent) return concurrent;
    const flight = this.performAuthorization(resource, signal, resourceMetadataUrl);
    this.authorizationFlights.set(resource, flight);
    void flight.then(() => this.authorizationFlights.delete(resource), () => this.authorizationFlights.delete(resource));
    return flight;
  }

  async invalidate(resource: string, signal?: AbortSignal): Promise<void> {
    const session = (await this.store.get(resource)) ?? EMPTY_SESSION;
    await this.store.set(resource, { ...session, tokens: undefined });
  }

  async clear(resource: string): Promise<void> {
    await this.store.delete(resource);
  }

  private async performRefresh(resource: string, signal?: AbortSignal): Promise<OAuthTokenSet | undefined> {
    const session = (await this.store.get(resource)) ?? EMPTY_SESSION;
    if (!session.tokens?.refreshToken) return undefined;
    const metadata = await this.authorizationServerMetadata(session.authorizationServer, resource, signal);
    const client = this.clientRegistration(session);
    if (!client) return undefined;

    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: session.tokens.refreshToken,
      resource: session.authorizationResource ?? this.options.resourceIdentifier ?? resource,
    });
    const headers = this.tokenHeaders(body, client, metadata);
    let value: unknown;
    try {
      value = await this.postForm(metadata.tokenEndpoint, body, headers, signal);
    } catch (error) {
      if (error instanceof OAuthError && (error.code === "invalid_grant" || error.code === "invalid_client")) {
        await this.store.set(resource, error.code === "invalid_client"
          ? { authorizationServer: session.authorizationServer }
          : { ...session, tokens: undefined });
        return undefined;
      }
      throw error;
    }
    const tokens = parseTokenResponse(value, this.clock(), session.tokens.refreshToken);
    await this.store.set(resource, { ...session, tokens });
    return tokens;
  }

  private async performAuthorization(resource: string, signal?: AbortSignal, resourceMetadataUrl?: string): Promise<string> {
    validateHttpUrl(resource, "MCP resource URL");
    const protectedMetadata = await this.discoverProtectedResource(resource, signal, resourceMetadataUrl);
    const authorizationServer = protectedMetadata.authorizationServers[0];
    const metadata = await this.authorizationServerMetadata(authorizationServer, resource, signal);
    const session = (await this.store.get(resource)) ?? EMPTY_SESSION;
    const pkce = await createPkcePair(this.random);
    const state = base64url(this.random(32));
    const listener = await startLoopbackListener({
      redirectUri: this.options.redirectUri,
      timeoutMs: this.authorizationTimeoutMs,
      signal,
      state,
      issuer: metadata.issuer,
    });
    try {
      let client = this.clientRegistration(session);
      if (!client) {
        if (!metadata.registrationEndpoint) {
          throw new OAuthError("client_id_required", "OAuth authorization server requires a pre-registered client_id");
        }
        client = await this.registerClient(metadata.registrationEndpoint, listener.redirectUri, signal);
      }
      await this.store.set(resource, { ...session, client, authorizationServer, authorizationResource: protectedMetadata.resource });

      const authorizationUrl = new URL(metadata.authorizationEndpoint);
      authorizationUrl.searchParams.set("response_type", "code");
      authorizationUrl.searchParams.set("client_id", client.clientId);
      authorizationUrl.searchParams.set("redirect_uri", listener.redirectUri);
      authorizationUrl.searchParams.set("state", state);
      authorizationUrl.searchParams.set("code_challenge", pkce.challenge);
      authorizationUrl.searchParams.set("code_challenge_method", "S256");
      authorizationUrl.searchParams.set("resource", protectedMetadata.resource);
      if (this.options.scopes?.length) authorizationUrl.searchParams.set("scope", this.options.scopes.join(" "));

      try {
        await this.openBrowser(authorizationUrl.toString());
      } catch (error) {
        throw new OAuthError("browser_failed", "Failed to open the OAuth authorization URL", { cause: error });
      }
      const code = await listener.result;
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: listener.redirectUri,
        code_verifier: pkce.verifier,
        resource: protectedMetadata.resource,
      });
      const headers = this.tokenHeaders(body, client, metadata);
      const tokens = parseTokenResponse(await this.postForm(metadata.tokenEndpoint, body, headers, signal), this.clock());
      await this.store.set(resource, { client, tokens, authorizationServer, authorizationResource: protectedMetadata.resource });
      return tokens.accessToken;
    } finally {
      await listener.close();
    }
  }

  private async discoverProtectedResource(
    resource: string,
    signal?: AbortSignal,
    resourceMetadataUrl?: string,
  ): Promise<ProtectedResourceMetadata> {
    const candidates = resourceMetadataUrl ?? this.options.resourceMetadataUrl
      ? [validateHttpUrl(resourceMetadataUrl ?? this.options.resourceMetadataUrl!, "OAuth resource metadata URL")]
      : [protectedResourceWellKnown(new URL(resource))];
    const requested = validateHttpUrl(resource, "MCP resource URL");
    const expected = validateHttpUrl(this.options.resourceIdentifier ?? resource, "OAuth resource identifier");
    for (const candidate of candidates) {
      const value = await this.fetchJson(candidate, signal, "follow");
      if (value === undefined) continue;
      if (!isJsonObject(value) || !Array.isArray(value.authorization_servers)) {
        throw new OAuthError("invalid_resource_metadata", "OAuth protected resource metadata is invalid");
      }
      const actual = typeof value.resource === "string" ? validateHttpUrl(value.resource, "OAuth resource identifier") : undefined;
      const compatible = actual && (actual.href === requested.href || actual.href === expected.href || Boolean(
        this.options.resourceIdentifier &&
        actual.origin === expected.origin && actual.pathname === expected.pathname && !actual.hash &&
        [...actual.searchParams].every(([key, value]) => requested.searchParams.get(key) === value)
      ));
      if (!compatible || !actual) {
        throw new OAuthError("resource_mismatch", "OAuth protected resource metadata does not match the MCP resource");
      }
      const servers = value.authorization_servers
        .filter((server): server is string => typeof server === "string")
        .map((server) => validateHttpUrl(server, "OAuth authorization server").href);
      if (servers.length) return { resource: actual.href, authorizationServers: servers };
    }
    if (this.options.authorizationServers?.length) {
      return {
        resource: expected.href,
        authorizationServers: this.options.authorizationServers.map((server) => validateHttpUrl(server, "OAuth authorization server").href),
      };
    }
    throw new OAuthError("resource_metadata_unavailable", "No OAuth authorization server was discovered for the MCP resource");
  }

  private authorizationServerMetadata(
    authorizationServer: string | undefined,
    resource: string,
    signal?: AbortSignal,
  ): Promise<AuthorizationServerMetadata> {
    const issuer = authorizationServer
      ? validateHttpUrl(authorizationServer, "OAuth authorization server").href
      : undefined;
    if (!issuer) {
      return this.discoverProtectedResource(resource, signal).then((metadata) =>
        this.authorizationServerMetadata(metadata.authorizationServers[0], resource, signal));
    }
    const cached = this.metadataCache.get(issuer);
    if (cached) return cached;
    const flight = this.loadAuthorizationServerMetadata(issuer, signal);
    this.metadataCache.set(issuer, flight);
    void flight.catch(() => this.metadataCache.delete(issuer));
    return flight;
  }

  private async loadAuthorizationServerMetadata(issuer: string, signal?: AbortSignal): Promise<AuthorizationServerMetadata> {
    const url = new URL(issuer);
    const oauthWellKnown = new URL(url);
    oauthWellKnown.pathname = `/.well-known/oauth-authorization-server${url.pathname === "/" ? "" : url.pathname}`;
    oauthWellKnown.search = "";
    oauthWellKnown.hash = "";
    const oidcWellKnown = new URL("/.well-known/openid-configuration", url.origin);
    for (const candidate of [oauthWellKnown, oidcWellKnown]) {
      const value = await this.fetchJson(candidate, signal, "follow");
      if (value === undefined) continue;
      if (!isJsonObject(value)
        || typeof value.authorization_endpoint !== "string"
        || typeof value.token_endpoint !== "string") {
        throw new OAuthError("invalid_authorization_metadata", "OAuth authorization server metadata is invalid");
      }
      const responseTypes = stringArray(value.response_types_supported);
      const grantTypes = stringArray(value.grant_types_supported);
      const challengeMethods = stringArray(value.code_challenge_methods_supported);
      if (responseTypes.length && !responseTypes.includes("code")) {
        throw new OAuthError("unsupported_grant", "OAuth authorization server does not support authorization code");
      }
      if (challengeMethods.length && !challengeMethods.includes("S256")) {
        throw new OAuthError("pkce_unsupported", "OAuth authorization server does not support PKCE S256");
      }
      const rawIssuer = typeof value.issuer === "string" ? value.issuer : issuer;
      const metadataIssuer = validateHttpUrl(rawIssuer, "OAuth issuer").href;
      if (metadataIssuer !== issuer) throw new OAuthError("issuer_mismatch", "OAuth authorization server metadata issuer did not match");
      return {
        issuer: rawIssuer,
        authorizationEndpoint: validateHttpUrl(value.authorization_endpoint, "OAuth authorization endpoint").href,
        tokenEndpoint: validateHttpUrl(value.token_endpoint, "OAuth token endpoint").href,
        ...(typeof value.registration_endpoint === "string"
          ? { registrationEndpoint: validateHttpUrl(value.registration_endpoint, "OAuth registration endpoint").href }
          : {}),
        codeChallengeMethods: challengeMethods,
        responseTypes: responseTypes,
        grantTypes,
        tokenAuthMethods: stringArray(value.token_endpoint_auth_methods_supported),
      };
    }
    throw new OAuthError("authorization_metadata_unavailable", "OAuth authorization server metadata was not found");
  }

  private async registerClient(endpoint: string, redirectUri: string, signal?: AbortSignal): Promise<OAuthClientRegistration> {
    const payload = {
      client_name: this.options.clientName ?? "Chorux",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    const value = await this.postJson(endpoint, payload, signal);
    if (!isJsonObject(value) || typeof value.client_id !== "string" || !value.client_id) {
      throw new OAuthError("invalid_client_registration", "OAuth dynamic client registration returned no client_id");
    }
    return {
      clientId: value.client_id,
      ...(typeof value.client_secret === "string" ? { clientSecret: value.client_secret } : {}),
      ...(isTokenAuthMethod(value.token_endpoint_auth_method) ? { tokenEndpointAuthMethod: value.token_endpoint_auth_method } : {}),
    };
  }

  private clientRegistration(session: OAuthStoredSession): OAuthClientRegistration | undefined {
    if (this.options.clientId) {
      return {
        clientId: this.options.clientId,
        ...(this.options.clientSecret ? { clientSecret: this.options.clientSecret } : {}),
        ...(this.options.tokenEndpointAuthMethod ? { tokenEndpointAuthMethod: this.options.tokenEndpointAuthMethod } : {}),
      };
    }
    return session.client;
  }

  private tokenHeaders(
    body: URLSearchParams,
    client: OAuthClientRegistration,
    metadata: AuthorizationServerMetadata,
  ): Headers {
    const method = this.options.tokenEndpointAuthMethod
      ?? client.tokenEndpointAuthMethod
      ?? chooseTokenAuthMethod(client, metadata.tokenAuthMethods ?? []);
    const headers = new Headers({ accept: "application/json", "content-type": "application/x-www-form-urlencoded" });
    if (method === "client_secret_basic" && client.clientSecret) {
      const id = encodeURIComponent(client.clientId);
      const secret = encodeURIComponent(client.clientSecret);
      headers.set("authorization", `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`);
    } else {
      body.set("client_id", client.clientId);
      if (method === "client_secret_post" && client.clientSecret) body.set("client_secret", client.clientSecret);
    }
    return headers;
  }

  private isValid(tokens: OAuthTokenSet): boolean {
    return Boolean(tokens.accessToken) && (tokens.expiresAt === undefined || tokens.expiresAt > this.clock() + this.expirySkewMs);
  }

  private async fetchJson(url: URL, signal?: AbortSignal, redirect: "follow" | "error" = "error"): Promise<unknown | undefined> {
    const requestSignal = this.requestSignal(signal);
    let response: Response;
    try {
      response = await this.fetchFn(url, {
        headers: { accept: "application/json" },
        redirect,
        signal: requestSignal,
      });
    } catch (error) {
      if (isAbortError(error) || requestSignal.aborted) throw abortError(error);
      throw new OAuthError("network_error", "OAuth HTTP request failed", { cause: error });
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new OAuthError("http_error", `OAuth HTTP request failed (HTTP ${response.status})`);
    }
    return parseJsonResponse(await readLimited(response, TOKEN_RESPONSE_LIMIT, requestSignal), "OAuth HTTP response");
  }

  private async postForm(
    endpoint: string,
    body: URLSearchParams,
    headers: Headers,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.post(endpoint, body.toString(), headers, signal);
  }

  private async postJson(endpoint: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
    return this.post(endpoint, JSON.stringify(payload), new Headers({
      accept: "application/json",
      "content-type": "application/json",
    }), signal);
  }

  private async post(endpoint: string, body: string, headers: Headers, signal?: AbortSignal): Promise<unknown> {
    const requestSignal = this.requestSignal(signal);
    let response: Response;
    try {
      response = await this.fetchFn(endpoint, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: requestSignal,
      });
    } catch (error) {
      if (isAbortError(error) || requestSignal.aborted) throw abortError(error);
      throw new OAuthError("network_error", "OAuth token request failed", { cause: error });
    }
    const text = await readLimited(response, TOKEN_RESPONSE_LIMIT, requestSignal);
    if (!response.ok) {
      let code = "token_request_failed";
      try {
        const value: unknown = JSON.parse(text);
        if (isJsonObject(value) && typeof value.error === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(value.error)) code = value.error;
      } catch { /* never surface an unparsed token response */ }
      throw new OAuthError(code, `OAuth token request failed: ${code}`);
    }
    return parseJsonResponse(text, "OAuth token response");
  }

  private requestSignal(signal?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(this.requestTimeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
}

export class MemoryOAuthStore implements OAuthTokenStore {
  private readonly sessions = new Map<string, OAuthStoredSession>();

  get(resource: string): OAuthStoredSession | undefined {
    const value = this.sessions.get(resource);
    return value ? structuredClone(value) : undefined;
  }

  set(resource: string, session: OAuthStoredSession): void {
    this.sessions.set(resource, structuredClone(session));
  }

  delete(resource: string): void {
    this.sessions.delete(resource);
  }
}

export async function createPkcePair(
  random: (size: number) => Uint8Array = (size) => randomBytes(size),
): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(random(32));
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function parseTokenResponse(value: unknown, now: number, previousRefreshToken?: string): OAuthTokenSet {
  if (!isJsonObject(value) || typeof value.access_token !== "string" || !value.access_token) {
    throw new OAuthError("invalid_token_response", "OAuth token response did not contain an access token");
  }
  const expiresIn = typeof value.expires_in === "number"
    ? value.expires_in
    : typeof value.expires_in === "string" && Number.isFinite(Number(value.expires_in))
      ? Number(value.expires_in)
      : undefined;
  return {
    accessToken: value.access_token,
    ...(typeof value.refresh_token === "string" && value.refresh_token
      ? { refreshToken: value.refresh_token }
      : previousRefreshToken ? { refreshToken: previousRefreshToken } : {}),
    tokenType: typeof value.token_type === "string" ? value.token_type : "Bearer",
    ...(expiresIn !== undefined && Number.isFinite(expiresIn) && expiresIn >= 0 ? { expiresAt: now + expiresIn * 1000 } : {}),
    ...(typeof value.scope === "string" ? { scope: value.scope } : {}),
  };
}

async function readLimited(response: Response, limit: number, signal: AbortSignal): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  let done = false;
  try {
    while (true) {
      if (signal.aborted) throw abortError(signal.reason);
      const chunk = await reader.read();
      if (chunk.done) {
        done = true;
        return text + decoder.decode();
      }
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new OAuthError("response_too_large", "OAuth HTTP response exceeded the size limit");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    if (!done) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseJsonResponse(text: string, label: string): unknown {
  try { return JSON.parse(text); } catch { throw new OAuthError("invalid_response", `${label} was not valid JSON`); }
}

function protectedResourceWellKnown(resource: URL): URL {
  const url = new URL(resource);
  url.pathname = `/.well-known/oauth-protected-resource${url.pathname === "/" ? "" : url.pathname}`;
  url.search = "";
  url.hash = "";
  return url;
}

function validateHttpUrl(value: string, label: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new OAuthError("invalid_url", `${label} is invalid`); }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) || url.username || url.password) {
    throw new OAuthError("invalid_url", `${label} must use HTTPS (HTTP is allowed only for loopback)`);
  }
  return url;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function chooseTokenAuthMethod(client: OAuthClientRegistration, supported: string[]): TokenEndpointAuthMethod {
  if (supported.includes("none")) return "none";
  if (client.clientSecret && supported.includes("client_secret_basic") && !supported.includes("client_secret_post")) return "client_secret_basic";
  if (client.clientSecret && supported.includes("client_secret_post")) return "client_secret_post";
  return client.clientSecret ? "client_secret_basic" : "none";
}

function isTokenAuthMethod(value: unknown): value is TokenEndpointAuthMethod {
  return value === "none" || value === "client_secret_post" || value === "client_secret_basic";
}

function base64url(value: Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}
