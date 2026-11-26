import { createServer, type Server } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { AddressInfo, Socket } from "node:net";
import { OAuthError, abortError } from "./errors";

export interface LoopbackListener {
  redirectUri: string;
  result: Promise<string>;
  close(error?: Error): Promise<void>;
}

interface LoopbackOptions {
  redirectUri?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  state: string;
  issuer?: string;
}

/** One-shot OAuth callback listener bound exclusively to a loopback address. */
export async function startLoopbackListener(options: LoopbackOptions): Promise<LoopbackListener> {
  const redirect = parseRedirect(options.redirectUri);
  const sockets = new Set<Socket>();
  let settled = false;
  let terminalError: Error | undefined;
  let closePromise: Promise<void> | undefined;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const result = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // The owner always awaits result; this prevents an unhandled rejection during opener failures.
  void result.catch(() => {});

  const server: Server = createServer((req, res) => {
    const respond = (status: number, message: string) => {
      res.statusCode = status;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.setHeader("pragma", "no-cache");
      res.setHeader("referrer-policy", "no-referrer");
      res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
      res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><p>${message}</p></body></html>`);
    };

    if (req.method !== "GET") {
      respond(405, "Method not allowed.");
      return;
    }
    const url = new URL(req.url ?? "/", `http://${redirect.host}:${redirect.port}`);
    if (url.pathname !== redirect.path) {
      respond(404, "Not found.");
      return;
    }
    if (settled) {
      respond(410, "This authorization attempt has already completed.");
      return;
    }

    const oauthError = url.searchParams.get("error");
    if (oauthError) {
      const code = /^[A-Za-z0-9_.-]{1,80}$/.test(oauthError) ? oauthError : "authorization_failed";
      settleReject(new OAuthError(code, `OAuth authorization failed: ${code}`));
      respond(400, "Authorization failed. You may close this window.");
      return;
    }
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    const issuer = url.searchParams.get("iss");
    if (!state || !safeEqual(state, options.state)) {
      settleReject(new OAuthError("state_mismatch", "OAuth callback state did not match this authorization attempt"));
      respond(400, "Invalid authorization response. You may close this window.");
      return;
    }
    if (options.issuer && issuer && issuer !== options.issuer) {
      settleReject(new OAuthError("issuer_mismatch", "OAuth callback issuer did not match the authorization server"));
      respond(400, "Invalid authorization response. You may close this window.");
      return;
    }
    if (!code) {
      settleReject(new OAuthError("missing_code", "OAuth callback did not include an authorization code"));
      respond(400, "Invalid authorization response. You may close this window.");
      return;
    }

    settleResolve(code);
    respond(200, "Authorization complete. You may close this window.");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  const close = (error?: Error): Promise<void> => {
    if (error) settleReject(error);
    if (closePromise) return closePromise;
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    closePromise = new Promise<void>((resolve) => server.close(() => resolve()));
    return closePromise;
  };
  const settleResolve = (code: string) => {
    if (settled) return;
    settled = true;
    cleanup();
    resolveCode(code);
  };
  const settleReject = (error: Error) => {
    if (settled) return;
    settled = true;
    terminalError = error;
    cleanup();
    rejectCode(error);
  };
  const onAbort = () => settleReject(abortError(options.signal?.reason));
  const cleanup = () => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  };
  const timer = setTimeout(() => {
    settleReject(new OAuthError("authorization_timeout", "OAuth authorization timed out waiting for the loopback callback"));
    void close();
  }, options.timeoutMs);
  timer.unref();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) {
    onAbort();
    await close();
    throw terminalError;
  }

  const host = redirect.host;
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(redirect.port, host, () => {
      server.removeListener("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  }).catch(async (error: unknown) => {
    cleanup();
    await close(error instanceof Error ? error : new Error(String(error)));
    throw error;
  });
  if (settled) {
    await close();
    throw terminalError;
  }

  const actualHost = host.includes(":") ? `[${host}]` : host;
  const listener: LoopbackListener = {
    redirectUri: `http://${actualHost}:${port}${redirect.path}`,
    result,
    close,
  };
  return listener;
}

function parseRedirect(value: string | undefined): { host: string; port: number; path: string } {
  const url = new URL(value ?? "http://127.0.0.1:0/callback");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "http:" || !isLoopback(host) || url.search || url.hash) {
    throw new OAuthError("invalid_redirect_uri", "OAuth redirectUri must be an HTTP loopback URL without query or fragment");
  }
  const port = url.port ? Number(url.port) : 80;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new OAuthError("invalid_redirect_uri", "OAuth redirectUri has an invalid port");
  return { host, port, path: url.pathname };
}

function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1";
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
