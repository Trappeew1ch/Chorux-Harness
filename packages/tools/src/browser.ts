import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, mkdir, readlink, rm, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import {
  id,
  killProcessGroup,
  onSystemWake,
  redact,
  redactUrl,
  registerProcessGroupCleanup,
  sanitizeRecordedStep,
  type BrowserActionInfo,
  type BrowserTabInfo,
  type BrowserVaultProfile,
  type ChoruxEvent,
  type RecordedAction,
  type TeachRecording,
  type ToolResult,
} from "@chorux/core";
import type { ToolContext, ToolDefinition } from "./index";
import { screenshotBrowser } from "./screenshots";
import {
  inspectElementGeometry,
  isRefTarget,
  releaseObject,
  resolveElementTarget,
  takeSnapshot,
  TabRefMap,
  withRefAnnotations,
  type CdpSend,
} from "./browser-snapshot";

const targetFields = {
  selector: z.string().min(1).max(500).optional().describe("@eN ref or CSS selector"),
  ref: z.string().min(1).max(32).optional().describe("@eN ref ID"),
  browser: z.string().trim().min(1).max(60).optional().describe("Isolated space slot (default 'default')"),
  space: z.string().trim().min(1).max(60).optional().describe("Isolated Space alias for browser"),
};

const batchStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("open"),
    url: z.url().max(4096),
    connector: z.string().max(120).optional(),
    tab: z.string().trim().min(1).max(64).optional(),
    label: z.string().trim().min(1).max(40).optional(),
  }),
  z.object({
    action: z.literal("snapshot"),
    interactive: z.boolean().optional(),
    compact: z.boolean().optional(),
    selector: z.string().min(1).max(400).optional(),
    depth: z.number().int().min(1).max(30).optional(),
    urls: z.boolean().optional(),
    delta: z.boolean().optional(),
    full: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("read"),
    selector: z.string().min(1).max(400).optional(),
    maxChars: z.number().int().min(500).max(40_000).optional(),
  }),
  z.object({
    action: z.literal("find"),
    by: z.enum(["role", "text", "label", "placeholder", "testid"]),
    value: z.string().min(1).max(300),
    name: z.string().trim().min(1).max(160).optional(),
    exact: z.boolean().optional(),
    act: z.enum(["click", "fill", "type", "hover", "get_text"]).optional(),
    text: z.string().max(8000).optional(),
  }),
  z.object({ action: z.literal("extract"), selector: z.string().min(1).max(400), limit: z.number().int().min(1).max(100).optional() }),
  z.object({
    action: z.literal("click"),
    selector: z.string().min(1).max(500).optional(),
    ref: z.string().min(1).max(32).optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    double: z.boolean().optional(),
    newTab: z.boolean().optional(),
  }),
  z.object({ action: z.literal("fill"), selector: z.string().min(1).max(500).optional(), ref: z.string().min(1).max(32).optional(), text: z.string().max(12_000) }),
  z.object({ action: z.literal("type"), selector: z.string().min(1).max(500).optional(), ref: z.string().min(1).max(32).optional(), text: z.string().max(12_000), clear: z.boolean().optional() }),
  z.object({ action: z.literal("check"), selector: z.string().min(1).max(500).optional(), ref: z.string().min(1).max(32).optional() }),
  z.object({ action: z.literal("uncheck"), selector: z.string().min(1).max(500).optional(), ref: z.string().min(1).max(32).optional() }),
  z.object({ action: z.literal("focus"), selector: z.string().min(1).max(500).optional(), ref: z.string().min(1).max(32).optional() }),
  z.object({
    action: z.literal("scroll"),
    x: z.number().min(-50_000).max(50_000).optional(),
    y: z.number().min(-50_000).max(50_000).optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    amount: z.number().int().min(50).max(10_000).optional(),
    selector: z.string().min(1).max(500).optional(),
    ref: z.string().min(1).max(32).optional(),
  }),
  z.object({ action: z.literal("press_key"), key: z.string().trim().min(1).max(40) }),
  z.object({
    action: z.literal("wait_for"),
    selector: z.string().min(1).max(500).optional(),
    ref: z.string().min(1).max(32).optional(),
    text: z.string().min(1).max(1000).optional(),
    url: z.string().min(1).max(500).optional(),
    fn: z.string().min(1).max(1000).optional(),
    state: z.enum(["visible", "hidden", "attached", "detached"]).optional(),
    timeoutMs: z.number().int().min(100).max(20_000).optional(),
  }),
  z.object({ action: z.literal("hover"), selector: z.string().min(1).max(500).optional(), ref: z.string().min(1).max(32).optional() }),
  z.object({ action: z.literal("select"), selector: z.string().min(1).max(500).optional(), ref: z.string().min(1).max(32).optional(), value: z.string().max(1000) }),
  z.object({ action: z.literal("eval"), expression: z.string().min(1).max(16_000) }),
]);

