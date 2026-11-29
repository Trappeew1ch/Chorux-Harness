import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { isIP } from "node:net";

/**
 * Fetches the plain-text content of a public web page for the read-only Research bot.
 *
 * Hardening rules:
 * - only `http:`/`https:` URLs with a public origin (no credentials, no local/private hosts)
 * - every host is validated against resolved public addresses, and the connection is
 *   pinned to the vetted address while TLS still verifies the original hostname
 * - redirects are followed manually, re-validating each hop
 * - response body bytes and total time are bounded
 */

export interface PublicBotSource {
  url: string;
  text: string;
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface FetchPublicBotSourceOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  maxChars?: number;
  /** Test seam: override DNS resolution. */
  resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
  /** Test seam: override the HTTP transport. */
  fetchOnce?: (request: PinnedRequest) => Promise<PinnedResponse>;
}

export interface PinnedRequest {
  url: URL;
  address: string;
  family: number;
  signal: AbortSignal;
  maxBytes: number;
}

export interface PinnedResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_CHARS = 200_000;
const MAX_RESOLVED_ADDRESSES = 8;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const USER_AGENT = "ChoruxResearchBot/1.0 (+read-only source fetch)";

const BLOCKED_HOST_SUFFIXES = [
  "localhost", "local", "localdomain", "internal", "intranet", "home", "lan", "home.arpa",
  "in-addr.arpa", "ip6.arpa", "test", "invalid", "example",
];

/** Rejects malformed or non-web input with an ordinary Error. */
export function parsePublicTarget(input: unknown): URL {
  if (typeof input !== "string") throw new Error("URL must be a string");
  const raw = input.trim();
  if (!raw) throw new Error("URL is empty");
  if (raw.length > 2048) throw new Error("URL is too long");

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
  if (scheme && !/^https?$/i.test(scheme[1])) throw new Error("URL must use http or https");
  const withScheme = scheme ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error("URL is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("URL must use http or https");
  }
  if (url.username || url.password) throw new Error("URL must not contain credentials");
  if (!url.hostname) throw new Error("URL is invalid");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("URL port is invalid");
  return url;
}

/** True for loopback, private, link-local, CGNAT, reserved, multicast and unspecified addresses. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIPv4(address);
  if (family === 6) return isPrivateIPv6(address);
  return true;
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0/24, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function isPrivateIPv6(address: string): boolean {
  const lower = address.toLowerCase().split("%")[0];
  const groups = expandIPv6(lower);
  if (!groups) return true;

  // IPv4-mapped ::ffff:0:0/96 is validated as the IPv4 address it encodes.
  const mapped = mappedIPv4(groups);
  if (mapped) return isPrivateIPv4(mapped);

  // Only global unicast 2000::/3 is reachable. Everything else is refused: unspecified ::,
  // loopback ::1, deprecated site-local fec0::/10, unique-local fc00::/7, link-local
  // fe80::/10, discard-only 100::/64, SRv6 5f00::/16 and multicast ff00::/8.
  if ((groups[0] & 0xe000) !== 0x2000) return true;
  if (groups[0] === 0x2001 && groups[1] <= 0x01ff) return true; // IETF assignments: Teredo, ORCHID, benchmarking
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // documentation 2001:db8::/32
  if (groups[0] === 0x2002) return true; // 6to4 translation-encoded
  if (groups[0] === 0x3fff && groups[1] <= 0x0fff) return true; // documentation 3fff::/20
  return false;
}

/** Decodes ::ffff:a.b.c.d / ::ffff:xxxx:xxxx into a dotted IPv4 string. */
function mappedIPv4(groups: number[]): string | undefined {
  if (!groups.slice(0, 5).every((group) => group === 0) || groups[5] !== 0xffff) return undefined;
  return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
}

function expandIPv6(address: string): number[] | undefined {
  const normalized = normalizeIPv6(address);
  if (!normalized) return undefined;
  const halves = normalized.split("::");
  if (halves.length > 2) return undefined;
  const toGroups = (part: string) => (part ? part.split(":") : []);
  const head = toGroups(halves[0] ?? "");
  const tail = halves.length === 2 ? toGroups(halves[1] ?? "") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return undefined;
  const raw = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (raw.length !== 8) return undefined;
  const groups = raw.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN));
  return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined;
}

/** Rewrites a trailing dotted IPv4 (::ffff:127.0.0.1) into two hex groups. */
function normalizeIPv6(address: string): string | undefined {
  const dotted = /^(.+:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!dotted) return address;
  const octets = [dotted[2], dotted[3], dotted[4], dotted[5]].map(Number);
  if (octets.some((octet) => octet > 255)) return undefined;
  const hi = ((octets[0] << 8) | octets[1]).toString(16);
  const lo = ((octets[2] << 8) | octets[3]).toString(16);
  return `${dotted[1]}${hi}:${lo}`;
}

/** Rejects hostnames that are local, credentialed or otherwise not public. */
export function assertPublicHostname(hostname: string): void {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) throw new Error("URL host is empty");
  if (host === "localhost" || host === "localhost.localdomain") throw new Error("URL host is local");
  if (host.includes("\0") || host.includes(" ") || host.includes("/") || host.includes("\\")) {
    throw new Error("URL host is invalid");
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error("URL host is private or local");
    return;
  }
  if (!net.isIPv6(host) && !/^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.[a-z]{2,63}$/.test(host)) {
    throw new Error("URL host is invalid");
  }
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
    throw new Error("URL host is local or reserved");
  }
}