const smokeSchema = z.object({ url: z.url().max(2048), selector: z.string().trim().min(1).max(400) });
const inputSchema = z.discriminatedUnion("action", [
  smokeSchema.extend({ action: z.literal("smoke") }),
  z.object({
    action: z.literal("open"),
    url: z.url().max(4096),
    headed: z.boolean().optional(),
    connector: z.string().max(120).optional().describe("Vault connector ID"),
    tab: z.string().trim().min(1).max(64).optional().describe("'new' or tabId/label"),
    label: z.string().trim().min(1).max(40).optional().describe("Tab label"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("snapshot"),
    interactive: z.boolean().optional().describe("Interactive elements only"),
    compact: z.boolean().optional().describe("Prune empty branches (default true)"),
    selector: z.string().min(1).max(400).optional().describe("Scope CSS selector"),
    depth: z.number().int().min(1).max(30).optional().describe("Max depth"),
    urls: z.boolean().optional().describe("Include href URLs"),
    delta: z.boolean().optional().describe("Line delta since last snapshot"),
    full: z.boolean().optional().describe("Force full snapshot"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({ action: z.literal("inspect"), browser: z.string().trim().min(1).max(60).optional(), space: z.string().trim().min(1).max(60).optional() }),
  z.object({
    action: z.literal("read"),
    selector: z.string().min(1).max(400).optional().describe("Scope CSS selector"),
    maxChars: z.number().int().min(500).max(40_000).optional(),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("tab_new"),
    url: z.url().max(4096).optional(),
    label: z.string().trim().min(1).max(40).optional().describe("Tab label"),
    connector: z.string().max(120).optional(),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({ action: z.literal("tab_list"), browser: z.string().trim().min(1).max(60).optional(), space: z.string().trim().min(1).max(60).optional() }),
  z.object({
    action: z.literal("tab_switch"),
    tab: z.string().trim().min(1).max(64).describe("Tab ID or label"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("tab_close"),
    tab: z.string().trim().min(1).max(64).optional().describe("Tab ID or label"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("find"),
    by: z.enum(["role", "text", "label", "placeholder", "testid"]),
    value: z.string().min(1).max(300).describe("Role name, text, label, placeholder, or testid"),
    name: z.string().trim().min(1).max(160).optional().describe("Accessible name when by='role'"),
    exact: z.boolean().optional(),
    act: z.enum(["click", "fill", "type", "hover", "get_text"]).optional(),
    text: z.string().max(8000).optional().describe("Text for fill/type"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({ action: z.literal("extract"), selector: z.string().min(1).max(400), limit: z.number().int().min(1).max(100).optional(), browser: z.string().trim().min(1).max(60).optional(), space: z.string().trim().min(1).max(60).optional() }),
  z.object({
    action: z.literal("click"),
    ...targetFields,
    button: z.enum(["left", "right", "middle"]).optional(),
    double: z.boolean().optional(),
    newTab: z.boolean().optional().describe("Open link in new tab"),
  }),
  z.object({ action: z.literal("fill"), ...targetFields, text: z.string().max(12_000) }),
  z.object({
    action: z.literal("type"),
    ...targetFields,
    text: z.string().max(12_000),
    clear: z.boolean().optional(),
  }),
  z.object({ action: z.literal("check"), ...targetFields }),
  z.object({ action: z.literal("uncheck"), ...targetFields }),
  z.object({ action: z.literal("focus"), ...targetFields }),
  z.object({
    action: z.literal("upload"),
    ...targetFields,
    paths: z.array(z.string().min(1).max(1024)).min(1).max(12),
  }),
  z.object({
    action: z.literal("scroll"),
    x: z.number().min(-50_000).max(50_000).optional(),
    y: z.number().min(-50_000).max(50_000).optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    amount: z.number().int().min(50).max(10_000).optional(),
    ...targetFields,
  }),
  z.object({
    action: z.literal("press_key"),
    key: z.string().trim().min(1).max(40).describe("Key or combo (Enter, Escape, Meta+Enter)"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("wait_for"),
    ...targetFields,
    text: z.string().min(1).max(1000).optional(),
    url: z.string().min(1).max(500).optional().describe("URL substring or glob"),
    fn: z.string().min(1).max(1000).optional().describe("JS predicate"),
    state: z.enum(["visible", "hidden", "attached", "detached"]).optional(),
    timeoutMs: z.number().int().min(100).max(20_000).optional(),
  }),
  z.object({ action: z.literal("hover"), ...targetFields }),
  z.object({ action: z.literal("select"), ...targetFields, value: z.string().max(1000) }),
  z.object({
    action: z.literal("eval"),
    expression: z.string().min(1).max(16_000).describe("JS expression in active tab"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("request_user"),
    kind: z.enum(["login", "verification", "manual"]).optional(),
    reason: z.string().trim().min(3).max(280).describe("Short prompt for Live Browser sign-in/2FA"),
    url: z.url().max(4096).optional(),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("console_logs"),
    limit: z.number().int().min(1).max(200).optional(),
    clear: z.boolean().optional(),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("network_requests"),
    failedOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(50).optional(),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("screenshot"),
    annotate: z.boolean().optional().describe("Draw @eN boxes onto screenshot"),
    fullPage: z.boolean().optional(),
    ...targetFields,
  }),
  z.object({
    action: z.literal("list_credentials"),
    all: z.boolean().optional().describe("Include other domains (no secrets)"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({
    action: z.literal("fill_credential"),
    credential_id: z.string().trim().min(1).max(120),
    field: z.enum(["username", "password", "totp"]),
    ...targetFields,
  }),
  z.object({
    action: z.literal("batch"),
    steps: z.array(batchStepSchema).min(1).max(20).describe("Up to 20 sequential browser steps in one turn"),
    stopOnError: z.boolean().optional().describe("Stop on first failed step (default true)"),
    stepDelayMs: z.number().int().min(0).max(3000).optional().describe("Delay between steps in ms (default 120)"),
    finalSnapshot: z.boolean().optional().describe("Include compact final snapshot after batch (default true)"),
    browser: z.string().trim().min(1).max(60).optional(),
    space: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({ action: z.literal("space_list") }),
  z.object({
    action: z.literal("space_close"),
    space: z.string().trim().min(1).max(60).optional(),
    browser: z.string().trim().min(1).max(60).optional(),
  }),
  z.object({ action: z.literal("close"), browser: z.string().trim().min(1).max(60).optional(), space: z.string().trim().min(1).max(60).optional() }),
]);

interface ConsoleEntry {
  type: string;
  text: string;
  url?: string;
  timestamp: number;
}

interface NetworkEntry {
  requestId: string;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  failed?: boolean;
  errorText?: string;
  timestamp: number;
}

interface ProtocolResult {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message: string };
  method?: string;
  params?: {
    type?: string;
    args?: Array<{ value?: unknown; description?: string; type?: string }>;
    entry?: { level?: string; source?: string; text?: string; url?: string };
    exceptionDetails?: {
      text?: string;
      url?: string;
      exception?: { className?: string; description?: string };
    };
    requestId?: string;
    request?: { url?: string; method?: string };
    response?: { status?: number; statusText?: string; mimeType?: string };
    errorText?: string;
    data?: string;
    sessionId?: number | string;
    targetId?: string;
    targetInfo?: { targetId?: string; type?: string; url?: string; title?: string; openerId?: string };
    metadata?: { deviceWidth?: number; deviceHeight?: number; offsetTop?: number };
    frame?: { id?: string; parentId?: string; url?: string; loaderId?: string };
    frameId?: string;
    url?: string;
    navigationType?: string;
  };
  sessionId?: string;
}

interface BrowserTabRecord {
  tabId: string;
  label?: string;
  targetId: string;
  cdpSessionId: string;
  url?: string;
  title?: string;
  refMap: TabRefMap;
  consoleLogs: ConsoleEntry[];
  networkOrder: string[];
  networkById: Map<string, NetworkEntry>;
  createdAt: number;
  lastActiveAt: number;
  lastDialog?: { type: string; message: string; at: number };
}

export interface BrowserLiveState {
  open: boolean;
  url?: string;
  title?: string;
  profileLabel?: string;
  tabs?: BrowserTabInfo[];
  activeTabId?: string;
  activeBrowserId?: string;
  browserCount?: number;
  lastAction?: BrowserActionInfo;
  recentActions?: BrowserActionInfo[];
  thumbAt?: number;
  attentionReason?: string;
}

interface BrowserFrame {
  data: string;
  width: number;
  height: number;
  browserId: string;
  tabId: string;
}

export type BrowserViewerEvent =
  | ({ type: "frame" } & BrowserFrame)
  | { type: "thumb"; data: string; width: number; height: number; at: number }
  | { type: "action"; action: BrowserActionInfo }
  | ({ type: "state" } & BrowserLiveState);

export type BrowserViewerMode = "live" | "thumb";

interface BrowserPointerPosition {
  x: number;
  y: number;
  browserId?: string;
  tabId?: string;
}

export type BrowserInputCommand =
  | (BrowserPointerPosition & {
    type: "mouse"; eventType: "mouseMoved" | "mousePressed" | "mouseReleased";
    button?: "left" | "right" | "middle"; buttons?: number; clickCount?: number; modifiers?: number;
  })
  | (BrowserPointerPosition & { type: "wheel"; deltaX: number; deltaY: number })
  | { type: "key"; eventType: "keyDown" | "keyUp"; key: string; modifiers?: number }
  | { type: "text"; text: string }
  | { type: "navigate"; url: string }
  | { type: "history"; delta: -1 | 1 }
  | { type: "reload" }
  | { type: "snap" }
  | { type: "tab_new"; url?: string; label?: string }
  | { type: "tab_switch"; tabId: string; browserId?: string }
  | { type: "tab_close"; tabId?: string; browserId?: string }
  | { type: "clear_attention" };

const BROWSER_IDLE_TIMEOUT_MS = 12 * 60_000;
const MAX_OPEN_BROWSERS = 12;
export const MAX_TABS_PER_SPACE = 8;
const MAX_TABS_PER_BROWSER = MAX_TABS_PER_SPACE;
export const MAX_DEFAULT_SNAPSHOT_CHARS = 6_000;
const MAX_CONSOLE_LOGS = 200;
const MAX_NETWORK_REQUESTS = 150;
const MAX_RECENT_ACTIONS = 14;

type Pending = (message: ProtocolResult) => void;

// Global registry: each sessionId may own multiple isolated BrowserSession slots (e.g. "default", or different Vault profiles)
const browsers = new Map<string, BrowserSession>();
// Keep a browser stable across model turns, including gaps between tool calls.
const browserRuns = new Map<string, string>();
export const activeBrowserRun = (browserId: string) => browserRuns.get(browserId);
export function claimBrowserRun(browserId: string, runId: string) {
  const owner = browserRuns.get(browserId);
  if (owner && owner !== runId) throw new Error("Browser busy with another task. Retry later without reconnecting.");
  browserRuns.set(browserId, runId);
}
export function releaseBrowserRun(runId: string) {
  for (const [id, owner] of browserRuns) if (owner === runId) browserRuns.delete(id);
}
const openingProfiles = new Set<string>();
const closingProfiles = new Map<string, Promise<void>>();
const sessionSlots = new Map<string, Set<string>>();
const activeBrowserKeys = new Map<string, string>();
const browserSessionOwners = new Map<string, string>();

interface LaunchOptions {
  slotKey: string;
  sessionId: string;
  browserId: string;
  observe?: (event: ProtocolResult) => void;
  headed?: boolean;
  downloadDir?: string;
  captureTelemetry?: boolean;
  profileDir?: string;
  persistentProfile?: boolean;
  profileLabel?: string;
  profileAccess?: "read" | "act";
}

function registerBrowserSlot(sessionId: string, slotKey: string, browser: BrowserSession) {
  browsers.set(slotKey, browser);
  browserSessionOwners.set(slotKey, sessionId);
  let set = sessionSlots.get(sessionId);
  if (!set) {
    set = new Set();
    sessionSlots.set(sessionId, set);
  }
  set.add(slotKey);
  activeBrowserKeys.set(sessionId, slotKey);
}

function unregisterBrowserSlot(slotKey: string) {
  const sessionId = browserSessionOwners.get(slotKey);
  browserSessionOwners.delete(slotKey);
  browsers.delete(slotKey);
  if (!sessionId) return;
  const set = sessionSlots.get(sessionId);
  if (set) {
    set.delete(slotKey);
    if (set.size === 0) sessionSlots.delete(sessionId);
  }
  if (activeBrowserKeys.get(sessionId) === slotKey) {
    const nextSlot = set ? [...set][0] : undefined;
    if (nextSlot) activeBrowserKeys.set(sessionId, nextSlot);
    else activeBrowserKeys.delete(sessionId);
  }
}

function sessionSlotsFor(sessionId: string): BrowserSession[] {
  const keys = sessionSlots.get(sessionId);
  if (!keys) return [];
  const live: BrowserSession[] = [];
  for (const key of keys) {
    const b = browsers.get(key);
    if (b && !b.closed) live.push(b);
  }
  return live;
}

export const BROWSER_SESSION_COOKIE_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface CdpCookieLike {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
  session?: boolean;
  priority?: string;
  sameParty?: boolean;
  sourceScheme?: string;
  partitionKey?: unknown;
}

export interface ImportedBrowserCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expirationDate?: number;
  session?: boolean;
  hostOnly?: boolean;
}

function normalizeCookieSameSite(raw?: string): "Strict" | "Lax" | "None" | undefined {
  const lower = raw?.trim().toLowerCase();
  if (lower === "strict") return "Strict";
  if (lower === "lax") return "Lax";
  if (lower === "no_restriction" || lower === "none") return "None";
  return undefined;
}

export function normalizeImportedCookie(
  cookie: ImportedBrowserCookie,
  nowMs = Date.now(),
): (CdpCookieLike & { url?: string }) | undefined {
  const name = cookie.name?.trim();
  const domain = cookie.domain?.trim();
  if (!name || !domain) return undefined;
  const secure = Boolean(cookie.secure);
  if ((name.startsWith("__Host-") || name.startsWith("__Secure-")) && !secure) {
    return undefined;
  }
  const path = name.startsWith("__Host-") ? "/" : (cookie.path?.trim() || "/");
  const sameSite = normalizeCookieSameSite(cookie.sameSite);
  if (sameSite === "None" && !secure) return undefined;

  const isSession = cookie.session === true || typeof cookie.expirationDate !== "number" || cookie.expirationDate <= 0;
  const expires = isSession
    ? Math.floor(nowMs / 1000) + BROWSER_SESSION_COOKIE_TTL_SECONDS
    : cookie.expirationDate;

  const isHostOnly = Boolean(cookie.hostOnly) || name.startsWith("__Host-");
  if (isHostOnly) {
    const cleanHost = domain.replace(/^\.+/, "");
    if (!cleanHost) return undefined;
    const scheme = secure ? "https" : "http";
    return {
      name,
      value: cookie.value ?? "",
      url: `${scheme}://${cleanHost}${path.startsWith("/") ? path : `/${path}`}`,
      path,
      secure,
      httpOnly: Boolean(cookie.httpOnly),
      ...(sameSite ? { sameSite } : {}),
      expires,
    };
  }

  return {
    name,
    value: cookie.value ?? "",
    domain,
    path,
    secure,
    httpOnly: Boolean(cookie.httpOnly),
    ...(sameSite ? { sameSite } : {}),
    expires,
  };
}

export function collectPersistentCookieUpgrades(cookies: readonly CdpCookieLike[], nowMs = Date.now()): CdpCookieLike[] {
  const nextExpiry = Math.floor(nowMs / 1000) + BROWSER_SESSION_COOKIE_TTL_SECONDS;
  const upgrades: CdpCookieLike[] = [];
  for (const c of cookies) {
    if (!c.name || !c.domain || !c.path) continue;
    const isSessionCookie = c.session === true || typeof c.expires !== "number" || c.expires <= 0;
    if (!isSessionCookie) continue;
    upgrades.push({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      ...(c.sameSite ? { sameSite: c.sameSite } : {}),
      ...(c.priority ? { priority: c.priority } : {}),
      ...(typeof c.sameParty === "boolean" ? { sameParty: c.sameParty } : {}),
      ...(c.sourceScheme ? { sourceScheme: c.sourceScheme } : {}),
      ...(c.partitionKey !== undefined ? { partitionKey: c.partitionKey } : {}),
      expires: nextExpiry,
    });
  }
  return upgrades;
}

class BrowserSession {
  private counter = 0;
  private pending = new Map<number, Pending>();
  private readonly input: Writable;
  private readonly output: Readable;
  private bytes = Buffer.alloc(0);

  private tabs: BrowserTabRecord[] = [];
  private nextTabNum = 1;
  private activeTabId?: string;
  private tabByCdpSession = new Map<string, BrowserTabRecord>();
  private tabByTargetId = new Map<string, BrowserTabRecord>();
  private creatingTarget = false;
  private autoAttachEnabled = false;
  private suppressTargetCreated = false;

  private idle?: ReturnType<typeof setTimeout>;
  private active?: AbortController;
  private viewers = new Set<{ fn: (event: BrowserViewerEvent) => void; mode: BrowserViewerMode }>();
  private lastFrame?: BrowserFrame;
  private lastThumb?: { data: Buffer; base64: string; width: number; height: number; at: number };
  private lastThumbCaptureAt = 0;
  private screencastActive = false;
  private screencastTabCdp?: string;
  private inputQueue: Promise<unknown> = Promise.resolve();

  private lastAction?: BrowserActionInfo;
  private recentActions: BrowserActionInfo[] = [];
  private attentionReason?: string;

  readonly slotKey: string;
  readonly sessionId: string;
  readonly browserId: string;
  readonly profileDir: string;
  readonly headed: boolean;
  readonly profileAccess?: "read" | "act";
  readonly profileLabel?: string;
  private readonly downloadDir?: string;
  private readonly captureTelemetry: boolean;
  private readonly persistentProfile: boolean;
  private readonly observe?: (event: ProtocolResult) => void;
  private readonly unsubWake: () => void;
  private readonly unregisterCleanup: () => void;
  private lastStateEmitAt = 0;
  private pendingStateTimer?: ReturnType<typeof setTimeout>;
  private lastCookieExtendAt = 0;
  private stealthUa?: string;
  public recording: TeachRecording | null = null;
  lastActivityAt = Date.now();
  closed = false;

  constructor(private readonly child: ChildProcess, profile: string, opts: LaunchOptions) {
    this.slotKey = opts.slotKey;
    this.sessionId = opts.sessionId;
    this.browserId = opts.browserId;
    this.profileDir = profile;
    this.headed = Boolean(opts.headed);
    this.profileAccess = opts.profileAccess;
    this.profileLabel = opts.profileLabel;
    this.downloadDir = opts.downloadDir;
    this.captureTelemetry = Boolean(opts.captureTelemetry);
    this.persistentProfile = Boolean(opts.persistentProfile);
    this.observe = opts.observe;
    this.unregisterCleanup = registerProcessGroupCleanup(child.pid);
    this.unsubWake = onSystemWake(() => {
      if (this.closed) return;
      // Do not reap open bot/operator Chrome tabs simply because the MacBook lid closed overnight.
      this.lastActivityAt = Date.now();
      this.scheduleIdle();
    });
    this.input = child.stdio[3] as Writable;
    this.output = child.stdio[4] as Readable;
    this.output.on("data", (chunk: Buffer) => this.receive(chunk));
    this.output.on("error", () => this.close());
    this.input.on("error", () => this.close());
    child.once("error", () => this.close());
    child.once("close", () => {
      this.unregisterCleanup();
      this.close();
      if (!opts.persistentProfile) {
        void rm(profile, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      }
    });
  }

  get activeTab(): BrowserTabRecord | undefined {
    return this.tabs.find((t) => t.tabId === this.activeTabId) ?? this.tabs[0];
  }

  get liveViewerCount(): number {
    let n = 0;
    for (const v of this.viewers) if (v.mode === "live") n++;
    return n;
  }

  get thumbViewerCount(): number {
    let n = 0;
    for (const v of this.viewers) if (v.mode === "thumb") n++;
    return n;
  }

  hasLiveViewers(): boolean {
    return this.liveViewerCount > 0;
  }

  isActiveToolRun(): boolean {
    return Boolean(this.active);
  }

  getThumb(): { data: Buffer; at: number } | undefined {
    if (!this.lastThumb) return undefined;
    return { data: this.lastThumb.data, at: this.lastThumb.at };
  }

  listTabs(): BrowserTabInfo[] {
    const activeSlot = activeBrowserKeys.get(this.sessionId) ?? this.slotKey;
    const isActiveBrowser = activeSlot === this.slotKey;
    return this.tabs.map((tab) => ({
      tabId: tab.tabId,
      label: tab.label,
      url: tab.url,
      title: tab.title,
      active: isActiveBrowser && tab.tabId === this.activeTabId,
      browserId: this.browserId,
      profileLabel: this.profileLabel,
      working: Boolean(this.active) && isActiveBrowser && tab.tabId === this.activeTabId,
    }));
  }

  getState(): BrowserLiveState {
    const tab = this.activeTab;
    return {
      open: !this.closed,
      url: tab?.url,
      title: tab?.title,
      profileLabel: this.profileLabel,
      tabs: this.listTabs(),
      activeTabId: tab?.tabId,
      activeBrowserId: this.browserId,
      lastAction: this.lastAction,
      recentActions: this.recentActions.slice(-8),
      thumbAt: this.lastThumb?.at,
      attentionReason: this.attentionReason,
    };
  }

  recordAction(info: BrowserActionInfo) {
    this.lastActivityAt = Date.now();
    this.lastAction = info;
    if (info.status !== "running") {
      this.recentActions.push(info);
      while (this.recentActions.length > MAX_RECENT_ACTIONS) this.recentActions.shift();
    }
    this.emitViewer({ type: "action", action: info });
  }

  setAttention(reason?: string) {
    this.attentionReason = reason;
    this.emitStateThrottled(true);
  }

  private getMergedState(): BrowserLiveState {
    return buildMergedSessionState(this.sessionId) ?? this.getState();
  }

  private emitStateThrottled(immediate = false) {
    if (this.closed) return;
    const now = Date.now();
    const elapsed = now - this.lastStateEmitAt;
    if (immediate || elapsed >= 250) {
      if (this.pendingStateTimer) {
        clearTimeout(this.pendingStateTimer);
        this.pendingStateTimer = undefined;
      }
      this.lastStateEmitAt = now;
      this.emitViewer({ type: "state", ...this.getMergedState() });
      return;
    }
    if (!this.pendingStateTimer) {
      this.pendingStateTimer = setTimeout(() => {
        this.pendingStateTimer = undefined;
        if (this.closed) return;
        this.lastStateEmitAt = Date.now();
        this.emitViewer({ type: "state", ...this.getMergedState() });
      }, Math.max(25, 250 - elapsed));
      this.pendingStateTimer.unref?.();
    }
  }

  setTabLocation(tab: BrowserTabRecord, url?: string, title?: string) {
    const cleanUrl = url && /^https?:/.test(url) ? url : tab.url;
    const cleanTitle = title !== undefined ? title.slice(0, 200) : tab.title;
    if (cleanUrl === tab.url && cleanTitle === tab.title) return;
    tab.url = cleanUrl;
    tab.title = cleanTitle;
    if (tab.tabId === this.activeTabId) {
      this.emitStateThrottled(false);
    }
  }

  emitStateChange() {
    this.emitStateThrottled(false);
  }

  private emitViewer(event: BrowserViewerEvent) {
    for (const viewer of this.viewers) {
      try {
        if (event.type === "frame" && viewer.mode !== "live") continue;
        viewer.fn(event);
      } catch {
        /* viewer closed */
      }
    }
  }

  private scheduleIdle() {
    clearTimeout(this.idle);
    if (this.closed || this.liveViewerCount > 0) return;
    this.idle = setTimeout(() => this.close(), BROWSER_IDLE_TIMEOUT_MS);
    this.idle.unref?.();
  }

  subscribe(listener: (event: BrowserViewerEvent) => void, mode: BrowserViewerMode = "live"): () => void {
    const entry = { fn: listener, mode };
    this.viewers.add(entry);
    if (mode === "live") clearTimeout(this.idle);
    try { listener({ type: "state", ...this.getMergedState() }); } catch { /* ignore */ }
    if (mode === "live" && this.lastFrame && this.lastFrame.tabId === this.activeTabId) {
      try { listener({ type: "frame", ...this.lastFrame }); } catch { /* ignore */ }
    } else if (mode === "thumb" && this.lastThumb) {
      try {
        listener({
          type: "thumb",
          data: this.lastThumb.base64,
          width: this.lastThumb.width,
          height: this.lastThumb.height,
          at: this.lastThumb.at,
        });
      } catch { /* ignore */ }
    }
    if (mode === "live" && !this.screencastActive && !this.closed) {
      this.screencastActive = true;
      void this.startViewerFeed();
    }
    return () => {
      this.viewers.delete(entry);
      if (this.liveViewerCount === 0 && this.screencastActive) {
        this.screencastActive = false;
        const scTab = this.screencastTabCdp;
        this.screencastTabCdp = undefined;
        if (scTab && !this.closed) {
          void this.send("Page.stopScreencast", {}, AbortSignal.timeout(2_000), scTab).catch(() => undefined);
        }
        if (!this.active) this.scheduleIdle();
      }
    };
  }

  pauseScreencast() {
    if (!this.screencastActive) return;
    this.screencastActive = false;
    const scTab = this.screencastTabCdp;
    this.screencastTabCdp = undefined;
    if (scTab && !this.closed) {
      void this.send("Page.stopScreencast", {}, AbortSignal.timeout(2_000), scTab).catch(() => undefined);
    }
  }

  resumeScreencastIfWatched() {
    if (this.liveViewerCount > 0 && !this.closed) {
      this.screencastActive = true;
      void this.startViewerFeed();
    }
  }

  private async startViewerFeed() {
    try {
      const signal = AbortSignal.timeout(5_000);
      const tab = await this.ensureTab(signal);
      if (this.screencastTabCdp && this.screencastTabCdp !== tab.cdpSessionId) {
        void this.send("Page.stopScreencast", {}, AbortSignal.timeout(1_500), this.screencastTabCdp).catch(() => undefined);
      }
      if (!this.screencastActive || tab !== this.activeTab) return;
      this.screencastTabCdp = tab.cdpSessionId;
      await this.send("Page.startScreencast", { format: "jpeg", quality: 82, maxWidth: 1440, maxHeight: 1000 }, signal, tab.cdpSessionId).catch(() => undefined);
      // A background or static page may not produce a screencast frame immediately.
      const metrics = await this.send("Page.getLayoutMetrics", {}, signal, tab.cdpSessionId);
      const viewport = metrics.cssVisualViewport as { clientWidth?: number; clientHeight?: number } | undefined;
      if (viewport?.clientWidth && viewport.clientHeight) {
        const shot = await this.send("Page.captureScreenshot", { format: "jpeg", quality: 82 }, signal, tab.cdpSessionId);
        if (typeof shot.data === "string") this.publishFrame(tab, shot.data, viewport.clientWidth, viewport.clientHeight);
      }
      await this.refreshLocation(signal).catch(() => undefined);
    } catch { /* closed */ }
  }

  private publishFrame(tab: BrowserTabRecord, data: string, width: number, height: number) {
    if (!this.screencastActive || tab !== this.activeTab || tab.cdpSessionId !== this.screencastTabCdp) return;
    this.lastFrame = { data, width, height, browserId: this.browserId, tabId: tab.tabId };
    if (Date.now() - this.lastThumbCaptureAt >= 450) this.storeThumbBase64(data, width, height);
    this.emitViewer({ type: "frame", ...this.lastFrame });
  }

  private storeThumbBase64(base64: string, width = 1440, height = 1000) {
    const nowMs = Date.now();
    this.lastThumbCaptureAt = nowMs;
    this.lastThumb = {
      data: Buffer.from(base64, "base64"),
      base64,
      width,
      height,
      at: nowMs,
    };
    this.emitViewer({ type: "thumb", data: base64, width, height, at: nowMs });
  }

  async refreshThumbnail(signal: AbortSignal, force = false): Promise<number | undefined> {
    if (this.closed) return this.lastThumb?.at;
    const tab = this.activeTab;
    if (!tab || !tab.url || !/^https?:/.test(tab.url)) return this.lastThumb?.at;
    const nowMs = Date.now();
    if (!force && nowMs - this.lastThumbCaptureAt < 450) return this.lastThumb?.at;
    if (this.lastFrame && this.screencastActive && !force && nowMs - this.lastThumbCaptureAt < 900) {
      return this.lastThumb?.at;
    }
    const shot = await this.send("Page.captureScreenshot", { format: "jpeg", quality: 45 }, signal, tab.cdpSessionId).catch(() => undefined);
    if (shot && typeof shot.data === "string") {
      this.storeThumbBase64(shot.data, 1440, 1000);
      return this.lastThumb?.at;
    }
    return this.lastThumb?.at;
  }

  private async refreshLocation(signal: AbortSignal) {
    const tab = this.activeTab;
    if (!tab) return;
    const info = await this.evaluateOnTab<{ url?: string; title?: string }>(
      tab,
      '({ url: location.protocol.startsWith("http") ? location.href : undefined, title: document.title })',
      signal,
    ).catch(() => undefined);
    if (info) this.setTabLocation(tab, info.url, info.title);
  }

  private async setupCdpTarget(tab: BrowserTabRecord, signal: AbortSignal) {
    if (!this.stealthUa) {
      const ver = await this.send("Browser.getVersion", {}, signal).catch(() => undefined);
      const rawUa = typeof ver?.userAgent === "string" ? ver.userAgent : "";
      this.stealthUa = rawUa ? rawUa.replace(/HeadlessChrome/gi, "Chrome") : "";
    }
    if (this.stealthUa) {
      await this.send("Emulation.setUserAgentOverride", { userAgent: this.stealthUa }, signal, tab.cdpSessionId).catch(() => undefined);
    }
    await this.send("Page.addScriptToEvaluateOnNewDocument", {
      source: "try{Object.defineProperty(navigator,'webdriver',{get:()=>undefined});}catch{}",
    }, signal, tab.cdpSessionId).catch(() => undefined);
    if (this.downloadDir) {
      await mkdir(this.downloadDir, { recursive: true, mode: 0o700 });
      await this.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: this.downloadDir }, signal, tab.cdpSessionId).catch(() => undefined);
      await this.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: this.downloadDir }, signal).catch(() => undefined);
    } else {
      await this.send("Browser.setDownloadBehavior", { behavior: "deny" }, signal).catch(() => undefined);
    }
    await this.send("Page.enable", {}, signal, tab.cdpSessionId);
    await this.send("DOM.enable", {}, signal, tab.cdpSessionId).catch(() => undefined);
    await this.send("Accessibility.enable", {}, signal, tab.cdpSessionId).catch(() => undefined);
    if (this.captureTelemetry) {
      await this.send("Runtime.enable", {}, signal, tab.cdpSessionId).catch(() => undefined);
      await this.send("Log.enable", {}, signal, tab.cdpSessionId).catch(() => undefined);
      await this.send("Network.enable", {}, signal, tab.cdpSessionId).catch(() => undefined);
    }
  }

  private async ensureAutoAttach(signal: AbortSignal) {
    if (this.autoAttachEnabled) return;
    this.autoAttachEnabled = true;
    this.suppressTargetCreated = true;
    try {
      await this.send("Target.setDiscoverTargets", { discover: true }, signal).catch(() => undefined);
    } finally {
      this.suppressTargetCreated = false;
    }
  }

  async createTab(url?: string, label?: string, signal: AbortSignal = AbortSignal.timeout(15_000)): Promise<BrowserTabRecord> {
    while (this.tabs.length >= MAX_TABS_PER_BROWSER) {
      const victim = this.tabs.find((t) => t.tabId !== this.activeTabId) ?? this.tabs[0];
      if (!victim) break;
      await this.closeTab(victim.tabId, signal).catch(() => this.removeTabRecord(victim));
    }
    if (label && this.tabs.some((t) => t.label?.toLowerCase() === label.toLowerCase())) {
      throw new Error(`A tab labeled '${label}' already exists. Switch to it with tab_switch or use a distinct label.`);
    }
    await this.ensureAutoAttach(signal);
    this.creatingTarget = true;
    let targetId = "";
    let cdpSessionId = "";
    try {
      // Reuse Chrome's initial blank page on the very first tab instead of spawning an orphan "New Tab".
      if (this.tabs.length === 0) {
        const existing = await this.send("Target.getTargets", {}, signal).catch(() => ({}));
        const infos = (existing as { targetInfos?: Array<{ targetId?: string; type?: string }> }).targetInfos ?? [];
        const initialPage = infos.find((t) => t.type === "page" && t.targetId && !this.tabByTargetId.has(t.targetId));
        if (initialPage?.targetId) {
          targetId = initialPage.targetId;
        }
      }
      if (!targetId) {
        const created = await this.send("Target.createTarget", { url: "about:blank" }, signal);
        targetId = String(created.targetId ?? "");
      }
      const attached = await this.send("Target.attachToTarget", { targetId, flatten: true }, signal);
      cdpSessionId = String(attached.sessionId ?? "");
      if (!targetId || !cdpSessionId) throw new Error("Could not open a browser tab.");
    } finally {
      this.creatingTarget = false;
    }

    const tab: BrowserTabRecord = {
      tabId: `t${this.nextTabNum++}`,
      ...(label ? { label } : {}),
      targetId,
      cdpSessionId,
      url: url && /^https?:/.test(url) ? url : undefined,
      refMap: new TabRefMap(),
      consoleLogs: [],
      networkOrder: [],
      networkById: new Map(),
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    };
    this.tabs.push(tab);
    this.tabByCdpSession.set(cdpSessionId, tab);
    this.tabByTargetId.set(targetId, tab);
    this.activeTabId = tab.tabId;

    await this.setupCdpTarget(tab, signal);
    await this.send("Target.activateTarget", { targetId }, signal).catch(() => undefined);

    if (url) {
      const target = httpUrl(url);
      tab.url = target.href;
      const { errorText } = await this.send("Page.navigate", { url: target.href }, signal, cdpSessionId);
      if (typeof errorText === "string") throw new Error(errorText);
      await this.waitReady(tab, signal);
      await this.refreshLocation(signal);
    }

    if (this.liveViewerCount > 0) {
      this.screencastActive = true;
      void this.startViewerFeed();
    }
    this.emitStateChange();
    return tab;
  }

  async ensureTab(signal: AbortSignal): Promise<BrowserTabRecord> {
    if (this.activeTab) return this.activeTab;
    return this.createTab(undefined, undefined, signal);
  }

  findTab(ref: string): BrowserTabRecord | undefined {
    const clean = ref.trim();
    return this.tabs.find((t) => t.tabId === clean)
      ?? this.tabs.find((t) => t.label?.toLowerCase() === clean.toLowerCase())
      ?? this.tabs.find((t) => t.targetId === clean);
  }

  async switchTab(ref: string, signal: AbortSignal = AbortSignal.timeout(10_000)): Promise<BrowserTabRecord> {
    const tab = this.findTab(ref);
    if (!tab) {
      const names = this.tabs.map((t) => t.label ? `${t.tabId} (${t.label})` : t.tabId).join(", ");
      throw new Error(`Tab '${ref}' not found. Open tabs: ${names || "none"}.`);
    }
    if (this.activeTabId !== tab.tabId) {
      if (this.screencastActive && this.screencastTabCdp && this.screencastTabCdp !== tab.cdpSessionId) {
        void this.send("Page.stopScreencast", {}, AbortSignal.timeout(1_500), this.screencastTabCdp).catch(() => undefined);
      }
      this.activeTabId = tab.tabId;
      tab.lastActiveAt = Date.now();
      await this.send("Target.activateTarget", { targetId: tab.targetId }, signal).catch(() => undefined);
      if (this.liveViewerCount > 0) {
        this.screencastActive = true;
        void this.startViewerFeed();
      }
    }
    await this.refreshThumbnail(signal, true).catch(() => undefined);
    this.emitStateChange();
    return tab;
  }

  async closeTab(ref?: string, signal: AbortSignal = AbortSignal.timeout(8_000)): Promise<{ remainingTabs: number }> {
    const tab = ref ? this.findTab(ref) : this.activeTab;
    if (!tab) throw new Error(ref ? `Tab '${ref}' not found.` : "No tab is open.");
    await this.send("Target.closeTarget", { targetId: tab.targetId }, signal).catch(() => undefined);
    this.removeTabRecord(tab);
    if (this.tabs.length > 0 && this.liveViewerCount > 0) {
      this.screencastActive = true;
      void this.startViewerFeed();
    }
    this.emitStateChange();
    return { remainingTabs: this.tabs.length };
  }

  private removeTabRecord(tab: BrowserTabRecord) {
    this.tabs = this.tabs.filter((t) => t.tabId !== tab.tabId);
    this.tabByCdpSession.delete(tab.cdpSessionId);
    this.tabByTargetId.delete(tab.targetId);
    tab.refMap.clear();
    if (this.activeTabId === tab.tabId) {
      this.activeTabId = this.tabs[this.tabs.length - 1]?.tabId;
    }
  }

  startRecording(title = "Recorded task"): TeachRecording {
    const rec: TeachRecording = {
      id: id("rec"),
      sessionId: this.sessionId,
      title: title.trim() || "Recorded task",
      startUrl: this.activeTab?.url || undefined,
      startedAt: Date.now(),
      steps: [],
    };
    this.recording = rec;
    return rec;
  }

  stopRecording(): TeachRecording | null {
    if (!this.recording) return null;
    this.recording.stoppedAt = Date.now();
    const finished = this.recording;
    this.recording = null;
    return finished;
  }

  private recordTeachStep(step: Omit<RecordedAction, "seq"> & { inputType?: string }): void {
    if (!this.recording) return;
    const safe = sanitizeRecordedStep(step);
    const prev = this.recording.steps[this.recording.steps.length - 1];
    const targetPrev = prev?.selector ?? prev?.label ?? prev?.refText ?? "";
    const targetCur = safe.selector ?? safe.label ?? safe.refText ?? "";
    if (
      safe.kind === "type"
      && prev?.kind === "type"
      && !prev.masked
      && !safe.masked
      && targetPrev.length > 0
      && targetPrev === targetCur
    ) {
      prev.text = `${prev.text ?? ""}${safe.text ?? ""}`;
      prev.timestamp = safe.timestamp;
      return;
    }
    const seq = this.recording.steps.length + 1;
    this.recording.steps.push({ ...safe, seq });
    if (this.recording.steps.length > 500) this.recording.steps.shift();
  }

  private async describePointTarget(x: number, y: number, signal: AbortSignal) {
    if (!this.activeTab) return undefined;
    try {
      return await this.evaluateOnTab<{ selector?: string; label?: string; refText?: string; inputType?: string } | undefined>(
        this.activeTab,
        `(() => {
          const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
          if (!el) return undefined;
          const t = el instanceof HTMLElement ? (el.innerText || el.textContent || "").trim().slice(0, 60) : "";
          const aria = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || "";
          const inputType = el instanceof HTMLInputElement ? (el.type || "text").toLowerCase() : undefined;
          const idAttr = el.id ? "#" + CSS.escape(el.id) : undefined;
          const nameAttr = el.getAttribute("name") ? el.tagName.toLowerCase() + '[name="' + el.getAttribute("name") + '"]' : undefined;
          return { selector: idAttr || nameAttr || el.tagName.toLowerCase(), label: aria || undefined, refText: t || undefined, inputType };
        })()`,
        signal,
      );
    } catch { return undefined; }
  }

  private async describeFocusedTarget(signal: AbortSignal) {
    if (!this.activeTab) return undefined;
    try {
      return await this.evaluateOnTab<{ selector?: string; label?: string; inputType?: string } | undefined>(
        this.activeTab,
        `(() => {
          const el = document.activeElement;
          if (!el) return undefined;
          const aria = el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || "";
          const inputType = el instanceof HTMLInputElement ? (el.type || "text").toLowerCase() : undefined;
          const idAttr = el.id ? "#" + CSS.escape(el.id) : undefined;
          const nameAttr = el.getAttribute("name") ? el.tagName.toLowerCase() + '[name="' + el.getAttribute("name") + '"]' : undefined;
          return { selector: idAttr || nameAttr || el.tagName.toLowerCase(), label: aria || undefined, inputType };
        })()`,
        signal,
      );
    } catch { return undefined; }
  }

  dispatchInput(command: BrowserInputCommand, outputDir?: string): Promise<{ ok: true; state: BrowserLiveState; screenshotPath?: string }> {
    const task = this.inputQueue.then(async () => {
      if (this.closed) throw new Error("Browser closed.");
      this.lastActivityAt = Date.now();
      const signal = AbortSignal.timeout(15_000);
      if (command.type === "clear_attention") {
        this.attentionReason = undefined;
        const merged = this.getMergedState();
        broadcastSessionState(this.sessionId, merged);
        this.emitViewer({ type: "state", ...merged });
        return { ok: true as const, state: merged };
      }
      if (command.type === "tab_new") {
        if (this.recording) this.recordTeachStep({ kind: "tab", timestamp: Date.now(), action: "new", url: command.url });
        await this.createTab(command.url, command.label, signal);
        await this.refreshThumbnail(signal, true).catch(() => undefined);
        const merged = this.getMergedState();
        broadcastSessionState(this.sessionId, merged);
        return { ok: true as const, state: merged };
      }
      if (command.type === "tab_switch") {
        await this.switchTab(command.tabId, signal);
        const merged = this.getMergedState();
        broadcastSessionState(this.sessionId, merged);
        return { ok: true as const, state: merged };
      }
      if (command.type === "tab_close") {
        const res = await this.closeTab(command.tabId, signal);
        if (res.remainingTabs === 0) {
          this.close();
          const next = buildMergedSessionState(this.sessionId) ?? { open: false };
          broadcastSessionState(this.sessionId, next);
          return { ok: true as const, state: next };
        }
        await this.refreshThumbnail(signal, true).catch(() => undefined);
        const merged = this.getMergedState();
        broadcastSessionState(this.sessionId, merged);
        return { ok: true as const, state: merged };
      }
      if (command.type === "mouse" || command.type === "wheel") {
        if (!Number.isFinite(command.x) || !Number.isFinite(command.y)) throw new Error("Invalid browser pointer position.");
        const tab = await this.ensureTab(signal);
        const wrongTab = command.tabId && command.tabId !== tab.tabId;
        const wrongBrowser = command.browserId && (command.browserId !== this.browserId || getSessionBrowser(this.sessionId) !== this);
        if (wrongTab || wrongBrowser) return { ok: true as const, state: this.getMergedState() };
        const point = { x: Math.max(0, command.x), y: Math.max(0, command.y) };
        if (command.type === "wheel") {
          await this.send("Input.dispatchMouseEvent", {
            type: "mouseWheel", ...point, deltaX: command.deltaX, deltaY: command.deltaY,
          }, signal, tab.cdpSessionId);
          return { ok: true as const, state: this.getMergedState() };
        }
        this.attentionReason = undefined;
        if (this.recording && command.eventType === "mousePressed" && (command.button ?? "left") === "left") {
          const target = await this.describePointTarget(point.x, point.y, signal);
          this.recordTeachStep({
            kind: "click",
            timestamp: Date.now(),
            url: this.activeTab?.url,
            selector: target?.selector,
            label: target?.label,
            refText: target?.refText,
            inputType: target?.inputType,
          });
        }
        await this.send("Input.dispatchMouseEvent", {
          type: command.eventType,
          ...point,
          button: command.button ?? (command.eventType === "mouseMoved" ? "none" : "left"),
          buttons: command.buttons,
          clickCount: command.clickCount ?? (command.eventType === "mouseMoved" ? 0 : 1),
          modifiers: command.modifiers ?? 0,
        }, signal, tab.cdpSessionId);
        if (command.eventType === "mouseReleased") {
          setTimeout(() => { void this.refreshLocation(AbortSignal.timeout(3_000)); }, 150);
        }
      } else if (command.type === "text") {
        this.attentionReason = undefined;
        if (this.recording && command.text) {
          const target = await this.describeFocusedTarget(signal);
          this.recordTeachStep({
            kind: "type",
            timestamp: Date.now(),
            selector: target?.selector,
            label: target?.label,
            inputType: target?.inputType,
            text: command.text,
          });
        }
        await this.page("Input.insertText", { text: command.text }, signal);
      } else if (command.type === "key") {
        this.attentionReason = undefined;
        const k = resolveCdpKey(command.key);
        const mod = command.modifiers ?? 0;
        if (this.recording && command.eventType === "keyDown") {
          const target = await this.describeFocusedTarget(signal);
          if (command.key.length === 1 && !mod) {
            this.recordTeachStep({
              kind: "type",
              timestamp: Date.now(),
              selector: target?.selector,
              label: target?.label,
              inputType: target?.inputType,
              text: command.key,
            });
          } else {
            this.recordTeachStep({
              kind: "key",
              timestamp: Date.now(),
              selector: target?.selector,
              label: target?.label,
              key: k.key,
            });
          }
        }
        const commands = (mod & (2 | 4)) && command.key.toLowerCase() === "a" ? ["selectAll"] : undefined;
        await this.page("Input.dispatchKeyEvent", {
          type: command.eventType === "keyDown" ? (k.text && !mod ? "keyDown" : "rawKeyDown") : "keyUp",
          key: k.key,
          code: k.code,
          ...(command.eventType === "keyDown" && k.text && !mod ? { text: k.text, unmodifiedText: k.text } : {}),
          modifiers: mod,
          windowsVirtualKeyCode: k.keyCode,
          nativeVirtualKeyCode: k.keyCode,
          ...(commands ? { commands } : {}),
        }, signal);
        if (command.key === "Enter" && command.eventType === "keyUp") {
          setTimeout(() => { void this.refreshLocation(AbortSignal.timeout(3_000)); }, 250);
        }
      } else if (command.type === "navigate") {
        this.attentionReason = undefined;
        const target = httpUrl(command.url);
        if (this.recording) this.recordTeachStep({ kind: "navigate", timestamp: Date.now(), url: target.href });
        const { errorText } = await this.page("Page.navigate", { url: target.href }, signal);
        if (typeof errorText === "string") throw new Error(errorText);
        if (this.activeTab) await this.waitReady(this.activeTab, signal);
        await this.refreshLocation(signal);
        await this.refreshThumbnail(signal, true).catch(() => undefined);
      } else if (command.type === "reload") {
        if (this.recording) this.recordTeachStep({ kind: "history", timestamp: Date.now(), action: "reload" });
        await this.page("Page.reload", {}, signal);
        if (this.activeTab) await this.waitReady(this.activeTab, signal);
        await this.refreshLocation(signal);
        await this.refreshThumbnail(signal, true).catch(() => undefined);
      } else if (command.type === "history") {
        if (this.recording) this.recordTeachStep({ kind: "history", timestamp: Date.now(), action: command.delta < 0 ? "back" : "forward" });
        const hist = await this.page("Page.getNavigationHistory", {}, signal) as {
          currentIndex?: number;
          entries?: Array<{ id: number; url: string }>;
        };
        const entries = hist.entries ?? [];
        const nextIdx = (hist.currentIndex ?? 0) + command.delta;
        const entry = entries[nextIdx];
        if (entry) {
          await this.page("Page.navigateToHistoryEntry", { entryId: entry.id }, signal);
          if (this.activeTab) await this.waitReady(this.activeTab, signal);
          await this.refreshLocation(signal);
          await this.refreshThumbnail(signal, true).catch(() => undefined);
        }
      } else if (command.type === "snap") {
        const { data } = await this.page("Page.captureScreenshot", { format: "png" }, signal);
        if (typeof data !== "string") throw new Error("Screenshot failed.");
        const dir = join(outputDir ?? tmpdir(), "screenshots");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const screenshotPath = join(dir, `browser-${randomUUID()}.png`);
        await writeFile(screenshotPath, Buffer.from(data, "base64"), { mode: 0o600 });
        return { ok: true as const, state: this.getMergedState(), screenshotPath };
      }
      const merged = this.getMergedState();
      return { ok: true as const, state: merged };
    });
    this.inputQueue = task.catch(() => undefined);
    return task;
  }

  private async waitReady(tab: BrowserTabRecord, signal: AbortSignal) {
    for (let attempt = 0; attempt < 25; attempt++) {
      signal.throwIfAborted();
      try {
        if (await this.evaluateOnTab<boolean>(tab, 'location.protocol !== "about:" && document.readyState !== "loading"', signal)) {
          break;
        }
      } catch {
        if (attempt === 24) break;
      }
      await Bun.sleep(90);
    }
    if (this.persistentProfile) void this.extendPersistentSessionCookies();
  }

  private async extendPersistentSessionCookies() {
    if (!this.persistentProfile || this.closed) return;
    const now = Date.now();
    if (now - this.lastCookieExtendAt < 15_000) return;
    this.lastCookieExtendAt = now;
    try {
      const res = await this.send("Network.getAllCookies", {}, AbortSignal.timeout(2_500)) as { cookies?: CdpCookieLike[] };
      const upgrades = collectPersistentCookieUpgrades(res.cookies ?? [], now);
      if (upgrades.length > 0 && !this.closed) {
        await this.send("Network.setCookies", { cookies: upgrades }, AbortSignal.timeout(2_500));
      }
    } catch { /* best-effort cookie persistence */ }
  }

  async setCookies(cookies: Array<CdpCookieLike & { url?: string }>, signal: AbortSignal = AbortSignal.timeout(8_000)): Promise<number> {
    if (!cookies.length) return 0;
    const tab = await this.ensureTab(signal);
    const targetSession = tab.cdpSessionId;
    try {
      await this.send("Network.setCookies", { cookies }, signal, targetSession);
      return cookies.length;
    } catch {
      let applied = 0;
      for (const cookie of cookies) {
        try {
          const res = await this.send("Network.setCookie", cookie, signal, targetSession) as { success?: boolean };
          if (res?.success !== false) applied++;
        } catch {
          /* skip individual rejected cookie */
        }
      }
      return applied;
    }
  }

  async getAllCookies(signal: AbortSignal = AbortSignal.timeout(8_000)): Promise<ImportedBrowserCookie[]> {
    let rawCookies: CdpCookieLike[] | undefined;
    try {
      const res = await this.send("Storage.getCookies", {}, signal) as { cookies?: CdpCookieLike[] };
      if (Array.isArray(res?.cookies)) rawCookies = res.cookies;
    } catch { /* fall back to page-level Network.getAllCookies */ }
    if (!rawCookies) {
      try {
        const res = await this.page("Network.getAllCookies", {}, signal) as { cookies?: CdpCookieLike[] };
        if (Array.isArray(res?.cookies)) rawCookies = res.cookies;
      } catch {
        rawCookies = [];
      }
    }
    const out: ImportedBrowserCookie[] = [];
    for (const c of rawCookies ?? []) {
      if (!c.name || !c.domain) continue;
      const isSession = c.session === true || typeof c.expires !== "number" || c.expires <= 0;
      out.push({
        name: c.name,
        value: c.value ?? "",
        domain: c.domain,
        ...(c.path ? { path: c.path } : {}),
        ...(typeof c.secure === "boolean" ? { secure: c.secure } : {}),
        ...(typeof c.httpOnly === "boolean" ? { httpOnly: c.httpOnly } : {}),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        ...(typeof c.expires === "number" && c.expires > 0 ? { expirationDate: c.expires } : {}),
        ...(isSession ? { session: true } : {}),
      });
    }
    return out;
  }

  async waitForExit(timeoutMs = 500): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>((resolveExit) => {
      const timer = setTimeout(() => {
        this.child.off("close", onClose);
        resolveExit();
      }, timeoutMs);
      const onClose = () => {
        clearTimeout(timer);
        resolveExit();
      };
      this.child.once("close", onClose);
    });
  }

  private recordTelemetry(event: ProtocolResult, tab?: BrowserTabRecord) {
    if (!this.captureTelemetry || !event.method || !tab) return;
    const params = event.params;
    if (event.method === "Runtime.consoleAPICalled" && params) {
      const text = redact((params.args ?? [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
        .filter(Boolean)
        .join(" "))
        .slice(0, 1000);
      this.pushConsole(tab, { type: params.type ?? "log", text, timestamp: Date.now() });
      return;
    }
    if (event.method === "Runtime.exceptionThrown" && params?.exceptionDetails) {
      const ex = params.exceptionDetails;
      const text = redact(ex.exception?.description || ex.text || ex.exception?.className || "Uncaught exception").slice(0, 1000);
      this.pushConsole(tab, { type: "exception", text, url: ex.url ? redactUrl(ex.url) : undefined, timestamp: Date.now() });
      return;
    }
    if (event.method === "Log.entryAdded" && params?.entry) {
      const entry = params.entry;
      this.pushConsole(tab, {
        type: entry.level ?? "log",
        text: redact(entry.text ?? "").slice(0, 1000),
        url: entry.url ? redactUrl(entry.url) : undefined,
        timestamp: Date.now(),
      });
      return;
    }
    if (event.method === "Network.requestWillBeSent" && params?.requestId && params.request) {
      const id = params.requestId;
      if (!tab.networkById.has(id)) {
        tab.networkOrder.push(id);
        while (tab.networkOrder.length > MAX_NETWORK_REQUESTS) {
          const oldest = tab.networkOrder.shift();
          if (oldest) tab.networkById.delete(oldest);
        }
      }
      tab.networkById.set(id, {
        requestId: id,
        url: redactUrl(params.request.url ?? "").slice(0, 1000),
        method: params.request.method ?? "GET",
        resourceType: params.type,
        timestamp: Date.now(),
      });
      return;
    }
    if (event.method === "Network.responseReceived" && params?.requestId && params.response) {
      const entry = tab.networkById.get(params.requestId);
      if (entry) {
        entry.status = params.response.status;
        entry.statusText = params.response.statusText;
        entry.mimeType = params.response.mimeType;
      }
      return;
    }
    if (event.method === "Network.loadingFailed" && params?.requestId) {
      const entry = tab.networkById.get(params.requestId);
      if (entry) {
        entry.failed = true;
        entry.errorText = params.errorText ?? "Failed";
      }
    }
  }

  private pushConsole(tab: BrowserTabRecord, entry: ConsoleEntry) {
    tab.consoleLogs.push(entry);
    while (tab.consoleLogs.length > MAX_CONSOLE_LOGS) tab.consoleLogs.shift();
  }

  getConsoleLogs(limit = 50, clear = false): ConsoleEntry[] {
    const tab = this.activeTab;
    if (!tab) return [];
    const slice = tab.consoleLogs.slice(-Math.min(limit, MAX_CONSOLE_LOGS));
    if (clear) tab.consoleLogs = [];
    return slice;
  }

  getNetworkRequests(failedOnly = false, limit = 50): NetworkEntry[] {
    const tab = this.activeTab;
    if (!tab) return [];
    const entries = tab.networkOrder
      .map((id) => tab.networkById.get(id))
      .filter((e): e is NetworkEntry => Boolean(e))
      .filter((e) => !failedOnly || Boolean(e.failed) || (typeof e.status === "number" && e.status >= 400));
    return entries.slice(-Math.min(limit, 50));
  }

  private async handlePopupTarget(targetInfo: { targetId?: string; type?: string; url?: string; title?: string; openerId?: string }) {
    if (this.closed || this.creatingTarget || this.suppressTargetCreated || targetInfo.type !== "page" || !targetInfo.targetId) return;
    if (!targetInfo.openerId && this.tabs.length === 0) return;
    if (this.tabByTargetId.has(targetInfo.targetId) || this.tabs.length >= MAX_TABS_PER_BROWSER) return;
    try {
      const attached = await this.send("Target.attachToTarget", { targetId: targetInfo.targetId, flatten: true }, AbortSignal.timeout(4_000));
      const cdpSessionId = String(attached.sessionId ?? "");
      if (!cdpSessionId || this.tabByTargetId.has(targetInfo.targetId)) return;
      const tab: BrowserTabRecord = {
        tabId: `t${this.nextTabNum++}`,
        targetId: targetInfo.targetId,
        cdpSessionId,
        url: targetInfo.url && /^https?:/.test(targetInfo.url) ? targetInfo.url : undefined,
        title: targetInfo.title?.slice(0, 200),
        refMap: new TabRefMap(),
        consoleLogs: [],
        networkOrder: [],
        networkById: new Map(),
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
      };
      this.tabs.push(tab);
      this.tabByCdpSession.set(cdpSessionId, tab);
      this.tabByTargetId.set(targetInfo.targetId, tab);
      this.activeTabId = tab.tabId;
      await this.setupCdpTarget(tab, AbortSignal.timeout(5_000));
      if (this.liveViewerCount > 0) {
        this.screencastActive = true;
        void this.startViewerFeed();
      }
      this.emitStateChange();
    } catch { /* ignore transient target */ }
  }

  private receive(chunk: Buffer) {
    this.bytes = Buffer.concat([this.bytes, chunk]);
    if (this.bytes.length > 16 * 1024 * 1024) return this.close();
    let newline: number;
    while ((newline = this.bytes.indexOf(0)) >= 0) {
      const frame = this.bytes.subarray(0, newline).toString("utf8");
      this.bytes = this.bytes.subarray(newline + 1);
      try {
        const data = JSON.parse(frame) as ProtocolResult;
        if (typeof data.id === "number") {
          this.pending.get(data.id)?.(data);
        } else {
          const eventTab = (data.sessionId ? this.tabByCdpSession.get(data.sessionId) : undefined) ?? this.activeTab;
          if (data.method === "Page.screencastFrame" && data.params?.data && typeof data.params.sessionId === "number") {
            const ackId = data.params.sessionId;
            const scSession = data.sessionId ?? this.screencastTabCdp;
            if (scSession && !this.closed) {
              void this.send("Page.screencastFrameAck", { sessionId: ackId }, AbortSignal.timeout(2_000), scSession).catch(() => undefined);
            }
            const meta = data.params.metadata;
            if (eventTab && meta?.deviceWidth && meta.deviceHeight) {
              this.publishFrame(eventTab, data.params.data, meta.deviceWidth, meta.deviceHeight);
            }
          } else if (data.method === "Page.frameNavigated" && data.params?.frame && !data.params.frame.parentId && eventTab) {
            const isBfcache = data.params.navigationType === "BackForwardCacheRestore";
            eventTab.refMap.onNavigated(data.params.frame.loaderId, isBfcache);
            eventTab.lastDialog = undefined;
            this.setTabLocation(eventTab, data.params.frame.url);
          } else if (data.method === "Page.navigatedWithinDocument" && data.params?.url && eventTab) {
            this.setTabLocation(eventTab, data.params.url);
          } else if (data.method === "Target.targetCreated" && data.params?.targetInfo) {
            void this.handlePopupTarget(data.params.targetInfo);
          } else if (data.method === "Target.targetInfoChanged" && data.params?.targetInfo?.targetId) {
            const target = this.tabByTargetId.get(data.params.targetInfo.targetId);
            if (target) this.setTabLocation(target, data.params.targetInfo.url, data.params.targetInfo.title);
          } else if (data.method === "Target.targetDestroyed" && data.params?.targetId) {
            const target = this.tabByTargetId.get(data.params.targetId);
            if (target) {
              this.removeTabRecord(target);
              this.emitStateChange();
            }
          }
          this.recordTelemetry(data, eventTab);
          this.observe?.(data);
        }
        if (data.method === "Page.javascriptDialogOpening" && this.active) {
          const dlgSession = data.sessionId ?? this.activeTab?.cdpSessionId;
          const dlgTab = (data.sessionId ? this.tabByCdpSession.get(data.sessionId) : undefined) ?? this.activeTab;
          if (dlgTab) {
            const dlgParams = data.params as { type?: string; message?: string } | undefined;
            dlgTab.lastDialog = {
              type: String(dlgParams?.type ?? "alert"),
              message: String(dlgParams?.message ?? "").slice(0, 200),
              at: Date.now(),
            };
          }
          if (dlgSession) {
            const accept = data.params?.type === "alert" || data.params?.type === "beforeunload";
            void this.send("Page.handleJavaScriptDialog", { accept }, this.active.signal, dlgSession).catch(() => undefined);
          }
        }
      } catch {
        this.close();
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.unsubWake();
    this.unregisterCleanup();
    this.screencastActive = false;
    this.screencastTabCdp = undefined;
    clearTimeout(this.idle);
    if (this.pendingStateTimer) {
      clearTimeout(this.pendingStateTimer);
      this.pendingStateTimer = undefined;
    }
    this.active?.abort();
    for (const resolvePending of this.pending.values()) resolvePending({ error: { message: "The browser closed." } });
    unregisterBrowserSlot(this.slotKey);
    const nextState = buildMergedSessionState(this.sessionId) ?? { open: false };
    this.emitViewer({ type: "state", ...nextState });
    this.viewers.clear();
    this.tabs = [];
    this.tabByCdpSession.clear();
    this.tabByTargetId.clear();
    if (this.persistentProfile && this.child.exitCode === null && this.child.signalCode === null && this.input.writable) {
      // Let Chrome flush its profile before another task opens the same directory.
      try {
        this.input.write(JSON.stringify({ id: ++this.counter, method: "Browser.close" }) + "\0");
        const closing = this.waitForExit(1500).then(async () => {
          if (this.child.exitCode === null && this.child.signalCode === null) {
            killProcessGroup(this.child.pid);
            await this.waitForExit(500);
          }
          if (closingProfiles.get(this.profileDir) === closing) closingProfiles.delete(this.profileDir);
        });
        closingProfiles.set(this.profileDir, closing);
        return;
      } catch { /* broken browser pipe */ }
    }
    killProcessGroup(this.child.pid);
    try { this.child.kill(); } catch { /* already exited */ }
    this.child.unref();
  }

  async use<T>(signal: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.active) throw new Error("The browser slot is already executing an action.");
    clearTimeout(this.idle);
    this.lastActivityAt = Date.now();
    const active = new AbortController();
    this.active = active;
    try {
      return await run(AbortSignal.any([signal, active.signal, AbortSignal.timeout(25_000)]));
    } finally {
      this.active = undefined;
      if (signal.aborted) this.close();
      if (!this.closed) this.scheduleIdle();
    }
  }

  send: CdpSend = async (method: string, params: unknown = {}, signal: AbortSignal = AbortSignal.timeout(15_000), sessionId?: string) => {
    signal.throwIfAborted();
    if (this.closed) throw new Error("The browser closed.");
    const id = ++this.counter;
    return new Promise((resolvePending, reject) => {
      const abort = () => {
        this.pending.delete(id);
        reject(signal.reason);
      };
      this.pending.set(id, (message) => {
        this.pending.delete(id);
        signal.removeEventListener("abort", abort);
        if (message.error) reject(new Error(message.error.message));
        else resolvePending(message.result ?? {});
      });
      signal.addEventListener("abort", abort, { once: true });
      this.input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  };

  async page(method: string, params: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const tab = await this.ensureTab(signal);
    tab.lastActiveAt = Date.now();
    return this.send(method, params, signal, tab.cdpSessionId);
  }

  async evaluateOnTab<T>(tab: BrowserTabRecord, expression: string, signal: AbortSignal): Promise<T> {
    const response = await this.send("Runtime.evaluate", { expression, returnByValue: true }, signal, tab.cdpSessionId);
    if (response.exceptionDetails) {
      const exception = response.result as { description?: string } | undefined;
      throw new Error(exception?.description?.split("\n")[0] || "The page could not complete the action.");
    }
    return (response.result as { value: T }).value;
  }

  async evaluate<T>(expression: string, signal: AbortSignal): Promise<T> {
    const tab = await this.ensureTab(signal);
    return this.evaluateOnTab<T>(tab, expression, signal);
  }
}

const activeBrowserEmitHooks = new Map<string, (event: ChoruxEvent) => void>();

function broadcastSessionState(sessionId: string, state: BrowserLiveState) {
  const hook = activeBrowserEmitHooks.get(sessionId);
  hook?.({ type: "browser.state", sessionId, ...state });
}

function buildMergedSessionState(sessionId: string): BrowserLiveState | undefined {
  const slots = sessionSlotsFor(sessionId);
  if (!slots.length) return undefined;
  const activeKey = activeBrowserKeys.get(sessionId);
  const primary = (activeKey ? browsers.get(activeKey) : undefined) ?? slots[0];
  if (!primary || primary.closed) return undefined;
  const primaryState = primary.getState();
  const allTabs: BrowserTabInfo[] = [];
  for (const s of slots) allTabs.push(...s.listTabs());
  const latestThumb = slots.reduce((best, s) => Math.max(best, s.getThumb()?.at ?? 0), 0);
  return {
    ...primaryState,
    tabs: allTabs,
    browserCount: slots.length,
    ...(latestThumb ? { thumbAt: latestThumb } : {}),
  };
}

async function launchBrowser(executable: string, opts: LaunchOptions): Promise<BrowserSession> {
  const profile = opts.profileDir ?? await mkdtemp(join(tmpdir(), "chorux-browser-"));
  if (opts.profileDir) await mkdir(profile, { recursive: true, mode: 0o700 });
  const allowExternal = process.env.CHORUX_ALLOW_EXTERNAL_BROWSER === "1";
  const effectiveHeaded = allowExternal && Boolean(opts.headed);
  const flags = [
    ...(effectiveHeaded ? [] : ["--headless=new"]),
    "--disable-blink-features=AutomationControlled",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-timer-throttling",
    "--window-size=1440,1000",
    `--user-data-dir=${profile}`,
  ];
  const child = spawn(executable, flags, {
    detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    env: { HOME: homedir(), PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: process.env.LANG },
  });
  return new BrowserSession(child, profile, { ...opts, headed: effectiveHeaded });
}

function matchBrowserProfile(ctx: ToolContext, url: URL, explicitConnector?: string) {
  const profiles = ctx.browserProfiles ?? [];
  if (explicitConnector) {
    const chosen = profiles.find(p => p.id === explicitConnector);
    if (!chosen) throw new Error("Requested account is unavailable. Check granted accounts before proceeding.");
    return chosen;
  }
  if (!profiles.length) return undefined;
  const host = url.hostname.toLowerCase();
  const matches = profiles.filter(p => p.domains.some(d => host === d.toLowerCase() || host.endsWith("." + d.toLowerCase())));
  if (matches.length > 1) throw new Error("Multiple accounts match. Select the intended connector explicitly: " + matches.map(p => p.id).join(", "));
  return matches[0];
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "ESRCH";
  }
}

async function cleanupStaleSingletonLocks(profileDir: string): Promise<void> {
  await closingProfiles.get(profileDir);
  const lockPath = join(profileDir, "SingletonLock");
  let shouldUnlink = false;
  try {
    const linkTarget = await readlink(lockPath);
    const match = /-(\d+)$/.exec(linkTarget);
    const pid = match ? Number(match[1]) : NaN;
    if (!Number.isInteger(pid) || !isProcessAlive(pid)) {
      shouldUnlink = true;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      // Lock symlink already gone; still remove any orphaned socket/cookie files.
      await unlink(join(profileDir, "SingletonSocket")).catch(() => undefined);
      await unlink(join(profileDir, "SingletonCookie")).catch(() => undefined);
      return;
    }
    if (code === "EINVAL") {
      shouldUnlink = true;
    }
  }
  if (!shouldUnlink) return;
  await unlink(lockPath).catch(() => undefined);
  await unlink(join(profileDir, "SingletonSocket")).catch(() => undefined);
  await unlink(join(profileDir, "SingletonCookie")).catch(() => undefined);
}

async function closeConflictingProfileBrowsers(profileDir: string, excludeSlotKey: string): Promise<void> {
  const conflicts = [...browsers.values()].filter(
    (b) => !b.closed && b.profileDir === profileDir && b.slotKey !== excludeSlotKey,
  );
  if (conflicts.length === 0) return;

  // Give any active tool run on the same profile up to 3s to finish cleanly before reclaiming the lock.
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && conflicts.some((b) => !b.closed && b.isActiveToolRun())) {
    await Bun.sleep(100);
  }

  if (conflicts.some(b => !b.closed && (browserRuns.has(b.sessionId) || b.isActiveToolRun() || b.hasLiveViewers() || b.getState().attentionReason))) {
    throw new Error("This browser profile is busy in another session. Retry after it finishes.");
  }
  for (const b of conflicts) {
    b.close();
  }
  await closingProfiles.get(profileDir);
}

function evictIdleBrowserIfFull() {
  for (const [id, b] of browsers) if (b.closed) unregisterBrowserSlot(id);
  if (browsers.size < MAX_OPEN_BROWSERS) return;
  const candidates = [...browsers.values()]
    .filter((b) => !b.closed && !browserRuns.has(b.sessionId) && !b.isActiveToolRun() && !b.hasLiveViewers() && !b.getState().attentionReason)
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
  if (candidates.length > 0) {
    candidates[0].close();
    return;
  }
  throw new Error(`${MAX_OPEN_BROWSERS} browsers are actively in use. Close an idle browser before opening another.`);
}

async function browserFor(
  sessionId: string,
  cwd: string,
  headed?: boolean,
  profile?: { id: string; label: string; dir: string; access: "read" | "act" },
  opts: { slot?: string; persistentDefaultDir?: string } = {},
): Promise<BrowserSession> {
  const slotName = opts.slot?.trim() || "default";
  const slotKey = profile
    ? `${sessionId}:profile:${profile.id}`
    : `${sessionId}:slot:${slotName}`;

  const prevKey = activeBrowserKeys.get(sessionId);
  if (prevKey && prevKey !== slotKey) {
    browsers.get(prevKey)?.pauseScreencast();
  }
  activeBrowserKeys.set(sessionId, slotKey);

  const existing = browsers.get(slotKey);
  const resolvedHeaded = process.env.CHORUX_ALLOW_EXTERNAL_BROWSER === "1" ? headed : false;
  if (existing && !existing.closed) {
    if (resolvedHeaded === undefined || existing.headed === resolvedHeaded) {
      existing.resumeScreencastIfWatched();
      return existing;
    }
    existing.close();
  }

  evictIdleBrowserIfFull();
  const executable = await screenshotBrowser();
  if (!executable) throw new Error("Install Chrome, Chromium or Edge to use the browser.");

  const persistentDir = profile?.dir ?? (opts.persistentDefaultDir ? join(opts.persistentDefaultDir, slotName.replace(/[^a-zA-Z0-9._-]+/g, "_")) : undefined);
  if (persistentDir && openingProfiles.has(persistentDir)) {
    const until = Date.now() + 1500;
    while (openingProfiles.has(persistentDir) && Date.now() < until) await Bun.sleep(75);
  }
  if (persistentDir && openingProfiles.has(persistentDir)) {
    throw new Error("Browser profile is busy opening in another session. Retry after it finishes.");
  }
  try {
    if (persistentDir) {
      openingProfiles.add(persistentDir);
      await closeConflictingProfileBrowsers(persistentDir, slotKey);
      await cleanupStaleSingletonLocks(persistentDir);
    }
    const browser = await launchBrowser(executable, {
      slotKey,
      sessionId,
      browserId: profile ? profile.id : slotName,
      headed: Boolean(resolvedHeaded),
      downloadDir: join(cwd, ".chorux", "tmp", "downloads"),
      captureTelemetry: true,
      profileDir: persistentDir,
      persistentProfile: Boolean(persistentDir),
      profileLabel: profile?.label ?? (slotName !== "default" ? slotName : undefined),
      profileAccess: profile?.access,
    });
    registerBrowserSlot(sessionId, slotKey, browser);
    return browser;
  } catch (err) {
    if (profile) {
      throw new Error(`Could not open browser profile for ${profile.label}. Close any open sign-in window first and retry. (${err instanceof Error ? err.message : String(err)})`);
    }
    throw err;
  } finally {
    if (persistentDir) openingProfiles.delete(persistentDir);
  }
}

export async function probeBrowser(): Promise<"missing" | "launch_failed" | "render_failed" | "ready"> {
  const executable = await screenshotBrowser();
  if (!executable) return "missing";
  let browser: BrowserSession | undefined;
  let rendered = false;
  try {
    browser = await launchBrowser(executable, {
      slotKey: `probe:${randomUUID()}`,
      sessionId: "probe",
      browserId: "probe",
    });
    const probe = browser;
    return await probe.use(AbortSignal.timeout(6500), async (signal) => {
      const marker = await probe.evaluate<string>(`(() => {
        document.body.textContent = "Chorux browser check";
        return document.body.textContent;
      })()`, signal);
      if (marker !== "Chorux browser check") return "render_failed";
      rendered = true;
      const { data } = await probe.page("Page.captureScreenshot", {
        format: "png", clip: { x: 0, y: 0, width: 240, height: 80, scale: 1 },
      }, signal);
      return typeof data === "string" && data.startsWith("iVBORw0KGgo") ? "ready" : "render_failed";
    });
  } catch {
    return rendered ? "render_failed" : "launch_failed";
  } finally {
    browser?.close();
  }
}

function httpUrl(value: string): URL {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP or HTTPS URL without credentials in the address.");
  }
  return url;
}

export function readBrowserSmoke(value: unknown) {
  const parsed = smokeSchema.safeParse(value);
  if (!parsed.success) return undefined;
  try {
    const url = httpUrl(parsed.data.url);
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.search || url.hash) return undefined;
    return { url: url.href, selector: parsed.data.selector };
  } catch { return undefined; }
}

export async function browserSmoke(
  request: z.infer<typeof smokeSchema>, outputDirectory: string, parent: AbortSignal,
): Promise<ToolResult> {
  const spec = readBrowserSmoke(request);
  if (!spec) throw new Error("Use an HTTP localhost URL without query parameters or a fragment for a browser smoke check.");
  const executable = await screenshotBrowser();
  if (!executable) throw new Error("Install Chrome, Chromium or Edge to run a browser smoke check.");
  const errors: string[] = [];
  const browser = await launchBrowser(executable, {
    slotKey: `smoke:${randomUUID()}`,
    sessionId: "smoke",
    browserId: "smoke",
    observe: (event) => {
      if (errors.length >= 20) return;
      if (event.method === "Runtime.exceptionThrown") {
        const name = event.params?.exceptionDetails?.exception?.className;
        errors.push(typeof name === "string" && /^[A-Za-z0-9]{1,40}$/.test(name) ? name : "Uncaught JavaScript exception");
      }
      if (event.method === "Runtime.consoleAPICalled" && event.params?.type === "error") errors.push("console.error");
      if (event.method === "Log.entryAdded" && event.params?.entry?.level === "error" && event.params.entry.source !== "network") errors.push("Browser error");
    },
  });
  try {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(15_000)]);
    return await browser.use(signal, async (cancel) => {
      await browser.page("Runtime.enable", {}, cancel);
      await browser.page("Log.enable", {}, cancel);
      const navigation = await browser.page("Page.navigate", { url: spec.url }, cancel);
      if (typeof navigation.errorText === "string") throw new Error("The browser could not open the local page.");
      const expectedOrigin = new URL(spec.url).origin;
      const expression = `(() => {
        if (location.protocol === "about:") return { ready: false };
        if (location.origin !== ${JSON.stringify(expectedOrigin)}) return { otherOrigin: true };
        const element = document.querySelector(${JSON.stringify(spec.selector)});
        const style = element && getComputedStyle(element);
        return {
          ready: document.readyState !== "loading",
          visible: Boolean(element?.getClientRects().length && style?.visibility === "visible" && style.opacity !== "0"),
          element: element?.tagName.toLowerCase(),
          title: document.title.slice(0, 160),
        };
      })()`;
      type DomCheck = { ready?: boolean; otherOrigin?: boolean; visible?: boolean; element?: string; title?: string };
      let dom: DomCheck = {};
      const deadline = performance.now() + 2000;
      while (performance.now() < deadline) {
        cancel.throwIfAborted();
        try { dom = await browser.evaluate<DomCheck>(expression, cancel); }
        catch (error) {
          if (!/context|navigat/i.test(String(error))) throw error;
        }
        if (dom.otherOrigin) throw new Error("The local page redirected to another origin.");
        if (dom.ready && dom.visible) break;
        await Bun.sleep(80);
      }
      if (!dom.ready) throw new Error("The local page did not finish loading.");
      const { data } = await browser.page("Page.captureScreenshot", { format: "png" }, cancel);
      if (typeof data !== "string" || !data.startsWith("iVBORw0KGgo") || data.length > 10 * 1024 * 1024) {
        throw new Error("The browser did not produce a usable PNG.");
      }
      const final = await browser.evaluate<DomCheck>(expression, cancel);
      if (!final.ready || final.otherOrigin) throw new Error("The local page changed while capturing its output.");
      const directory = join(outputDirectory, "screenshots");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const path = join(directory, `browser-smoke-${randomUUID()}.png`);
      cancel.throwIfAborted();
      await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600, flag: "wx" });
      const passed = Boolean(final.visible && !errors.length);
      const content = JSON.stringify({
        status: passed ? "passed" : "failed", url: spec.url,
        expectedSelector: spec.selector, visible: Boolean(final.visible), pageTitle: final.title,
        element: final.element, consoleErrors: errors,
      }, null, 2);
      return {
        content, isError: !passed, metadata: { browserSmoke: { version: 1, ...spec, passed } },
        attachments: [{ kind: "image", path, mediaType: "image/png", label: "Browser smoke screenshot" }],
      };
    });
  } finally { browser.close(); }
}

const pageGuard = 'if (!/^https?:$/.test(location.protocol)) throw new Error("Open an HTTP or HTTPS page first.");';
const inspectLegacyControlsJs = `(() => {
  ${pageGuard}
  const controls = Array.from(document.querySelectorAll("a[href],button,input,textarea,select,[role=button],[role=textbox],[contenteditable]"))
    .filter(el => el.getClientRects().length).slice(0, 60)
    .map(el => ({
      tag: el.tagName.toLowerCase(), id: el.id || undefined,
      name: el.getAttribute("name") || undefined,
      text: (el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || "").trim().slice(0, 140),
      href: el.tagName === "A" && /^https?:/.test(el.href) ? el.href : undefined,
    }));
  return { url: location.href, title: document.title, text: (document.body?.innerText || "").trim().slice(0, 8000), controls };
})()`;

const SPECIAL_KEYS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

function resolveCdpKey(rawKey: string): { key: string; code: string; keyCode: number; text?: string } {
  const mapped = SPECIAL_KEYS[rawKey.toLowerCase()];
  if (mapped) return mapped;
  if (rawKey === " ") return SPECIAL_KEYS.space;
  if (rawKey.length === 1) {
    const upper = rawKey.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(rawKey) ? `Digit${rawKey}` : rawKey;
    return { key: rawKey, code, keyCode: upper.charCodeAt(0), text: rawKey };
  }
  return { key: rawKey, code: rawKey, keyCode: 0 };
}

function parseKeyChord(chord: string): { key: string; modifiers: number } {
  const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return { key: chord.trim(), modifiers: 0 };
  const mainKey = parts[parts.length - 1];
  let modifiers = 0;
  for (const mod of parts.slice(0, -1)) {
    const m = mod.toLowerCase();
    if (m === "alt" || m === "option") modifiers |= 1;
    else if (m === "ctrl" || m === "control") modifiers |= 2;
    else if (m === "meta" || m === "cmd" || m === "command") modifiers |= 4;
    else if (m === "shift") modifiers |= 8;
  }
  return { key: mainKey, modifiers };
}

export function getSessionBrowser(sessionId: string): BrowserSession | undefined {
  const activeKey = activeBrowserKeys.get(sessionId);
  if (activeKey) {
    const current = browsers.get(activeKey);
    if (current && !current.closed) return current;
  }
  return sessionSlotsFor(sessionId)[0];
}

export function getSessionBrowserState(sessionId: string): BrowserLiveState | undefined {
  return buildMergedSessionState(sessionId);
}

export function getSessionBrowserThumb(sessionId: string): { data: Buffer; at: number } | undefined {
  const primary = getSessionBrowser(sessionId);
  const direct = primary?.getThumb();
  if (direct) return direct;
  for (const slot of sessionSlotsFor(sessionId)) {
    const t = slot.getThumb();
    if (t) return t;
  }
  return undefined;
}

export function listActiveBrowserSessions(): Record<string, BrowserLiveState> {
  const out: Record<string, BrowserLiveState> = {};
  for (const sessionId of sessionSlots.keys()) {
    const state = buildMergedSessionState(sessionId);
    if (state?.open) out[sessionId] = state;
  }
  return out;
}

export async function switchSessionBrowserSlotOrTab(
  sessionId: string,
  command: BrowserInputCommand,
  outputDir?: string,
): Promise<{ ok: true; state: BrowserLiveState; screenshotPath?: string }> {
  if (command.type === "tab_switch" && command.browserId) {
    const targetSlot = sessionSlotsFor(sessionId).find((b) => b.browserId === command.browserId);
    if (targetSlot) {
      const prev = getSessionBrowser(sessionId);
      if (prev && prev !== targetSlot) prev.pauseScreencast();
      activeBrowserKeys.set(sessionId, targetSlot.slotKey);
      targetSlot.resumeScreencastIfWatched();
      await targetSlot.switchTab(command.tabId);
      const merged = buildMergedSessionState(sessionId) ?? { open: false };
      broadcastSessionState(sessionId, merged);
      return { ok: true, state: merged };
    }
  }
  if (command.type === "tab_close" && command.browserId) {
    const targetSlot = sessionSlotsFor(sessionId).find((b) => b.browserId === command.browserId);
    if (targetSlot) {
      return targetSlot.dispatchInput(command, outputDir);
    }
  }
  const browser = getSessionBrowser(sessionId);
  if (!browser) throw new Error("Browser session is not active");
  const result = await browser.dispatchInput(command, outputDir);
  if (command.type === "tab_switch" || command.type === "tab_new" || command.type === "tab_close" || command.type === "clear_attention") {
    broadcastSessionState(sessionId, result.state);
  }
  return result;
}

export async function openSessionBrowser(
  sessionId: string,
  cwd: string,
  rawUrl: string,
  opts?: {
    browserProfiles?: BrowserVaultProfile[];
    defaultProfileDir?: string;
    emit?: (event: ChoruxEvent) => void;
    tab?: string;
    label?: string;
    connector?: string;
    attentionReason?: string;
  },
): Promise<BrowserLiveState> {
  if (opts?.emit) activeBrowserEmitHooks.set(sessionId, opts.emit);
  const target = httpUrl(rawUrl);
  const profiles = opts?.browserProfiles ?? [];
  const host = target.hostname.toLowerCase();
  const profile = (opts?.connector ? profiles.find((p) => p.id === opts.connector) : undefined)
    ?? profiles.find((p) => p.domains.some((d) => {
      const clean = d.toLowerCase();
      return host === clean || host.endsWith(`.${clean}`);
    }));
  const browser = await browserFor(sessionId, cwd, undefined, profile, {
    persistentDefaultDir: opts?.defaultProfileDir,
  });
  if (opts?.tab === "new") {
    await browser.createTab(target.href, opts.label);
    await browser.refreshThumbnail(AbortSignal.timeout(3_000), true).catch(() => undefined);
  } else {
    await browser.dispatchInput({ type: "navigate", url: target.href });
    if (opts?.label && browser.activeTab && !browser.activeTab.label) {
      browser.activeTab.label = opts.label;
    }
  }
  if (opts?.attentionReason) {
    browser.setAttention(opts.attentionReason);
  }
  const state = buildMergedSessionState(sessionId) ?? browser.getState();
  opts?.emit?.({ type: "browser.state", sessionId, ...state });
  return state;
}

const DOMAIN_MATCH_ALIASES: Array<readonly string[]> = [
  ["threads.com", "threads.net"],
  ["x.com", "twitter.com"],
];

function expandDomainMatches(domains: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of domains) {
    const clean = raw.trim().toLowerCase().replace(/^\.+/, "");
    if (!clean) continue;
    out.add(clean);
    for (const group of DOMAIN_MATCH_ALIASES) {
      if (group.some((d) => clean === d || clean.endsWith(`.${d}`))) {
        for (const alias of group) out.add(alias);
      }
    }
  }
  return [...out];
}

function cookieMatchesDomains(cookieDomain: string, targets: readonly string[]): boolean {
  const clean = cookieDomain.trim().toLowerCase().replace(/^\.+/, "");
  if (!clean) return false;
  return targets.some((t) => clean === t || clean.endsWith(`.${t}`) || t.endsWith(`.${clean}`));
}

export async function exportCookiesFromBrowserProfile(
  sessionId: string,
  cwd: string,
  opts: { defaultProfileDir: string; domains?: string[] },
): Promise<ImportedBrowserCookie[]> {
  const defaultDir = join(opts.defaultProfileDir, "default");
  const filterDomains = opts.domains?.length ? expandDomainMatches(opts.domains) : undefined;
  const filterCookies = (list: ImportedBrowserCookie[]) =>
    filterDomains?.length ? list.filter((c) => cookieMatchesDomains(c.domain, filterDomains)) : list;

  const existing = [...browsers.values()].find((b) => !b.closed && b.profileDir === defaultDir);
  if (existing) {
    try {
      const cookies = await existing.getAllCookies(AbortSignal.timeout(8_000));
      return filterCookies(cookies);
    } catch { /* fall through to temporary read */ }
  }

  if (!existsSync(defaultDir)) return [];
  const executable = await screenshotBrowser();
  if (!executable) return [];

  await cleanupStaleSingletonLocks(defaultDir);
  let temp: BrowserSession | undefined;
  try {
    temp = await launchBrowser(executable, {
      slotKey: `export:${sessionId}:${randomUUID()}`,
      sessionId: `export:${sessionId}`,
      browserId: "export",
      headed: false,
      downloadDir: join(cwd, ".chorux", "tmp", "downloads"),
      captureTelemetry: false,
      profileDir: defaultDir,
      persistentProfile: true,
    });
    const cookies = await temp.getAllCookies(AbortSignal.timeout(8_000));
    return filterCookies(cookies);
  } catch {
    return [];
  } finally {
    temp?.close();
    if (temp) await temp.waitForExit(400);
  }
}

export function hasThreadsSession(cookies: readonly ImportedBrowserCookie[], now = Date.now()): boolean {
  return cookies.some(c => c.name === "sessionid" && Boolean(c.value)
    && /(^|\.)threads\.com$/i.test(c.domain)
    && (c.session || c.expirationDate === undefined || c.expirationDate > now / 1000));
}

export async function importSessionToBrowser(
  sessionId: string,
  cwd: string,
  payload: {
    url: string;
    label?: string;
    cookies: ImportedBrowserCookie[];
    localStorage?: Record<string, string>;
  },
  opts?: {
    browserProfiles?: BrowserVaultProfile[];
    defaultProfileDir?: string;
    emit?: (event: ChoruxEvent) => void;
  },
): Promise<{ state: BrowserLiveState; importedCookies: number; url: string }> {
  if (opts?.emit) activeBrowserEmitHooks.set(sessionId, opts.emit);
  const target = httpUrl(payload.url);
  const profiles = opts?.browserProfiles ?? [];
  const host = target.hostname.toLowerCase();
  const profile = profiles.find((p) => p.domains.some((d) => {
    const clean = d.toLowerCase();
    return host === clean || host.endsWith(`.${clean}`);
  }));
  const threads = /(^|\.)threads\.com$/i.test(host);
  if (threads && !hasThreadsSession(payload.cookies)) {
    throw new Error("Threads sign-in missing or expired. Reconnect the intended account from a signed-in Threads tab.");
  }
  const normalized = payload.cookies
    .map((c) => normalizeImportedCookie(c))
    .filter((c): c is CdpCookieLike & { url?: string } => Boolean(c));

  const runAttempt = async (): Promise<{ state: BrowserLiveState; importedCookies: number; url: string }> => {
    const browser = await browserFor(sessionId, cwd, undefined, profile, {
      persistentDefaultDir: opts?.defaultProfileDir,
    });

    const importedCookies = await browser.setCookies(normalized, AbortSignal.timeout(10_000));

    const currentTab = browser.activeTab;
    const currentHost = (() => {
      try { return currentTab?.url ? new URL(currentTab.url).hostname.toLowerCase() : undefined; }
      catch { return undefined; }
    })();
    const reuseActive = !currentTab || !currentTab.url || currentHost === host;

    if (reuseActive) {
      await browser.dispatchInput({ type: "navigate", url: target.href });
      if (payload.label && browser.activeTab && !browser.activeTab.label) {
        browser.activeTab.label = payload.label;
      }
    } else {
      const existingLabel = payload.label && browser.findTab(payload.label) ? undefined : payload.label;
      await browser.createTab(target.href, existingLabel);
    }

    const lsEntries = Object.entries(payload.localStorage ?? {});
    if (lsEntries.length > 0 && browser.activeTab) {
      try {
        const serialized = JSON.stringify(lsEntries);
        const expectedOrigin = JSON.stringify(target.origin);
        const applied = await browser.evaluateOnTab<boolean>(
          browser.activeTab,
          `(() => {
            if (location.origin !== ${expectedOrigin}) return false;
            for (const [k, v] of ${serialized}) {
              try { localStorage.setItem(k, v); } catch {}
            }
            return true;
          })()`,
          AbortSignal.timeout(4_000),
        ).catch(() => false);
        if (applied) {
          await browser.dispatchInput({ type: "reload" });
        }
      } catch { /* best-effort localStorage injection */ }
    }

    await browser.refreshThumbnail(AbortSignal.timeout(3_000), true).catch(() => undefined);
    if (threads && !hasThreadsSession(await browser.getAllCookies())) {
      throw new Error("Threads did not retain the sign-in. Reconnect the intended account in Live Browser.");
    }
    const state = buildMergedSessionState(sessionId) ?? browser.getState();
    opts?.emit?.({ type: "browser.state", sessionId, ...state });
    return { state, importedCookies, url: target.href };
  };

  try {
    return await runAttempt();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/browser closed/i.test(msg)) {
      closeBrowsers(sessionId);
      await Bun.sleep(150);
      return await runAttempt();
    }
    throw err;
  }
}

const completedRecordingsBySession = new Map<string, TeachRecording>();

export function startBrowserRecording(sessionId: string, title?: string): TeachRecording {
  const browser = getSessionBrowser(sessionId);
  if (!browser || browser.closed) {
    throw new Error("Open the browser first before starting Teach-a-Task recording.");
  }
  const rec = browser.startRecording(title);
  completedRecordingsBySession.set(sessionId, rec);
  return rec;
}

export function stopBrowserRecording(sessionId: string): TeachRecording | null {
  const browser = getSessionBrowser(sessionId);
  const finished = browser && !browser.closed ? browser.stopRecording() : null;
  if (finished) {
    completedRecordingsBySession.set(sessionId, finished);
    return finished;
  }
  const prev = completedRecordingsBySession.get(sessionId);
  if (prev && !prev.stoppedAt) prev.stoppedAt = Date.now();
  return prev ?? null;
}

export function getBrowserRecording(sessionId: string): { active: boolean; recording: TeachRecording | null } {
  const browser = getSessionBrowser(sessionId);
  const live = browser && !browser.closed ? browser.recording : null;
  if (live) return { active: true, recording: live };
  return { active: false, recording: completedRecordingsBySession.get(sessionId) ?? null };
}

/** Close any active embedded browser slots bound to a specific Browser Vault connector profile. */
export function closeBrowserProfile(profileId: string): void {
  for (const browser of [...browsers.values()]) {
    if (browser.browserId === profileId) {
      browser.close();
    }
  }
}

async function closeToolBrowsers(sessionId: string, slot?: string) {
  const closing = sessionSlotsFor(sessionId).filter(b => !slot || b.browserId === slot);
  closeBrowsers(sessionId, slot);
  await Promise.all(closing.map(b => closingProfiles.get(b.profileDir)));
}

export function closeBrowsers(sessionId?: string, browserSlot?: string) {
  if (sessionId) {
    for (const [key, browser] of [...browsers.entries()]) {
      const ownerMatches = browser.sessionId === sessionId || key === sessionId || key.startsWith(`${sessionId}:`);
      const slotMatches = !browserSlot || browser.browserId === browserSlot;
      if (ownerMatches && slotMatches) {
        browser.close();
      }
    }
    if (!browserSlot) {
      activeBrowserKeys.delete(sessionId);
      activeBrowserEmitHooks.delete(sessionId);
    }
    return;
  }
  for (const browser of [...browsers.values()]) browser.close();
  browsers.clear();
  sessionSlots.clear();
  activeBrowserKeys.clear();
  activeBrowserEmitHooks.clear();
}

const INTERACTIVE_ACTIONS = new Set([
  "click", "fill", "type", "fill_credential", "press_key", "select", "check", "uncheck", "hover", "upload", "eval",
]);
const READONLY_PROFILE_BLOCKED = new Set([
  "fill", "type", "fill_credential", "press_key", "select", "check", "uncheck", "upload", "eval",
]);

function describeTarget(input: { ref?: string; selector?: string }): string {
  const t = (input.ref ?? input.selector ?? "").trim();
  if (!t) throw new Error("Provide a snapshot ref (e.g. '@e3') or a CSS selector.");
  return t;
}

async function resolveAndCheck(
  browser: BrowserSession,
  tab: BrowserTabRecord,
  target: string,
  signal: AbortSignal,
  opts: { checkOcclusion?: boolean } = {},
) {
  const resolved = await resolveElementTarget(browser.send, tab.cdpSessionId, tab.refMap, target, signal);
  const geom = await inspectElementGeometry(browser.send, tab.cdpSessionId, resolved.objectId, signal, opts);
  if (!geom?.visible) {
    await releaseObject(browser.send, tab.cdpSessionId, resolved.objectId, signal);
    throw new Error(`Element ${resolved.label} is hidden or outside layout flow.`);
  }
  if (geom.disabled) {
    await releaseObject(browser.send, tab.cdpSessionId, resolved.objectId, signal);
    throw new Error(`Element ${resolved.label} is disabled.`);
  }
  return { resolved, geom };
}

async function clickAtPoint(
  browser: BrowserSession,
  tab: BrowserTabRecord,
  cx: number,
  cy: number,
  signal: AbortSignal,
  opts: { button?: "left" | "right" | "middle"; clickCount?: number; modifiers?: number } = {},
) {
  const btn = opts.button ?? "left";
  const mods = opts.modifiers ?? 0;
  const count = opts.clickCount ?? 1;
  await browser.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy, button: "none", modifiers: mods }, signal, tab.cdpSessionId);
  for (let i = 1; i <= count; i++) {
    await browser.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: btn, clickCount: i, modifiers: mods }, signal, tab.cdpSessionId);
    await browser.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: btn, clickCount: i, modifiers: mods }, signal, tab.cdpSessionId);
  }
}

async function clearAndTypeText(
  browser: BrowserSession,
  tab: BrowserTabRecord,
  objectId: string,
  geom: { cx: number; cy: number; isContentEditable: boolean; tagName: string },
  text: string,
  clear: boolean,
  signal: AbortSignal,
) {
  await clickAtPoint(browser, tab, geom.cx, geom.cy, signal);
  await browser.send("DOM.focus", { objectId }, signal, tab.cdpSessionId).catch(() => undefined);

  if (clear) {
    if (geom.isContentEditable) {
      await browser.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function() {
          this.focus();
          const sel = window.getSelection();
          if (sel) {
            const range = document.createRange();
            range.selectNodeContents(this);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }`,
        returnByValue: true,
      }, signal, tab.cdpSessionId).catch(() => undefined);
    } else {
      await browser.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function() {
          this.focus();
          if (typeof this.select === 'function') this.select();
          else if (typeof this.setSelectionRange === 'function') this.setSelectionRange(0, (this.value || '').length);
        }`,
        returnByValue: true,
      }, signal, tab.cdpSessionId).catch(() => undefined);
    }
    const modMask = process.platform === "darwin" ? 4 : 2;
    await browser.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: modMask, commands: ["selectAll"] }, signal, tab.cdpSessionId).catch(() => undefined);
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: modMask }, signal, tab.cdpSessionId).catch(() => undefined);
    await browser.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }, signal, tab.cdpSessionId).catch(() => undefined);
    await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 }, signal, tab.cdpSessionId).catch(() => undefined);
  }

  if (!geom.isContentEditable) {
    if (text.length > 0) {
      await browser.send("Input.insertText", { text }, signal, tab.cdpSessionId);
    }
    return;
  }

  // Rich contenteditable editors (Lexical/Draft/ProseMirror) need Shift+Enter between lines so line breaks stick without submitting.
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length > 0) {
      await browser.send("Input.insertText", { text: lines[i] }, signal, tab.cdpSessionId);
    }
    if (i < lines.length - 1) {
      await browser.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8, text: "\r", unmodifiedText: "\r" }, signal, tab.cdpSessionId);
      await browser.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, modifiers: 8 }, signal, tab.cdpSessionId);
    }
  }
}

export interface BrowserSpaceHandle {
  spaceId: string;
  sendCdp: CdpSend;
  getTabInfo(): {
    tabId: string;
    targetId: string;
    cdpSessionId: string;
    url?: string;
    title?: string;
    loaderId?: string;
    generation: number;
    revision: number;
    lastDialog?: { type: string; message: string; at: number };
  };
  getRefMap(): TabRefMap;
  clearDialog(): void;
  openUrl(url: string, signal: AbortSignal): Promise<{ url: string; title: string; loaderId?: string; generation: number }>;
  evaluate<T>(expression: string, signal: AbortSignal): Promise<T>;
  clickPoint(cx: number, cy: number, signal: AbortSignal): Promise<void>;
  clearAndType(
    objectId: string,
    geom: { cx: number; cy: number; isContentEditable: boolean; tagName: string },
    text: string,
    clear: boolean,
    signal: AbortSignal,
  ): Promise<void>;
  use<T>(signal: AbortSignal, fn: (sig: AbortSignal) => Promise<T>): Promise<T>;
}

/** Acquires a headless Space handle reusing BrowserSession and TabRefMap without enabling screencast or modifying snapshot baselines. */
export async function acquireBrowserSpaceHandle(opts: {
  sessionId: string;
  cwd: string;
  space?: string;
  persistentDefaultDir?: string;
  signal: AbortSignal;
}): Promise<BrowserSpaceHandle> {
  const slot = opts.space?.trim() || "default";
  const session = await browserFor(opts.sessionId, opts.cwd, false, undefined, {
    slot,
    persistentDefaultDir: opts.persistentDefaultDir,
  });
  return {
    spaceId: session.browserId,
    sendCdp: session.send.bind(session),
    getTabInfo() {
      const tab = session.activeTab;
      if (!tab) throw new Error("No active tab in browser Space.");
      return {
        tabId: tab.tabId,
        targetId: tab.targetId,
        cdpSessionId: tab.cdpSessionId,
        url: tab.url,
        title: tab.title,
        loaderId: tab.refMap.currentLoaderId,
        generation: tab.refMap.generation,
        revision: 0,
        lastDialog: tab.lastDialog,
      };
    },
    getRefMap() {
      const tab = session.activeTab;
      if (!tab) throw new Error("No active tab in browser Space.");
      return tab.refMap;
    },
    clearDialog() {
      if (session.activeTab) session.activeTab.lastDialog = undefined;
    },
    async openUrl(rawUrl: string, signal: AbortSignal) {
      const target = httpUrl(rawUrl);
      const tab = await session.ensureTab(signal);
      tab.lastDialog = undefined;
      session.setTabLocation(tab, target.href);
      const { errorText } = await session.send("Page.navigate", { url: target.href }, signal, tab.cdpSessionId);
      if (typeof errorText === "string") throw new Error(errorText);
      for (let attempt = 0; attempt < 40; attempt++) {
        signal.throwIfAborted();
        try {
          const ready = await session.evaluateOnTab<boolean>(
            tab,
            'location.protocol !== "about:" && document.readyState !== "loading"',
            signal,
          );
          if (ready) break;
        } catch {
          /* wait for navigation commit */
        }
        await Bun.sleep(25);
      }
      const meta = await session.evaluateOnTab<{ url?: string; title?: string }>(
        tab,
        '({ url: location.href, title: document.title })',
        signal,
      ).catch(() => ({ url: target.href, title: "" }));
      session.setTabLocation(tab, meta.url ?? target.href, meta.title);
      return {
        url: tab.url ?? target.href,
        title: tab.title ?? "",
        loaderId: tab.refMap.currentLoaderId,
        generation: tab.refMap.generation,
      };
    },
    async evaluate<T>(expression: string, signal: AbortSignal) {
      const tab = await session.ensureTab(signal);
      return session.evaluateOnTab<T>(tab, expression, signal);
    },
    async clickPoint(cx: number, cy: number, signal: AbortSignal) {
      const tab = await session.ensureTab(signal);
      await clickAtPoint(session, tab, cx, cy, signal);
    },
    async clearAndType(objectId, geom, text, clear, signal) {
      const tab = await session.ensureTab(signal);
      await clearAndTypeText(session, tab, objectId, geom, text, clear, signal);
    },
    use<T>(signal: AbortSignal, fn: (sig: AbortSignal) => Promise<T>) {
      return session.use(signal, fn);
    },
  };
}