async function resolvePublicAddresses(hostname: string, signal: AbortSignal): Promise<ResolvedAddress[]> {
  const records = await new Promise<ResolvedAddress[]>((resolve, reject) => {
    const abortError = () => (signal.reason instanceof Error ? signal.reason : new Error("Fetch aborted"));
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    const finish = (error: Error | undefined, addresses?: ResolvedAddress[]) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(addresses ?? []);
    };
    const onAbort = () => finish(abortError());
    dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      finish(error ? new Error(`Unable to resolve URL host: ${error.message}`) : undefined, addresses);
    });
    signal.addEventListener("abort", onAbort, { once: true });
  });
  if (!records.length) throw new Error("URL host did not resolve");
  return records;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function requestOnce(request: PinnedRequest): Promise<PinnedResponse> {
  return new Promise((resolve, reject) => {
    const secure = request.url.protocol === "https:";
    const hostname = request.url.hostname.replace(/^\[|\]$/g, "");
    const port = request.url.port ? Number(request.url.port) : secure ? 443 : 80;
    const transport = secure ? https : http;
    const options: https.RequestOptions = {
      host: request.address,
      family: request.family,
      port,
      method: "GET",
      path: `${request.url.pathname}${request.url.search}`,
      agent: false,
      headers: {
        host: request.url.port && !isDefaultPort(request.url) ? `${hostname}:${request.url.port}` : hostname,
        accept: "text/plain, text/html;q=0.9, */*;q=0.1",
        "accept-encoding": "identity",
        "user-agent": USER_AGENT,
        connection: "close",
      },
      signal: request.signal,
    };
    if (secure) options.servername = hostname;

    const req = transport.request(options, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > request.maxBytes) {
          req.destroy(new Error("Response body exceeds size limit"));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", (error) => reject(error));
    });
    req.on("error", reject);
    req.end();
  });
}

function isDefaultPort(url: URL): boolean {
  return (url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80");
}

/** Converts a response body to bounded plain text without interpreting markup scripts. */
function toPlainText(body: Buffer, contentType: string | undefined, maxChars: number): string {
  const type = (contentType ?? "").toLowerCase();
  if (type.includes("text/html") || type.includes("application/xhtml")) {
    return htmlToText(body.toString("utf8")).slice(0, maxChars);
  }
  if (type && !type.startsWith("text/") && !type.includes("json") && !type.includes("xml")) {
    throw new Error(`Unsupported content type: ${type.split(";")[0]}`);
  }
  return body.toString("utf8").slice(0, maxChars);
}

function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template|svg|noscript)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, code: string) => {
      const value = Number(code);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : " ";
    })
    .replace(/&amp;/gi, "&")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function withinDeadline<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    if (signal.aborted) {
      signal.removeEventListener("abort", onAbort);
      onAbort();
    }
  });
}

export async function fetchPublicBotSource(
  input: string,
  signal?: AbortSignal,
  options: FetchPublicBotSourceOptions = {},
): Promise<PublicBotSource> {
  if (signal?.aborted) throw new Error("Fetch aborted");

  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const maxRedirects = Math.max(0, options.maxRedirects ?? DEFAULT_MAX_REDIRECTS);
  const maxChars = Math.max(1, options.maxChars ?? DEFAULT_MAX_CHARS);
  const resolve = options.resolve ?? ((hostname: string) => resolvePublicAddresses(hostname, controller.signal));

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Fetch timed out")), timeoutMs);
  const onAbort = () => controller.abort(new Error("Fetch aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let url = parsePublicTarget(input);

    for (let hop = 0; ; hop += 1) {
      if (hop > maxRedirects) throw new Error("Too many redirects");
      assertPublicHostname(url.hostname);
      const resolved = await withinDeadline(resolve(url.hostname.replace(/^\[|\]$/g, "")), controller.signal);
      if (!resolved.length) throw new Error("URL host did not resolve");
      if (resolved.some((record) => isPrivateAddress(record.address))) {
        throw new Error("URL host resolves to a private or local address");
      }
      // Bound the connection attempts; every record above was still vetted.
      const records = resolved.slice(0, MAX_RESOLVED_ADDRESSES);

      let response: PinnedResponse | undefined;
      const errors: unknown[] = [];
      for (const record of records) {
        if (isPrivateAddress(record.address)) throw new Error("URL host resolves to a private or local address");
        const request: PinnedRequest = {
          url, address: record.address, family: record.family, signal: controller.signal, maxBytes,
        };
        try {
          response = await withinDeadline(options.fetchOnce ? options.fetchOnce(request) : requestOnce(request), controller.signal);
          break;
        } catch (error) {
          if (controller.signal.aborted) throw error;
          errors.push(error);
        }
      }
      if (!response) {
        const first = errors[0];
        throw first instanceof Error ? first : new Error("Unable to connect to URL host");
      }

      const declaredLength = Number(headerValue(response.headers, "content-length") ?? "");
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        throw new Error("Response body exceeds size limit");
      }
      if (response.body.length > maxBytes) throw new Error("Response body exceeds size limit");

      if (REDIRECT_STATUSES.has(response.status)) {
        const location = headerValue(response.headers, "location");
        if (!location) throw new Error("Redirect is missing a Location header");
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new Error("Redirect Location is invalid");
        }
        url = parsePublicTarget(next.toString());
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`Request failed with status ${response.status}`);
      }

      return { url: url.toString(), text: toPlainText(response.body, headerValue(response.headers, "content-type"), maxChars) };
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error("Fetch aborted");
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