export function capSnapshotText(text: string, full?: boolean, refCount?: number): string {
  if (full || text.length <= MAX_DEFAULT_SNAPSHOT_CHARS) return text;
  const suffix = `\n… [snapshot capped at ${MAX_DEFAULT_SNAPSHOT_CHARS} chars (${refCount ?? "?"} total refs); pass full:true or selector to inspect more]`;
  return text.slice(0, MAX_DEFAULT_SNAPSHOT_CHARS) + suffix;
}

export interface EgoLiteStatus {
  builtin: true;
  egoLiteInstalled: boolean;
  egoLiteRunning: boolean;
  cdpUrl?: string;
}

/** Detect optional external Ego-Lite installation and live CDP endpoint without failing when absent. */
export async function detectEgoLiteCdp(): Promise<EgoLiteStatus> {
  const installed = existsSync("/Applications/Ego-Lite.app")
    || existsSync(join(homedir(), "Applications", "Ego-Lite.app"));
  const configured = process.env.CHORUX_EGO_LITE_CDP_URL?.trim();
  const candidates = configured ? [configured] : ["http://127.0.0.1:9222"];
  for (const base of candidates) {
    try {
      const res = await fetch(`${base.replace(/\/+$/, "")}/json/version`, {
        signal: AbortSignal.timeout(450),
      });
      if (res.ok) {
        const info = await res.json().catch(() => ({})) as { webSocketDebuggerUrl?: string; Browser?: string };
        return {
          builtin: true,
          egoLiteInstalled: installed || Boolean(info.Browser && /ego/i.test(info.Browser)),
          egoLiteRunning: true,
          cdpUrl: info.webSocketDebuggerUrl ?? base,
        };
      }
    } catch {
      /* not listening */
    }
  }
  return { builtin: true, egoLiteInstalled: installed, egoLiteRunning: false };
}

type BrowserInput = z.infer<typeof inputSchema>;

function requestedBrowserSlot(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const obj = input as { space?: unknown; browser?: unknown };
  if (typeof obj.space === "string" && obj.space.trim()) return obj.space.trim();
  if (typeof obj.browser === "string" && obj.browser.trim()) return obj.browser.trim();
  return undefined;
}

function listSpacesForSession(sessionId: string) {
  const activeKey = activeBrowserKeys.get(sessionId);
  return sessionSlotsFor(sessionId).map((s) => ({
    space: s.browserId,
    active: s.slotKey === activeKey,
    tabCount: s.listTabs().length,
    maxTabs: MAX_TABS_PER_SPACE,
    activeUrl: s.activeTab?.url,
    profileLabel: s.profileLabel,
    backend: "builtin" as const,
  }));
}

function stepSummaryLine(index: number, action: string, res: ToolResult): string {
  const prefix = `Step ${index + 1} (${action})`;
  try {
    const parsed = JSON.parse(res.content) as Record<string, unknown>;
    if (action === "extract" || action === "read" || action === "eval" || action === "find") {
      return `${prefix}: ${res.content.slice(0, 600)}`;
    }
    const url = typeof parsed.url === "string" ? ` @ ${parsed.url}` : "";
    const refs = typeof parsed.refCount === "number" ? ` (${parsed.refCount} refs)` : "";
    return `${prefix}: ok${url}${refs}`;
  } catch {
    return `${prefix}: ${res.content.slice(0, 240)}`;
  }
}

export interface BrowserStepTimings {
  sleepMs: number;
  snapshotMs: number;
  transportMs: number;
  appWaitMs: number;
}

async function executeSingleBrowserAction(
  input: BrowserInput,
  ctx: ToolContext,
  opts: { suppressSnapshot?: boolean; timings?: BrowserStepTimings } = {},
): Promise<ToolResult> {
  if (input.action === "smoke") return browserSmoke(input, ctx.attachmentsDir ?? ctx.tmpDir, ctx.signal);
  activeBrowserEmitHooks.set(ctx.sessionId, ctx.emit);

  const requestedSlot = requestedBrowserSlot(input);
  if (input.action === "close" || input.action === "space_close") {
    await closeToolBrowsers(ctx.sessionId, requestedSlot);
    const nextState = buildMergedSessionState(ctx.sessionId) ?? { open: false };
    ctx.emit({ type: "browser.state", sessionId: ctx.sessionId, ...nextState });
    return { content: requestedSlot ? `Closed space '${requestedSlot}'.` : "Browser closed." };
  }

  const mutatesFind = input.action === "find" && Boolean(input.act && input.act !== "hover" && input.act !== "get_text");
  if (ctx.planMode.active && (INTERACTIVE_ACTIONS.has(input.action) || mutatesFind)) {
    throw new Error("Browser interaction is unavailable in read-only plan mode.");
  }

  const urlStr = input.action === "open" || input.action === "tab_new" || input.action === "request_user" ? input.url : undefined;
  const url = urlStr ? httpUrl(urlStr) : undefined;
  const explicitConn = input.action === "open" || input.action === "tab_new" ? input.connector : undefined;
  const matchedProfile = url ? matchBrowserProfile(ctx, url, explicitConn) : undefined;

  let browser: BrowserSession | undefined;
  if (input.action === "open" || input.action === "tab_new" || (input.action === "request_user" && url)) {
    const headed = input.action === "open" ? input.headed : undefined;
    browser = await browserFor(ctx.sessionId, ctx.cwd, headed, matchedProfile, {
      slot: requestedSlot,
      persistentDefaultDir: ctx.defaultBrowserProfileDir,
    });
  } else if (requestedSlot) {
    const prev = getSessionBrowser(ctx.sessionId);
    browser = sessionSlotsFor(ctx.sessionId).find((b) => b.browserId === requestedSlot);
    if (browser && prev !== browser) {
      prev?.pauseScreencast();
      activeBrowserKeys.set(ctx.sessionId, browser.slotKey);
      browser.resumeScreencastIfWatched();
    }
  } else if ((input.action === "tab_switch" || input.action === "tab_close") && input.tab) {
    const current = getSessionBrowser(ctx.sessionId);
    if (current?.findTab(input.tab)) {
      browser = current;
    } else {
      const owner = sessionSlotsFor(ctx.sessionId).find((b) => b.findTab(input.tab!));
      if (owner) {
        current?.pauseScreencast();
        activeBrowserKeys.set(ctx.sessionId, owner.slotKey);
        owner.resumeScreencastIfWatched();
        browser = owner;
      } else {
        browser = current;
      }
    }
  } else {
    browser = getSessionBrowser(ctx.sessionId);
  }

  if (!browser || browser.closed) throw new Error("Open a page with Browser first.");
  if (browser.profileAccess === "read" && (READONLY_PROFILE_BLOCKED.has(input.action) || mutatesFind)) {
    throw new Error(
      `Connector "${browser.profileLabel ?? "browser profile"}" is in Read-only mode. Switch it to "Read & Act" in Accounts to type, upload, select, or run scripts.`,
    );
  }

  const session = browser;
  return session.use(ctx.signal, async (signal) => {
      const emitMergedState = async (captureThumb = false) => {
        if (captureThumb) await session.refreshThumbnail(signal, false).catch(() => undefined);
        const state = buildMergedSessionState(ctx.sessionId) ?? session.getState();
        ctx.emit({ type: "browser.state", sessionId: ctx.sessionId, ...state });
        return state;
      };

      const ensureActiveTab = async (): Promise<BrowserTabRecord> => {
        const t = await session.ensureTab(signal);
        const meta = await session.evaluateOnTab<{ url?: string; title?: string }>(
          t,
          '({ url: location.protocol.startsWith("http") ? location.href : undefined, title: document.title })',
          signal,
        ).catch(() => undefined);
        if (meta) session.setTabLocation(t, meta.url, meta.title);
        return t;
      };

      const actLabel = "tab" in input && typeof input.tab === "string"
        ? input.tab
        : "ref" in input && typeof input.ref === "string"
          ? input.ref
          : "selector" in input && typeof input.selector === "string"
            ? input.selector
            : url?.hostname;

      session.recordAction({
        action: input.action,
        target: actLabel,
        url: session.activeTab?.url ?? url?.href,
        tabId: session.activeTab?.tabId,
        at: Date.now(),
        status: "running",
      });
      await emitMergedState(false);

      let actionRect: { x?: number; y?: number; width?: number; height?: number; target?: string; detail?: string } = {};

      try {
        if (input.action === "open" && url) {
          session.setAttention(undefined);
          if (input.tab === "new") {
            const tab = await session.createTab(url.href, input.label, signal);
            actionRect = { target: url.hostname, detail: `Opened tab ${tab.label ?? tab.tabId}` };
          } else {
            let tab = session.activeTab;
            if (input.tab) {
              const found = session.findTab(input.tab);
              tab = found ? await session.switchTab(input.tab, signal) : await session.createTab(url.href, input.label ?? input.tab, signal);
            } else if (!tab) {
              tab = await session.createTab(undefined, input.label, signal);
            }
            if (input.label && tab && !tab.label) tab.label = input.label;
            session.setTabLocation(tab, url.href);
            const { errorText } = await session.send("Page.navigate", { url: url.href }, signal, tab.cdpSessionId);
            if (typeof errorText === "string") throw new Error(errorText);
            for (let attempt = 0; attempt < 25; attempt++) {
              signal.throwIfAborted();
              try {
                if (await session.evaluateOnTab<boolean>(tab, 'location.protocol !== "about:" && document.readyState !== "loading"', signal)) break;
              } catch { /* wait */ }
              await Bun.sleep(90);
            }
            await ensureActiveTab();
            actionRect = { target: url.hostname };
          }
          const tab = await ensureActiveTab();
          const snap = await takeSnapshot(session.send, tab.cdpSessionId, tab.refMap, { compact: true, interactive: false }, signal);
          const legacy = (!snap.snapshot || snap.refCount === 0)
            ? await session.evaluateOnTab<Record<string, unknown>>(tab, inspectLegacyControlsJs, signal).catch(() => ({}))
            : {};
          session.recordAction({
            action: "open",
            target: url.hostname,
            url: tab.url,
            tabId: tab.tabId,
            at: Date.now(),
            status: "done",
          });
          await emitMergedState(true);
          return {
            content: JSON.stringify({
              ...legacy,
              url: tab.url,
              title: tab.title,
              activeTab: tab.tabId,
              tabs: buildMergedSessionState(ctx.sessionId)?.tabs ?? session.listTabs(),
              snapshot: capSnapshotText(snap.snapshot, false, snap.refCount),
              refCount: snap.refCount,
            }),
          };
        }

        if (input.action === "tab_new") {
          const tab = await session.createTab(url?.href, input.label, signal);
          const snap = url
            ? await takeSnapshot(session.send, tab.cdpSessionId, tab.refMap, { compact: true, interactive: false }, signal)
            : undefined;
          session.recordAction({
            action: "tab_new",
            target: tab.label ?? tab.tabId,
            detail: url?.hostname,
            url: tab.url,
            tabId: tab.tabId,
            at: Date.now(),
            status: "done",
          });
          await emitMergedState(true);
          return {
            content: JSON.stringify({
              created: { tabId: tab.tabId, label: tab.label, url: tab.url, title: tab.title },
              tabs: buildMergedSessionState(ctx.sessionId)?.tabs ?? session.listTabs(),
              ...(snap ? { snapshot: snap.snapshot, refCount: snap.refCount } : {}),
            }),
          };
        }

        if (input.action === "tab_list") {
          const merged = await emitMergedState(false);
          session.recordAction({ action: "tab_list", target: `${merged.tabs?.length ?? 0} tabs`, at: Date.now(), status: "done" });
          return { content: JSON.stringify({ activeTab: merged.activeTabId, tabs: merged.tabs ?? [] }, null, 2) };
        }

        if (input.action === "tab_switch") {
          const tab = await session.switchTab(input.tab, signal);
          await ensureActiveTab();
          const snap = await takeSnapshot(session.send, tab.cdpSessionId, tab.refMap, { compact: true, interactive: false }, signal).catch(() => undefined);
          session.recordAction({ action: "tab_switch", target: tab.label ?? tab.tabId, url: tab.url, tabId: tab.tabId, at: Date.now(), status: "done" });
          await emitMergedState(true);
          return {
            content: JSON.stringify({
              activeTab: tab.tabId,
              label: tab.label,
              url: tab.url,
              title: tab.title,
              tabs: buildMergedSessionState(ctx.sessionId)?.tabs ?? session.listTabs(),
              ...(snap ? { snapshot: snap.snapshot, refCount: snap.refCount } : {}),
            }),
          };
        }

        if (input.action === "tab_close") {
          const res = await session.closeTab(input.tab, signal);
          if (res.remainingTabs === 0) {
            session.close();
            const nextState = buildMergedSessionState(ctx.sessionId) ?? { open: false };
            ctx.emit({ type: "browser.state", sessionId: ctx.sessionId, ...nextState });
            return { content: "Closed the final tab and shut down the browser to save resources." };
          }
          const state = await emitMergedState(true);
          session.recordAction({ action: "tab_close", target: input.tab ?? "active", tabId: state.activeTabId, at: Date.now(), status: "done" });
          return { content: JSON.stringify({ remainingTabs: res.remainingTabs, activeTab: state.activeTabId, tabs: state.tabs ?? [] }, null, 2) };
        }

        if (input.action === "request_user") {
          let tab = await ensureActiveTab();
          if (url && tab.url !== url.href) {
            const { errorText } = await session.send("Page.navigate", { url: url.href }, signal, tab.cdpSessionId);
            if (typeof errorText === "string") throw new Error(errorText);
            tab = await ensureActiveTab();
          }
          session.setAttention(input.reason);
          session.recordAction({ action: "request_user", target: input.reason, url: tab.url, tabId: tab.tabId, at: Date.now(), status: "done" });
          const state = await emitMergedState(true);
          return {
            content: JSON.stringify({
              status: "waiting_for_user",
              kind: input.kind,
              reason: input.reason,
              url: tab.url,
              tabId: tab.tabId,
              tabs: state.tabs,
              instruction: "The operator now sees the Live Browser panel with your prompt. End or pause your turn briefly so the operator can sign in or complete the manual step and click Continue.",
            }, null, 2),
          };
        }

        const tab = await ensureActiveTab();

        if (input.action === "list_credentials") {
          if (!ctx.vault) {
            return { content: JSON.stringify({ matches: [], note: "Credential Vault is unavailable in this runtime." }, null, 2) };
          }
          const pageUrl = tab.url ?? "";
          const matches = input.all ? ctx.vault.list() : ctx.vault.findForUrl(pageUrl);
          return {
            content: JSON.stringify({
              url: pageUrl,
              matches: matches.map((m) => ({
                id: m.id,
                label: m.label,
                domains: m.domains,
                username: m.username,
                hasPassword: m.hasPassword,
                hasTotp: m.hasTotp,
              })),
            }, null, 2),
          };
        }

        if (input.action === "fill_credential") {
          if (!ctx.vault) throw new Error("Credential Vault is unavailable in this runtime.");
          const pageUrl = tab.url ?? "";
          const resolvedCred = await ctx.vault.resolveField(input.credential_id, input.field, pageUrl);
          if (!resolvedCred.ok) throw new Error(resolvedCred.error);
          const secretValue = resolvedCred.value;
          if (input.ref || input.selector) {
            await session.evaluateOnTab(tab, pageGuard, signal);
            const target = describeTarget(input);
            const { resolved, geom } = await resolveAndCheck(session, tab, target, signal);
            try {
              if (!geom.editable || geom.readOnly) {
                throw new Error(`Element ${resolved.label} is not an editable text field.`);
              }
              actionRect = {
                x: geom.x, y: geom.y, width: geom.width, height: geom.height,
                target: resolved.label,
                detail: `[vault:${input.field}]`,
              };
              await clearAndTypeText(session, tab, resolved.objectId, geom, secretValue, true, signal);
            } finally {
              await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
            }
          } else {
            await session.page("Input.insertText", { text: secretValue }, signal);
            actionRect = { x: 0, y: 0, width: 0, height: 0, target: "activeElement", detail: `[vault:${input.field}]` };
          }
          session.recordAction({ action: "fill_credential", target: actionRect?.target ?? "field", detail: `[vault:${input.field}]`, url: pageUrl, tabId: tab.tabId, at: Date.now(), status: "done" });
          await emitMergedState(true);
          return {
            content: JSON.stringify({
              ok: true,
              field: input.field,
              credentialId: input.credential_id,
              url: pageUrl,
              note: "Filled securely from Credential Vault without exposing the secret value.",
            }, null, 2),
          };
        }

        if (input.action === "snapshot" || input.action === "inspect") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const snap = await takeSnapshot(
            session.send,
            tab.cdpSessionId,
            tab.refMap,
            input.action === "snapshot"
              ? {
                  interactive: input.interactive,
                  compact: input.compact,
                  selector: input.selector,
                  depth: input.depth,
                  urls: input.urls,
                  delta: input.delta,
                  full: input.full,
                }
              : { compact: true, interactive: false },
            signal,
          );
          session.recordAction({
            action: input.action,
            target: `${snap.refCount} refs`,
            url: tab.url,
            tabId: tab.tabId,
            at: Date.now(),
            status: "done",
          });
          await emitMergedState(false);
          if (input.action === "inspect") {
            const legacy = (!snap.snapshot || snap.refCount === 0)
              ? await session.evaluateOnTab<Record<string, unknown>>(tab, inspectLegacyControlsJs, signal).catch(() => ({}))
              : {};
            return {
              content: JSON.stringify({
                ...legacy,
                activeTab: tab.tabId,
                tabs: buildMergedSessionState(ctx.sessionId)?.tabs ?? session.listTabs(),
                snapshot: capSnapshotText(snap.snapshot, false, snap.refCount),
                refCount: snap.refCount,
              }),
            };
          }
          const fullSnap = input.action === "snapshot" ? Boolean(input.full) : false;
          return {
            content: JSON.stringify({
              url: tab.url,
              title: tab.title,
              tabId: tab.tabId,
              mode: snap.mode,
              revision: snap.revision,
              refCount: snap.refCount,
              ...(snap.additions !== undefined ? { additions: snap.additions, removals: snap.removals } : {}),
              snapshot: capSnapshotText(snap.snapshot, fullSnap, snap.refCount),
            }),
          };
        }

        if (input.action === "read") {
          const maxChars = input.maxChars ?? 8_000;
          const res = await session.evaluateOnTab<{ url: string; title: string; text: string }>(tab, `(() => { ${pageGuard}
            const root = ${input.selector ? `document.querySelector(${JSON.stringify(input.selector)})` : 'document.querySelector("main, article, [role=main]") || document.body'};
            const raw = (root?.innerText || "").replace(/\\n{3,}/g, "\\n\\n").trim();
            return { url: location.href, title: document.title, text: raw.slice(0, ${maxChars}) };
          })()`, signal);
          session.recordAction({ action: "read", target: tab.url, tabId: tab.tabId, at: Date.now(), status: "done" });
          return { content: JSON.stringify({ ...res, tabId: tab.tabId }, null, 2) };
        }

        if (input.action === "console_logs") {
          const logs = session.getConsoleLogs(input.limit ?? 50, Boolean(input.clear));
          return { content: JSON.stringify({ url: tab.url, tabId: tab.tabId, count: logs.length, logs }, null, 2) };
        }

        if (input.action === "network_requests") {
          const requests = session.getNetworkRequests(Boolean(input.failedOnly), input.limit ?? 50);
          return { content: JSON.stringify({ url: tab.url, tabId: tab.tabId, count: requests.length, requests }, null, 2) };
        }

        if (input.action === "extract") {
          const data = await session.evaluateOnTab(tab, `(() => { ${pageGuard}
            return { url: location.href, items: Array.from(document.querySelectorAll(${JSON.stringify(input.selector)}))
              .slice(0, ${input.limit ?? 20}).map(el => ({
                text: (el.innerText || el.textContent || "").trim().slice(0, 1200),
                href: /^https?:/.test(el.href || "") ? el.href : undefined,
              })) };
          })()`, signal);
          return { content: JSON.stringify(data, null, 2) };
        }

        if (input.action === "eval") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const result = await session.evaluateOnTab(tab, input.expression, signal);
          session.recordAction({ action: "eval", tabId: tab.tabId, url: tab.url, at: Date.now(), status: "done" });
          await emitMergedState(true);
          return { content: JSON.stringify({ url: tab.url, tabId: tab.tabId, result }, null, 2) };
        }

        if (input.action === "find") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const findJs = `(() => {
            const by = ${JSON.stringify(input.by)};
            const val = ${JSON.stringify(input.value)};
            const exact = ${JSON.stringify(Boolean(input.exact))};
            const norm = (s) => (s || '').trim().replace(/\\s+/g, ' ');
            const match = (cand) => {
              const c = norm(cand);
              return exact ? c === val : c.toLowerCase().includes(val.toLowerCase());
            };
            const visible = (el) => {
              if (!el || !el.getClientRects?.().length) return false;
              const st = getComputedStyle(el);
              return st.display !== 'none' && st.visibility !== 'hidden';
            };
            let found = null;
            if (by === 'testid') {
              const list = Array.from(document.querySelectorAll('[data-testid="' + val.replace(/"/g, '\\"') + '"]'));
              found = list.find(visible) || list[0];
            } else if (by === 'placeholder') {
              found = Array.from(document.querySelectorAll('[placeholder]')).find(el => visible(el) && match(el.getAttribute('placeholder')));
            } else if (by === 'label') {
              const labels = Array.from(document.querySelectorAll('label')).filter(l => match(l.textContent));
              for (const l of labels) {
                const f = l.getAttribute('for') ? document.getElementById(l.getAttribute('for')) : l.querySelector('input,textarea,select,[role=textbox],[contenteditable]');
                if (f && visible(f)) { found = f; break; }
              }
              if (!found) {
                found = Array.from(document.querySelectorAll('[aria-label]')).find(el => visible(el) && match(el.getAttribute('aria-label')));
              }
            } else if (by === 'role') {
              const roleFilter = val.toLowerCase();
              const nameFilter = ${JSON.stringify(input.name ?? "")};
              const tagMap = { button: 'button,[type=submit],[type=button]', link: 'a[href]', textbox: 'input[type=text],input:not([type]),textarea,[contenteditable=""],[contenteditable="true"]', checkbox: 'input[type=checkbox]', radio: 'input[type=radio]', combobox: 'select' };
              const sel = '[role="' + roleFilter + '"]' + (tagMap[roleFilter] ? ',' + tagMap[roleFilter] : '');
              found = Array.from(document.querySelectorAll(sel)).find(el => {
                if (!visible(el)) return false;
                if (!nameFilter) return true;
                const txt = el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || '';
                const normTxt = norm(txt);
                return exact ? normTxt === nameFilter : normTxt.toLowerCase().includes(nameFilter.toLowerCase());
              });
            } else {
              const all = Array.from(document.querySelectorAll('a,button,[role=button],[role=menuitem],[role=tab],input,label,span,div,h1,h2,h3,p'));
              // A feed wrapper contains every button's text. Never click its center.
              const controls = 'a,button,[role=button],[role=menuitem],[role=tab],input,label';
              const name = el => norm(el.getAttribute('aria-label') || el.innerText || el.textContent);
              const matches = all.filter(el => visible(el) && match(name(el)));
              const same = el => name(el).toLowerCase() === norm(val).toLowerCase();
              const actionable = el => el.matches(controls);
              const leaf = el => !Array.from(el.children).some(child => visible(child) && match(name(child)));
              found = matches.find(el => actionable(el) && same(el))
                || matches.find(el => same(el) && leaf(el))
                || matches.find(actionable)
                || matches.find(leaf);
            }
            return found;
          })()`;
          const foundRes = await session.send("Runtime.evaluate", { expression: findJs, returnByValue: false }, signal, tab.cdpSessionId);
          const objId = (foundRes.result as { objectId?: string } | undefined)?.objectId;
          if (!objId) throw new Error(`Could not find visible element by ${input.by}='${input.value}'.`);
          try {
            const geom = await inspectElementGeometry(session.send, tab.cdpSessionId, objId, signal, { checkOcclusion: input.act === "click" });
            if (!geom.visible) throw new Error("Matched element is not visible.");
            actionRect = { x: geom.x, y: geom.y, width: geom.width, height: geom.height, target: `${input.by}:${input.value}` };
            if (input.act === "get_text") {
              const txt = await session.send("Runtime.callFunctionOn", {
                objectId: objId,
                functionDeclaration: "function() { return (this.value ?? this.innerText ?? this.textContent ?? '').trim(); }",
                returnByValue: true,
              }, signal, tab.cdpSessionId);
              session.recordAction({ action: "find", ...actionRect, url: tab.url, tabId: tab.tabId, at: Date.now(), status: "done" });
              return { content: JSON.stringify({ text: (txt.result as { value?: string }).value ?? "" }, null, 2) };
            }
            if (input.act === "hover") {
              await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: geom.cx, y: geom.cy }, signal, tab.cdpSessionId);
            } else if (input.act === "fill" || input.act === "type") {
              if (!geom.editable || geom.disabled || geom.readOnly) throw new Error("Matched element is not an editable field.");
              await clearAndTypeText(session, tab, objId, geom, input.text ?? "", input.act === "fill", signal);
            } else {
              if (geom.occludedBy) throw new Error(`Click blocked: covered by <${geom.occludedBy}>.`);
              await clickAtPoint(session, tab, geom.cx, geom.cy, signal);
            }
          } finally {
            await releaseObject(session.send, tab.cdpSessionId, objId, signal);
          }
          await session.evaluateOnTab(tab, 'document.readyState', signal).catch(() => undefined);
          await ensureActiveTab();
          const snap = await takeSnapshot(session.send, tab.cdpSessionId, tab.refMap, { compact: true, interactive: false, updateBaseline: false }, signal);
          session.recordAction({ action: input.act ?? "find", ...actionRect, url: tab.url, tabId: tab.tabId, at: Date.now(), status: "done" });
          await emitMergedState(true);
          return { content: JSON.stringify({ url: tab.url, title: tab.title, tabId: tab.tabId, snapshot: snap.snapshot, refCount: snap.refCount }, null, 2) };
        }

        if (input.action === "click") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const target = describeTarget(input);
          const { resolved, geom } = await resolveAndCheck(session, tab, target, signal, { checkOcclusion: !input.newTab });
          try {
            actionRect = { x: geom.x, y: geom.y, width: geom.width, height: geom.height, target: resolved.label };
            if (input.newTab) {
              const hrefRes = await session.send("Runtime.callFunctionOn", {
                objectId: resolved.objectId,
                functionDeclaration: "function() { const a = this.closest?.('a[href]') || (this.tagName==='A' ? this : null); return a?.href || ''; }",
                returnByValue: true,
              }, signal, tab.cdpSessionId);
              const href = (hrefRes.result as { value?: string }).value;
              if (!href || !/^https?:/.test(href)) throw new Error("newTab requires a link element with an HTTP(S) href.");
              const opened = await session.createTab(href, undefined, signal);
              const snap = await takeSnapshot(session.send, opened.cdpSessionId, opened.refMap, { compact: true, interactive: false }, signal);
              session.recordAction({ action: "click", target: resolved.label, detail: `new tab ${opened.tabId}`, url: opened.url, tabId: opened.tabId, at: Date.now(), status: "done" });
              await emitMergedState(true);
              return { content: JSON.stringify({ openedTab: opened.tabId, url: opened.url, title: opened.title, snapshot: snap.snapshot }, null, 2) };
            }
            if (geom.occludedBy) {
              throw new Error(`Click blocked: ${resolved.label} is covered by <${geom.occludedBy}>. Dismiss the overlay or modal first, then run snapshot.`);
            }
            await clickAtPoint(session, tab, geom.cx, geom.cy, signal, {
              button: input.button,
              clickCount: input.double ? 2 : 1,
            });
          } finally {
            await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
          }
        }

        if (input.action === "fill" || input.action === "type") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const target = describeTarget(input);
          const { resolved, geom } = await resolveAndCheck(session, tab, target, signal);
          try {
            if (!geom.editable || geom.readOnly) {
              throw new Error(`Element ${resolved.label} is not an editable text field.`);
            }
            actionRect = {
              x: geom.x, y: geom.y, width: geom.width, height: geom.height,
              target: resolved.label,
              detail: input.text.slice(0, 40),
            };
            const shouldClear = input.action === "fill" || Boolean(input.clear);
            await clearAndTypeText(session, tab, resolved.objectId, geom, input.text, shouldClear, signal);
          } finally {
            await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
          }
        }

        if (input.action === "check" || input.action === "uncheck") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const target = describeTarget(input);
          const { resolved, geom } = await resolveAndCheck(session, tab, target, signal, { checkOcclusion: true });
          try {
            actionRect = { x: geom.x, y: geom.y, width: geom.width, height: geom.height, target: resolved.label };
            const stateRes = await session.send("Runtime.callFunctionOn", {
              objectId: resolved.objectId,
              functionDeclaration: `function() {
                const inp = this.matches?.('input[type=checkbox],input[type=radio]') ? this : this.querySelector?.('input[type=checkbox],input[type=radio]');
                if (inp) return Boolean(inp.checked);
                return this.getAttribute('aria-checked') === 'true';
              }`,
              returnByValue: true,
            }, signal, tab.cdpSessionId);
            const checkedNow = Boolean((stateRes.result as { value?: unknown }).value);
            const want = input.action === "check";
            if (checkedNow !== want) {
              if (geom.occludedBy) throw new Error(`Action blocked: covered by <${geom.occludedBy}>.`);
              await clickAtPoint(session, tab, geom.cx, geom.cy, signal);
            }
          } finally {
            await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
          }
        }

        if (input.action === "focus") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const target = describeTarget(input);
          const { resolved, geom } = await resolveAndCheck(session, tab, target, signal);
          try {
            actionRect = { x: geom.x, y: geom.y, width: geom.width, height: geom.height, target: resolved.label };
            await session.send("DOM.focus", { objectId: resolved.objectId }, signal, tab.cdpSessionId);
          } finally {
            await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
          }
        }

        if (input.action === "upload") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const target = describeTarget(input);
          const extraTrusted = [...(ctx.trustedPaths ?? []), ...(ctx.attachmentsDir ? [ctx.attachmentsDir] : [])];
          const resolvedFiles: string[] = [];
          for (const rawPath of input.paths) {
            const abs = resolve(ctx.cwd, rawPath);
            if (!ctx.permissions.isPathTrusted(abs, ctx.cwd, extraTrusted, ctx.tmpDir)) {
              throw new Error(`Upload path is outside workspace/trusted folders: ${rawPath}`);
            }
            if (!existsSync(abs) || !statSync(abs).isFile()) {
              throw new Error(`Upload file not found: ${rawPath}`);
            }
            resolvedFiles.push(abs);
          }
          const resolved = await resolveElementTarget(session.send, tab.cdpSessionId, tab.refMap, target, signal);
          try {
            const checkRes = await session.send("Runtime.callFunctionOn", {
              objectId: resolved.objectId,
              functionDeclaration: "function() { const f = this.matches?.('input[type=file]') ? this : this.querySelector?.('input[type=file]'); return Boolean(f); }",
              returnByValue: true,
            }, signal, tab.cdpSessionId);
            if (!(checkRes.result as { value?: boolean }).value) {
              throw new Error(`Element ${resolved.label} is not a file input.`);
            }
            await session.send("DOM.setFileInputFiles", { files: resolvedFiles, objectId: resolved.objectId }, signal, tab.cdpSessionId);
            actionRect = { target: resolved.label, detail: `${resolvedFiles.length} file(s)` };
          } finally {
            await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
          }
        }

        if (input.action === "scroll") {
          let dx = input.x ?? 0;
          let dy = input.y ?? 0;
          if (input.direction) {
            const amt = input.amount ?? 500;
            if (input.direction === "down") dy = amt;
            else if (input.direction === "up") dy = -amt;
            else if (input.direction === "right") dx = amt;
            else if (input.direction === "left") dx = -amt;
          }
          const scTarget = input.ref ?? input.selector;
          if (scTarget) {
            const resolved = await resolveElementTarget(session.send, tab.cdpSessionId, tab.refMap, scTarget, signal);
            try {
              await session.send("Runtime.callFunctionOn", {
                objectId: resolved.objectId,
                functionDeclaration: `function(x, y) {
                  if (x !== 0 || y !== 0) this.scrollBy(x, y);
                  else this.scrollIntoView({ block: 'center', inline: 'center' });
                }`,
                arguments: [{ value: dx }, { value: dy }],
                returnByValue: true,
              }, signal, tab.cdpSessionId);
            } finally {
              await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
            }
          } else {
            await session.evaluateOnTab(tab, `(() => { ${pageGuard} window.scrollBy(${dx}, ${dy}); })()`, signal);
          }
          actionRect = { target: scTarget ?? (input.direction ?? "page"), detail: `${dx},${dy}` };
        }

        if (input.action === "hover") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const target = describeTarget(input);
          const { resolved, geom } = await resolveAndCheck(session, tab, target, signal);
          try {
            actionRect = { x: geom.x, y: geom.y, width: geom.width, height: geom.height, target: resolved.label };
            await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: geom.cx, y: geom.cy }, signal, tab.cdpSessionId);
            await Bun.sleep(90);
          } finally {
            await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
          }
        }

        if (input.action === "select") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const target = describeTarget(input);
          const { resolved, geom } = await resolveAndCheck(session, tab, target, signal);
          try {
            actionRect = { x: geom.x, y: geom.y, width: geom.width, height: geom.height, target: resolved.label, detail: input.value };
            await session.send("Runtime.callFunctionOn", {
              objectId: resolved.objectId,
              functionDeclaration: `function(want) {
                if (!(this instanceof HTMLSelectElement) || this.disabled) throw new Error('Element is not an enabled select control.');
                const opt = Array.from(this.options).find(o => o.value === want)
                  || Array.from(this.options).find(o => (o.textContent || '').trim() === want);
                if (!opt) throw new Error('No option matched value: ' + want);
                this.focus();
                this.value = opt.value;
                this.dispatchEvent(new Event('input', { bubbles: true }));
                this.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              }`,
              arguments: [{ value: input.value }],
              returnByValue: true,
            }, signal, tab.cdpSessionId);
          } finally {
            await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
          }
        }

        if (input.action === "press_key") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const chord = parseKeyChord(input.key);
          const k = resolveCdpKey(chord.key);
          const commands = (chord.modifiers & (2 | 4)) && chord.key.toLowerCase() === "a" ? ["selectAll"] : undefined;
          await session.send("Input.dispatchKeyEvent", {
            type: k.text && !chord.modifiers ? "keyDown" : "rawKeyDown",
            key: k.key,
            code: k.code,
            modifiers: chord.modifiers,
            windowsVirtualKeyCode: k.keyCode,
            nativeVirtualKeyCode: k.keyCode,
            ...(k.text && !chord.modifiers ? { text: k.text, unmodifiedText: k.text } : {}),
            ...(commands ? { commands } : {}),
          }, signal, tab.cdpSessionId);
          await session.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: k.key,
            code: k.code,
            modifiers: chord.modifiers,
            windowsVirtualKeyCode: k.keyCode,
            nativeVirtualKeyCode: k.keyCode,
          }, signal, tab.cdpSessionId);
          actionRect = { target: input.key };
        }

        if (input.action === "wait_for") {
          const waitTarget = input.ref ?? input.selector;
          if (!waitTarget && !input.text && !input.url && !input.fn) {
            throw new Error("Provide ref, selector, text, url, or fn to wait_for.");
          }
          const timeoutMs = Math.min(input.timeoutMs ?? 5000, 20_000);
          const deadline = performance.now() + timeoutMs;
          const wantState = input.state ?? "visible";
          let matched = false;
          while (performance.now() < deadline) {
            signal.throwIfAborted();
            try {
              let selOk = true;
              if (waitTarget) {
                if (isRefTarget(waitTarget)) {
                  const res = await resolveElementTarget(session.send, tab.cdpSessionId, tab.refMap, waitTarget, signal).catch(() => undefined);
                  if (res) {
                    const visRes = await session.send("Runtime.callFunctionOn", {
                      objectId: res.objectId,
                      functionDeclaration: "function() { return Boolean(this.getClientRects?.().length); }",
                      returnByValue: true,
                    }, signal, tab.cdpSessionId).catch(() => undefined);
                    await releaseObject(session.send, tab.cdpSessionId, res.objectId, signal);
                    const vis = Boolean((visRes?.result as { value?: unknown })?.value);
                    selOk = wantState === "attached" ? true : wantState === "hidden" ? !vis : wantState === "detached" ? false : vis;
                  } else {
                    selOk = wantState === "detached" || wantState === "hidden";
                  }
                } else {
                  selOk = await session.evaluateOnTab<boolean>(tab, `(() => {
                    ${pageGuard}
                    const el = document.querySelector(${JSON.stringify(waitTarget)});
                    if (${JSON.stringify(wantState === "detached")}) return !el;
                    if (${JSON.stringify(wantState === "attached")}) return Boolean(el);
                    const vis = Boolean(el?.getClientRects().length);
                    return ${JSON.stringify(wantState === "hidden")} ? !vis : vis;
                  })()`, signal);
                }
              }
              const txtOk = input.text
                ? await session.evaluateOnTab<boolean>(tab, `(() => { ${pageGuard} return (document.body?.innerText || "").includes(${JSON.stringify(input.text)}); })()`, signal)
                : true;
              const urlOk = input.url
                ? await session.evaluateOnTab<boolean>(tab, `(() => {
                    const u = location.href;
                    const pat = ${JSON.stringify(input.url)};
                    if (!pat.includes("*")) return u.includes(pat);
                    const esc = pat.replace(/[.+^$|()\\[\\]\\\\]/g, '\\\\$&').replace(/\\*\\*/g, '.*').replace(/\\*/g, '[^/]*');
                    return new RegExp('^' + esc).test(u);
                  })()`, signal)
                : true;
              const fnOk = input.fn
                ? await session.evaluateOnTab<boolean>(tab, `Boolean((() => (${input.fn}))())`, signal)
                : true;
              if (selOk && txtOk && urlOk && fnOk) {
                matched = true;
                break;
              }
            } catch (error) {
              if (!/context|navigat/i.test(String(error))) throw error;
            }
            await Bun.sleep(90);
          }
          if (!matched) {
            throw new Error(`Timed out waiting after ${timeoutMs}ms.`);
          }
          actionRect = { target: waitTarget ?? input.text ?? input.url ?? "condition" };
        }

        if (input.action === "screenshot") {
          await session.evaluateOnTab(tab, pageGuard, signal);
          const scTarget = input.ref ?? input.selector;
          let captureParams: Record<string, unknown> = { format: "png" };
          if (scTarget) {
            const { resolved, geom } = await resolveAndCheck(session, tab, scTarget, signal);
            await releaseObject(session.send, tab.cdpSessionId, resolved.objectId, signal);
            captureParams = { format: "png", clip: { x: geom.x, y: geom.y, width: Math.max(1, geom.width), height: Math.max(1, geom.height), scale: 1 } };
          } else if (input.fullPage) {
            const metrics = await session.send("Page.getLayoutMetrics", {}, signal, tab.cdpSessionId).catch(() => undefined);
            const size = (metrics?.cssContentSize ?? metrics?.contentSize) as { width?: number; height?: number } | undefined;
            if (size?.width && size?.height) {
              captureParams = { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.min(2000, size.width), height: Math.min(8000, size.height), scale: 1 } };
            }
          }

          let data: unknown;
          let legendText = "";
          if (input.annotate) {
            if (tab.refMap.entries().length === 0) {
              await takeSnapshot(session.send, tab.cdpSessionId, tab.refMap, { interactive: true, compact: true, updateBaseline: false }, signal);
            }
            const res = await withRefAnnotations(session.send, tab.cdpSessionId, tab.refMap, signal, async () => {
              const shot = await session.send("Page.captureScreenshot", captureParams, signal, tab.cdpSessionId);
              return shot.data;
            });
            data = res.result;
            if (res.annotations.length > 0) {
              legendText = "\nAnnotated elements:\n" + res.annotations.slice(0, 40)
                .map((a) => `- @${a.ref} [${a.role}]${a.name ? ` ${JSON.stringify(a.name)}` : ""}`)
                .join("\n");
            }
          } else {
            const shot = await session.send("Page.captureScreenshot", captureParams, signal, tab.cdpSessionId);
            data = shot.data;
          }

          if (typeof data !== "string" || data.length > 10 * 1024 * 1024) throw new Error("The screenshot is too large.");
          const directory = join(ctx.attachmentsDir ?? ctx.tmpDir, "screenshots");
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const path = join(directory, `browser-${randomUUID()}.png`);
          await writeFile(path, Buffer.from(data, "base64"), { mode: 0o600 });
          await ensureActiveTab();
          session.recordAction({ action: "screenshot", target: input.annotate ? "annotated" : "viewport", url: tab.url, tabId: tab.tabId, at: Date.now(), status: "done" });
          await emitMergedState(true);
          const visionNote = ctx.browserVisionCapable === false
            ? " Note: the active model has no image vision and no vision-bridge model configured; use Browser snapshot/read with @eN refs instead of relying on screenshots."
            : "";
          return {
            content: `Captured the current browser tab.${visionNote}${legendText}`,
            attachments: [{ kind: "image", path, mediaType: "image/png", label: input.annotate ? "Annotated browser tab" : "Browser tab" }],
          };
        }

        // Brief settle wait after state-changing action, then return crisp snapshot + compatible metadata
        const settleStart = performance.now();
        for (let attempt = 0; attempt < 20; attempt++) {
          signal.throwIfAborted();
          try {
            if (await session.evaluateOnTab<boolean>(tab, 'location.protocol !== "about:" && document.readyState !== "loading"', signal)) break;
          } catch {
            if (attempt === 19) break;
          }
          const s0 = performance.now();
          await Bun.sleep(80);
          if (opts.timings) opts.timings.sleepMs += performance.now() - s0;
        }
        if (opts.timings) opts.timings.appWaitMs += performance.now() - settleStart;
        await ensureActiveTab();
        if (opts.suppressSnapshot) {
          session.recordAction({
            action: input.action,
            ...actionRect,
            url: tab.url,
            tabId: tab.tabId,
            at: Date.now(),
            status: "done",
          });
          await emitMergedState(false);
          return {
            content: JSON.stringify({
              ok: true,
              action: input.action,
              url: tab.url,
              title: tab.title,
              activeTab: tab.tabId,
            }),
          };
        }
        const snapT0 = performance.now();
        const snap = await takeSnapshot(session.send, tab.cdpSessionId, tab.refMap, { compact: true, interactive: false, updateBaseline: false }, signal);
        if (opts.timings) opts.timings.snapshotMs += performance.now() - snapT0;
        const legacy = await session.evaluateOnTab<Record<string, unknown>>(tab, inspectLegacyControlsJs, signal).catch(() => ({}));
        session.recordAction({
          action: input.action,
          ...actionRect,
          url: tab.url,
          tabId: tab.tabId,
          at: Date.now(),
          status: "done",
        });
        await emitMergedState(true);
        return {
          content: JSON.stringify({
            ...legacy,
            url: tab.url,
            title: tab.title,
            activeTab: tab.tabId,
            tabs: buildMergedSessionState(ctx.sessionId)?.tabs ?? session.listTabs(),
            snapshot: capSnapshotText(snap.snapshot, false, snap.refCount),
            refCount: snap.refCount,
          }, null, 2),
        };
      } catch (err) {
        session.recordAction({
          action: input.action,
          ...actionRect,
          detail: err instanceof Error ? err.message.slice(0, 100) : String(err),
          url: session.activeTab?.url,
          tabId: session.activeTab?.tabId,
          at: Date.now(),
          status: "error",
        });
        await emitMergedState(false);
        throw err;
      }
    });
}

export const BrowserTool: ToolDefinition<typeof inputSchema> = {
  name: "Browser",
  description: "Drive Live Browser in isolated Spaces (max 8 tabs/space) via batch or @eN snapshot refs: open/tab_new -> batch([click, fill, press_key, wait_for]) -> snapshot(delta:true). wait_for requires ref, selector, text, URL or fn. Call request_user with kind login or verification for sign-in/2FA.",
  schema: inputSchema,
  risk: "read-only",
  riskFor(input) {
    const raw = input as { action?: string; act?: string; steps?: Array<{ action?: string; act?: string }> } | null;
    if (raw?.action === "batch" && Array.isArray(raw.steps)) {
      const hasMutation = raw.steps.some((step) =>
        (step.action === "find" && step.act && step.act !== "hover" && step.act !== "get_text")
        || Boolean(step.action && INTERACTIVE_ACTIONS.has(step.action)));
      return hasMutation ? "destructive-exec" : "read-only";
    }
    if (raw?.action === "find" && raw.act && raw.act !== "hover" && raw.act !== "get_text") return "destructive-exec";
    return raw?.action && INTERACTIVE_ACTIONS.has(raw.action) ? "destructive-exec" : "read-only";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    // Validate the entire sequence before a click or submission can happen.
    const steps = input.action === "batch" ? input.steps : [input];
    const invalid = steps.findIndex(step => step.action === "wait_for" &&
      ![step.ref, step.selector, step.text, step.url, step.fn].some(value => value?.trim()));
    if (invalid >= 0) return {
      isError: true, content: JSON.stringify({ failedStep: invalid + 1, action: "wait_for", completedSteps: [],
        error: "Provide ref, selector, text, url, or fn to wait_for. timeoutMs alone is not a condition. Nothing ran." }),
    };
    if (ctx.browserSessionId) {
      if (ctx.browserSessionId !== ctx.sessionId && getSessionBrowserState(ctx.browserSessionId)?.attentionReason) {
        throw new Error("Browser busy with another task awaiting user input. Retry later without reconnecting.");
      }
      claimBrowserRun(ctx.browserSessionId, ctx.sessionId);
      ctx = { ...ctx, sessionId: ctx.browserSessionId };
    }
    if (input.action === "space_list") {
      return {
        content: JSON.stringify({
          spaces: listSpacesForSession(ctx.sessionId),
          maxTabsPerSpace: MAX_TABS_PER_SPACE,
        }, null, 2),
      };
    }
    if (input.action === "space_close") {
      const slot = requestedBrowserSlot(input);
      await closeToolBrowsers(ctx.sessionId, slot);
      const nextState = buildMergedSessionState(ctx.sessionId) ?? { open: false };
      ctx.emit({ type: "browser.state", sessionId: ctx.sessionId, ...nextState });
      return {
        content: JSON.stringify({
          closed: slot ?? "all",
          spaces: listSpacesForSession(ctx.sessionId),
        }, null, 2),
      };
    }
    if (input.action === "batch") {
      const slot = requestedBrowserSlot(input);
      const existing = slot ? sessionSlotsFor(ctx.sessionId).find(b => b.browserId === slot) : getSessionBrowser(ctx.sessionId);
      if (input.steps[0]?.action !== "open" && (!existing || existing.closed || !existing.activeTab)) {
        return { isError: true, content: JSON.stringify({ failedStep: 1, action: input.steps[0]?.action,
          completedSteps: [], error: "Open a page with Browser first. Start this batch with open in the intended space. Nothing ran." }) };
      }
      const stopOnError = input.stopOnError !== false;
      let failures = 0;
      const stepDelayMs = input.stepDelayMs ?? 120;
      const results: string[] = [];
      const timings: BrowserStepTimings = { sleepMs: 0, snapshotMs: 0, transportMs: 0, appWaitMs: 0 };
      const batchT0 = performance.now();
      for (let i = 0; i < input.steps.length; i++) {
        ctx.signal.throwIfAborted();
        const step = input.steps[i];
        const stepInput = { ...step, ...(slot ? { browser: slot } : {}) } as BrowserInput;
        try {
          const isLast = i === input.steps.length - 1;
          const sleepBefore = timings.sleepMs;
          const snapBefore = timings.snapshotMs;
          const appBefore = timings.appWaitMs;
          const stepT0 = performance.now();
          const res = await executeSingleBrowserAction(stepInput, ctx, { suppressSnapshot: !isLast, timings });
          const stepElapsed = performance.now() - stepT0;
          const stepNonTransport = (timings.sleepMs - sleepBefore) + (timings.snapshotMs - snapBefore) + (timings.appWaitMs - appBefore);
          timings.transportMs += Math.max(0, stepElapsed - stepNonTransport);
          if (res.isError) {
            throw new Error(res.content || `Step ${i + 1} (${step.action}) returned error`);
          }
          results.push(stepSummaryLine(i, step.action, res));
          if (!isLast && stepDelayMs > 0) {
            const sl0 = performance.now();
            await Bun.sleep(stepDelayMs);
            timings.sleepMs += performance.now() - sl0;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failures++;
          results.push(`Step ${i + 1} (${step.action}): ERROR - ${msg}`);
          if (stopOnError) {
            const recovery = await executeSingleBrowserAction(
              { action: "snapshot", compact: true, ...(slot ? { browser: slot } : {}) },
              ctx,
            ).catch(() => undefined);
            return {
              isError: true,
              content: JSON.stringify({
                failedStep: i + 1,
                action: step.action,
                error: msg,
                completedSteps: results.slice(0, -1),
                recovery: "Inspect the current page before continuing. Never repeat an unconfirmed submission.",
                ...(recovery ? { recoverySnapshot: JSON.parse(recovery.content) } : {}),
              }, null, 2),
              metadata: { batchTimings: { ...timings, totalMs: performance.now() - batchT0 } },
            };
          }
        }
      }
      let finalSnap: Record<string, unknown> | undefined;
      if (input.finalSnapshot !== false) {
        const snapT0 = performance.now();
        const snapRes = await executeSingleBrowserAction(
          { action: "snapshot", compact: true, ...(slot ? { browser: slot } : {}) },
          ctx,
        ).catch(() => undefined);
        timings.snapshotMs += performance.now() - snapT0;
        if (snapRes) {
          try { finalSnap = JSON.parse(snapRes.content) as Record<string, unknown>; } catch { /* ignore */ }
        }
      }
      return {
        ...(failures ? { isError: true } : {}),
        content: JSON.stringify({
          completedSteps: results.length - failures,
          totalSteps: input.steps.length,
          results,
          ...(finalSnap ? {
            url: finalSnap.url,
            title: finalSnap.title,
            tabId: finalSnap.tabId,
            refCount: finalSnap.refCount,
            snapshot: finalSnap.snapshot,
          } : {}),
        }, null, 2),
        metadata: { batchTimings: { ...timings, totalMs: performance.now() - batchT0 } },
      };
    }
    return executeSingleBrowserAction(input, ctx);
  },
};
