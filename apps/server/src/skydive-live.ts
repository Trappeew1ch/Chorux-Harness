import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { id, sha256, type ComputerUseConfig } from "@chorux/core";
import {
  ComputerSafetyGate,
  instantToCommandLines,
  isVoiceStopCommand,
  matchInstantFromSpeech,
  parseCommandLine,
  type ComputerInputMode,
  type LastScrollRecord,
} from "@chorux/engine";
import { getSharedNativeAXClient, type NativeAXCapabilities, type NativeAXObserveResult } from "@chorux/tools";
import { GlideGoalAgent, type GlideGoalResult, type GlideStepPlanner } from "./glide-goal-agent";

const execFileAsync = promisify(execFile);

export type SkyDiveCoordSpace = "norm1000" | "points";

export interface SkyDiveDisplayBounds {
  widthPt: number;
  heightPt: number;
  scale?: number;
}

export interface SkyDiveCallState {
  enabled: boolean;
  status: "off" | "watching" | "acting" | "paused_privacy" | "stopped" | "error";
  frontmostApp?: string;
  lastAction?: string;
  lastActionMs?: number;
  fps?: number;
  error?: string;
}

export interface SkyDiveCapturedFrame {
  jpegBase64: string;
  widthPt: number;
  heightPt: number;
  frontmostApp?: string;
}

export interface SkyDiveAxClient {
  capabilities(signal?: AbortSignal): Promise<NativeAXCapabilities>;
  capture?(params?: { maxEdge?: number; quality?: number }, signal?: AbortSignal): Promise<{
    jpegBase64: string;
    widthPt: number;
    heightPt: number;
    widthPx: number;
    heightPx: number;
    frontmostApp?: string;
    frontmostUrl?: string;
  }>;
  callPill?(params: {
    active: boolean;
    alwaysShow?: boolean;
    callState?: string;
    muted?: boolean;
    glideEnabled?: boolean;
    statusText?: string;
    attention?: string;
    level?: number;
    elapsedSec?: number;
    botName?: string;
  }, signal?: AbortSignal): Promise<{ ok: boolean; headless?: boolean }>;
  onEvent?(handler: (ev: Record<string, unknown>) => void): () => void;
  listWindows?(params?: { app?: string; includeExcluded?: boolean; excludedApps?: string[] }, signal?: AbortSignal): Promise<{ windows: Array<{ owner: string }> }>;
  observe(params: { app?: string; pid?: number; limit?: number; query?: string; excludedApps?: string[] }, signal?: AbortSignal): Promise<NativeAXObserveResult>;
  perform(params: {
    mode?: ComputerInputMode;
    allowDrive?: boolean;
    app?: string;
    handle?: string;
    command?: string;
    label?: string;
    action?: "press" | "setValue" | "focus";
    value?: string;
    excludedApps?: string[];
  }, signal?: AbortSignal): Promise<{ via: string; handle?: string; observedValue?: string; focusPreserved?: boolean; observed?: Record<string, string> }>;
  overlay(params: {
    action: "status" | "say" | "point" | "highlight" | "circle" | "arrow" | "clear" | "done" | "error" | "hide";
    text?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    x2?: number;
    y2?: number;
    seconds?: number;
  }, signal?: AbortSignal): Promise<{ ok: boolean; action: string; headless: boolean }>;
  cancel(reason?: string): Promise<{ epoch: number; released: string[] }>;
}

export interface SkyDiveLiveSessionDeps {
  axClient?: SkyDiveAxClient;
  captureFrame?: (display: SkyDiveDisplayBounds) => Promise<Buffer | null>;
  getConfig: () => ComputerUseConfig;
  getDisplayBounds?: () => Promise<SkyDiveDisplayBounds>;
  onFrame: (frame: SkyDiveCapturedFrame) => void;
  onState: (state: SkyDiveCallState) => void;
  resolveVisionPlanner?: () => GlideStepPlanner | null;
  onGoalSettled?: (result: GlideGoalResult) => void;
  onTrace?: (entry: Record<string, unknown>) => void;
  nowMs?: () => number;
  cadenceMs?: number;
  heartbeatMs?: number;
  dedupeWindowMs?: number;
}

const DEFAULT_DISPLAY: SkyDiveDisplayBounds = { widthPt: 1710, heightPt: 1112, scale: 2 };
const MAX_BATCH_COMMANDS = 6;
const DEFAULT_CADENCE_MS = 500;
const DEFAULT_HEARTBEAT_MS = 2_500;
const DEFAULT_DEDUPE_WINDOW_MS = 1_500;
const BROWSER_PREFERENCE = ["Google Chrome", "Arc", "Safari", "Brave Browser", "Firefox"];

function clampNorm(val: number): number {
  return Math.max(0, Math.min(1000, val));
}

function mapX(val: number, coordSpace: SkyDiveCoordSpace, display: SkyDiveDisplayBounds): number {
  if (coordSpace === "points") return Math.round(val);
  return Math.round((clampNorm(val) / 1000) * display.widthPt);
}

function mapY(val: number, coordSpace: SkyDiveCoordSpace, display: SkyDiveDisplayBounds): number {
  if (coordSpace === "points") return Math.round(val);
  return Math.round((clampNorm(val) / 1000) * display.heightPt);
}

/**
 * Translates model-friendly `norm1000` (0..1000) coordinates into Retina display points
 * for Chorux's native macOS AX helper command strings.
 */
export function normalizeGlideCommand(
  rawCmd: string,
  coordSpace: SkyDiveCoordSpace,
  display: SkyDiveDisplayBounds,
): string {
  const trimmed = rawCmd.trim();
  if (!trimmed || coordSpace === "points") return trimmed;
  const parts = trimmed.split(/\s+/);
  const verb = (parts[0] ?? "").toLowerCase();

  if (verb === "click" || verb === "double" || verb === "move" || verb === "point") {
    if (parts[1]?.startsWith("#")) return trimmed;
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return trimmed;
    const rest = parts.slice(3).join(" ");
    return `${verb} ${mapX(x, "norm1000", display)} ${mapY(y, "norm1000", display)}${rest ? ` ${rest}` : ""}`;
  }

  if (verb === "drag") {
    const x1 = Number(parts[1]);
    const y1 = Number(parts[2]);
    const x2 = Number(parts[3]);
    const y2 = Number(parts[4]);
    if ([x1, y1, x2, y2].some((n) => !Number.isFinite(n))) return trimmed;
    return `drag ${mapX(x1, "norm1000", display)} ${mapY(y1, "norm1000", display)} ${mapX(x2, "norm1000", display)} ${mapY(y2, "norm1000", display)}`;
  }

  if (verb === "scroll") {
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    const dx = Number(parts[3]);
    const dy = Number(parts[4]);
    if ([x, y, dx, dy].some((n) => !Number.isFinite(n))) return trimmed;
    return `scroll ${mapX(x, "norm1000", display)} ${mapY(y, "norm1000", display)} ${Math.round(dx)} ${Math.round(dy)}`;
  }

  if (verb === "circle" || verb === "highlight") {
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return trimmed;
    const w = Number(parts[3]);
    const h = Number(parts[4]);
    if (Number.isFinite(w) && Number.isFinite(h)) {
      return `${verb} ${mapX(x, "norm1000", display)} ${mapY(y, "norm1000", display)} ${mapX(w, "norm1000", display)} ${mapY(h, "norm1000", display)}`;
    }
    return `${verb} ${mapX(x, "norm1000", display)} ${mapY(y, "norm1000", display)}`;
  }

  if (verb === "arrow") {
    const x1 = Number(parts[1]);
    const y1 = Number(parts[2]);
    const x2 = Number(parts[3]);
    const y2 = Number(parts[4]);
    if ([x1, y1, x2, y2].some((n) => !Number.isFinite(n))) return trimmed;
    return `arrow ${mapX(x1, "norm1000", display)} ${mapY(y1, "norm1000", display)} ${mapX(x2, "norm1000", display)} ${mapY(y2, "norm1000", display)}`;
  }

  return trimmed;
}

async function defaultCaptureJpeg(): Promise<Buffer | null> {
  if (process.platform !== "darwin") return null;
  const dir = join(tmpdir(), "chorux-skydive-frames");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = id("sd");
  const rawPath = join(dir, `${stamp}-raw.jpg`);
  const scaledPath = join(dir, `${stamp}.jpg`);
  try {
    await execFileAsync("screencapture", ["-x", "-C", "-t", "jpg", rawPath], { timeout: 3_000 });
    if (!existsSync(rawPath)) return null;
    await execFileAsync("sips", ["-Z", "1024", "-s", "formatOptions", "55", rawPath, "--out", scaledPath], { timeout: 3_000 });
    if (!existsSync(scaledPath)) return readFileSync(rawPath);
    return readFileSync(scaledPath);
  } catch {
    return null;
  } finally {
    try { if (existsSync(rawPath)) unlinkSync(rawPath); } catch { /* ignore */ }
    try { if (existsSync(scaledPath)) unlinkSync(scaledPath); } catch { /* ignore */ }
  }
}

async function defaultReadDisplayBounds(): Promise<SkyDiveDisplayBounds> {
  if (process.platform !== "darwin") return DEFAULT_DISPLAY;
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      ["-e", 'tell application "Finder" to get bounds of window of desktop'],
      { timeout: 1_500 },
    );
    const nums = stdout.trim().split(/[\s,]+/).map(Number).filter(Number.isFinite);
    if (nums.length === 4 && nums[2] > 0 && nums[3] > 0) {
      return { widthPt: Math.round(nums[2] - nums[0]), heightPt: Math.round(nums[3] - nums[1]), scale: 2 };
    }
  } catch { /* fall back to default */ }
  return DEFAULT_DISPLAY;
}

function summarizeAction(verb: string, raw: string): string {
  switch (verb) {
    case "click": return "Клик";
    case "double": return "Двойной клик";
    case "el_press": return "Нажатие элемента";
    case "scroll": return "Прокрутка";
    case "drag": return "Перетаскивание";
    case "type":
    case "el_type": return "Ввод текста";
    case "press": return `Клавиша ${raw.replace(/^press\s+/i, "").trim().slice(0, 18)}`;
    case "open": return `Открытие ${raw.replace(/^open\s+/i, "").replace(/^["']|["']$/g, "").trim().slice(0, 24)}`;
    case "move": return "Курсор";
    default: return verb || "Действие";
  }
}

export class SkyDiveLiveSession {
  private readonly axClient: SkyDiveAxClient;
  private readonly captureFrame: (display: SkyDiveDisplayBounds) => Promise<Buffer | null>;
  private readonly getDisplayBounds: () => Promise<SkyDiveDisplayBounds>;
  private readonly gate = new ComputerSafetyGate();
  private readonly nowMs: () => number;
  private readonly cadenceMs: number;
  private readonly heartbeatMs: number;
  private readonly dedupeWindowMs: number;

  private enabled = false;
  private disposed = false;
  private cancelEpoch = 0;
  private pumping = false;
  private pumpTimer?: ReturnType<typeof setTimeout>;
  private lastHash = "";
  private lastSentAt = 0;
  private lastScroll: LastScrollRecord | null = null;
  private recentInstant = new Map<string, number>();
  private displayBounds: SkyDiveDisplayBounds = DEFAULT_DISPLAY;
  private state: SkyDiveCallState = { enabled: false, status: "off" };
  private activeGoalAbort: AbortController | null = null;

  constructor(private readonly deps: SkyDiveLiveSessionDeps) {
    this.axClient = deps.axClient ?? getSharedNativeAXClient();
    this.captureFrame = deps.captureFrame ?? defaultCaptureJpeg;
    this.getDisplayBounds = deps.getDisplayBounds ?? defaultReadDisplayBounds;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.cadenceMs = deps.cadenceMs ?? DEFAULT_CADENCE_MS;
    this.heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.dedupeWindowMs = deps.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
  }

  getState(): SkyDiveCallState {
    return { ...this.state };
  }

  get isEnabled(): boolean {
    return this.enabled && !this.disposed;
  }

  getAxClient(): SkyDiveAxClient {
    return this.axClient;
  }

  async updateCallPill(params: {
    active: boolean;
    alwaysShow?: boolean;
    callState?: string;
    muted?: boolean;
    glideEnabled?: boolean;
    statusText?: string;
    attention?: string;
    level?: number;
    elapsedSec?: number;
    botName?: string;
  }): Promise<void> {
    if (!this.axClient.callPill) return;
    await this.axClient.callPill(params, AbortSignal.timeout(1_200)).catch(() => undefined);
  }

  onPillAction(handler: (action: string) => void): () => void {
    if (!this.axClient.onEvent) return () => undefined;
    return this.axClient.onEvent((ev) => {
      if (ev.event === "callPill.action" && typeof ev.action === "string") {
        handler(ev.action);
      }
    });
  }

  /**
   * Captures a high-resolution privacy-filtered screenshot of the current screen
   * (used by GlideSendScreenshot so chat attachments contain a real image).
   */
  async captureScreenshot(): Promise<{ buf: Buffer; frontmostApp?: string; frontmostUrl?: string } | null> {
    const excluded = this.excludedAppsList();
    if (this.axClient.capture) {
      const shot = await this.axClient.capture({ maxEdge: 1600, quality: 0.82 }, AbortSignal.timeout(2_500)).catch(() => null);
      if (shot?.jpegBase64) {
        if (shot.frontmostApp && this.gate.isExcludedApp(shot.frontmostApp, excluded)) {
          return null;
        }
        return {
          buf: Buffer.from(shot.jpegBase64, "base64"),
          frontmostApp: shot.frontmostApp,
          frontmostUrl: shot.frontmostUrl,
        };
      }
    }
    const caps = await this.axClient.capabilities(AbortSignal.timeout(1_200)).catch(() => null);
    if (caps?.frontmostApp && this.gate.isExcludedApp(caps.frontmostApp, excluded)) {
      return null;
    }
    const buf = await this.captureFrame(this.displayBounds);
    if (!buf || buf.length === 0) return null;
    return { buf, frontmostApp: caps?.frontmostApp };
  }

  private setState(patch: Partial<SkyDiveCallState>): void {
    this.state = { ...this.state, ...patch };
    this.deps.onState({ ...this.state });
  }

  private excludedAppsList(): string[] {
    return this.deps.getConfig().excludedApps ?? [];
  }

  private resolveMode(requested?: ComputerInputMode): ComputerInputMode {
    const cfg = this.deps.getConfig();
    if (requested === "drive" && cfg.allowDrive) return "drive";
    if (requested === "guide" || requested === "dry-run" || requested === "background") return requested;
    return cfg.allowDrive ? "drive" : (cfg.inputMode ?? "background");
  }

  async setEnabled(enabled: boolean): Promise<SkyDiveCallState> {
    if (this.disposed) return this.getState();
    this.enabled = enabled;
    if (!enabled) {
      this.activeGoalAbort?.abort();
      this.activeGoalAbort = null;
      this.stopPump();
      this.lastHash = "";
      this.setState({ enabled: false, status: "off", fps: 0, error: undefined });
      return this.getState();
    }
    this.displayBounds = await this.getDisplayBounds().catch(() => DEFAULT_DISPLAY);
    this.setState({ enabled: true, status: "watching", fps: 2, error: undefined });
    void this.axClient.overlay({ action: "status", text: "Glide активен", seconds: 2.0 }).catch(() => undefined);
    void this.pumpOnce();
    this.scheduleNextPump();
    return this.getState();
  }

  requestImmediateFrame(): void {
    if (!this.isEnabled) return;
    this.lastHash = "";
    this.stopPump();
    this.pumpTimer = setTimeout(() => {
      if (!this.isEnabled) return;
      void this.pumpOnce().finally(() => this.scheduleNextPump());
    }, 70);
  }

  private stopPump(): void {
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = undefined;
    }
  }

  private scheduleNextPump(): void {
    this.stopPump();
    if (!this.isEnabled) return;
    this.pumpTimer = setTimeout(() => {
      if (!this.isEnabled) return;
      void this.pumpOnce().finally(() => this.scheduleNextPump());
    }, this.cadenceMs);
  }

  async pumpOnce(): Promise<boolean> {
    if (!this.isEnabled || this.pumping) return false;
    this.pumping = true;
    const myEpoch = this.cancelEpoch;
    try {
      const excluded = this.excludedAppsList();
      let buf: Buffer | null = null;
      let frontmostApp: string | undefined;

      // Fast path: in-process ScreenCaptureKit capture inside chorux-ax-helper (~35-55ms).
      if (this.axClient.capture) {
        const shot = await this.axClient.capture({ maxEdge: 1024, quality: 0.58 }, AbortSignal.timeout(1_800)).catch(() => null);
        if (!this.isEnabled || myEpoch !== this.cancelEpoch) return false;
        if (shot?.jpegBase64) {
          frontmostApp = shot.frontmostApp;
          if (frontmostApp && this.gate.isExcludedApp(frontmostApp, excluded)) {
            if (this.state.status !== "paused_privacy" || this.state.frontmostApp !== frontmostApp) {
              this.setState({ status: "paused_privacy", frontmostApp, fps: 0 });
            }
            return false;
          }
          if (shot.widthPt > 0 && shot.heightPt > 0) {
            this.displayBounds = { widthPt: shot.widthPt, heightPt: shot.heightPt, scale: this.displayBounds.scale ?? 2 };
          }
          buf = Buffer.from(shot.jpegBase64, "base64");
        }
      }

      if (!buf) {
        const caps = await this.axClient.capabilities(AbortSignal.timeout(1_200)).catch(() => null);
        if (!this.isEnabled || myEpoch !== this.cancelEpoch) return false;
        frontmostApp = caps?.frontmostApp;
        if (frontmostApp && this.gate.isExcludedApp(frontmostApp, excluded)) {
          if (this.state.status !== "paused_privacy" || this.state.frontmostApp !== frontmostApp) {
            this.setState({ status: "paused_privacy", frontmostApp, fps: 0 });
          }
          return false;
        }
        buf = await this.captureFrame(this.displayBounds);
      }

      if (!this.isEnabled || myEpoch !== this.cancelEpoch) return false;
      if (!buf || buf.length === 0) {
        this.setState({ status: "error", frontmostApp, error: "Не удалось снять кадр экрана" });
        return false;
      }
      const hash = sha256(buf).slice(0, 16);
      const t = this.nowMs();
      const unchanged = hash === this.lastHash && t - this.lastSentAt < this.heartbeatMs;
      if (unchanged) {
        if (this.state.status === "paused_privacy" || this.state.frontmostApp !== frontmostApp) {
          this.setState({ status: "watching", frontmostApp, fps: 2, error: undefined });
        }
        return false;
      }

      this.lastHash = hash;
      this.lastSentAt = t;
      this.deps.onFrame({
        jpegBase64: buf.toString("base64"),
        widthPt: this.displayBounds.widthPt,
        heightPt: this.displayBounds.heightPt,
        frontmostApp,
      });
      if (this.state.status !== "acting") {
        this.setState({ status: "watching", frontmostApp, fps: 2, error: undefined });
      }
      return true;
    } catch (err) {
      if (this.isEnabled) {
        this.setState({ status: "error", error: err instanceof Error ? err.message : String(err) });
      }
      return false;
    } finally {
      this.pumping = false;
    }
  }

  private async resolveBrowserApp(): Promise<string> {
    if (this.axClient.listWindows) {
      try {
        const res = await this.axClient.listWindows({}, AbortSignal.timeout(800));
        const owners = new Set(res.windows.map((w) => w.owner.toLowerCase()));
        for (const candidate of BROWSER_PREFERENCE) {
          if (owners.has(candidate.toLowerCase())) return candidate;
        }
      } catch { /* fall back */ }
    }
    return "Google Chrome";
  }

  /**
   * Tier-0 zero-LLM speculative reflex fired directly from live speech transcript.
   */
  async tryInstantUtterance(text: string): Promise<{
    matched: boolean;
    stopped?: boolean;
    executed?: boolean;
    command?: string;
    label?: string;
    reason?: string;
  }> {
    if (!this.isEnabled) return { matched: false };
    const clean = text.trim();
    if (!clean) return { matched: false };

    if (isVoiceStopCommand(clean)) {
      await this.emergencyStop("voice_stop");
      return { matched: true, stopped: true, executed: true, label: "Glide остановлен" };
    }

    const t = this.nowMs();
    const rawIntent = matchInstantFromSpeech(clean, { lastScroll: this.lastScroll, nowMs: t });
    if (!rawIntent) return { matched: false };

    const intent = rawIntent.kind === "open" && rawIntent.text === "__browser__"
      ? { ...rawIntent, text: await this.resolveBrowserApp() }
      : rawIntent;

    const lines = instantToCommandLines(intent, {
      x: Math.round(this.displayBounds.widthPt / 2),
      y: Math.round(this.displayBounds.heightPt / 2),
    });
    const cmdLine = lines[0];
    if (!cmdLine) return { matched: false };

    const dedupeKey = cmdLine.toLowerCase();
    const prevAt = this.recentInstant.get(dedupeKey);
    if (prevAt !== undefined && t - prevAt < this.dedupeWindowMs) {
      return { matched: true, executed: false, command: cmdLine, reason: "deduped" };
    }
    this.recentInstant.set(dedupeKey, t);
    // Prune stale dedupe entries.
    for (const [k, at] of this.recentInstant) {
      if (t - at > this.dedupeWindowMs * 4) this.recentInstant.delete(k);
    }

    const parsed = parseCommandLine(cmdLine);
    if ("error" in parsed) {
      return { matched: true, executed: false, command: cmdLine, reason: parsed.error };
    }

    const excluded = this.excludedAppsList();
    const caps = await this.axClient.capabilities(AbortSignal.timeout(1_000)).catch(() => null);
    if (caps?.frontmostApp && this.gate.isExcludedApp(caps.frontmostApp, excluded)) {
      this.setState({ status: "paused_privacy", frontmostApp: caps.frontmostApp });
      return { matched: true, executed: false, command: cmdLine, reason: "privacy_excluded" };
    }

    const mode = this.resolveMode();
    const verdict = this.gate.evaluate(parsed, {
      mode,
      confirmations: true,
      targetApp: caps?.frontmostApp,
      excludedApps: excluded,
    });
    if (verdict.action !== "allow") {
      return { matched: true, executed: false, command: cmdLine, reason: verdict.reason };
    }

    const start = this.nowMs();
    const myEpoch = this.cancelEpoch;
    const label = intent.label ?? summarizeAction(parsed.verb, cmdLine);
    this.setState({ status: "acting", frontmostApp: caps?.frontmostApp });
    try {
      await this.axClient.perform({
        mode,
        allowDrive: this.deps.getConfig().allowDrive,
        command: cmdLine,
        label,
        excludedApps: excluded,
      }, AbortSignal.timeout(2_500));
      if (myEpoch !== this.cancelEpoch) {
        return { matched: true, executed: false, command: cmdLine, reason: "cancelled" };
      }
      if (intent.kind === "scroll") {
        this.lastScroll = { atMs: start, dx: intent.dx ?? 0, dy: intent.dy ?? 0 };
      } else if (intent.kind === "repeat" && this.lastScroll) {
        this.lastScroll = { ...this.lastScroll, atMs: start };
      }
      const elapsed = Math.max(1, this.nowMs() - start);
      this.setState({ status: "watching", lastAction: label, lastActionMs: elapsed, error: undefined });
      this.deps.onTrace?.({ ts: this.nowMs(), kind: "instant", command: cmdLine, label, ms: elapsed });
      this.requestImmediateFrame();
      return { matched: true, executed: true, command: cmdLine, label };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState({ status: "watching", error: msg });
      return { matched: true, executed: false, command: cmdLine, reason: msg };
    }
  }

  /**
   * Tier-1 batched execution of visual/AX commands from Gemini Live / OpenAI Realtime.
   */
  async runCommandBatch(params: {
    commands: string[];
    coordSpace?: SkyDiveCoordSpace;
    app?: string;
    label?: string;
    mode?: ComputerInputMode;
  }): Promise<{
    ok: boolean;
    aborted?: boolean;
    executed: Array<{ command: string; via: string; ms: number }>;
    blocked: Array<{ command: string; action: "confirm" | "deny" | "error"; reason: string }>;
  }> {
    if (!this.isEnabled) {
      return {
        ok: false,
        executed: [],
        blocked: [{ command: "", action: "deny", reason: "Glide is currently turned off. Ask the user to enable Glide in the call bar." }],
      };
    }

    const list = params.commands.map((c) => c.trim()).filter(Boolean).slice(0, MAX_BATCH_COMMANDS);
    if (list.length === 0) {
      return { ok: false, executed: [], blocked: [{ command: "", action: "error", reason: "No commands provided." }] };
    }

    const coordSpace: SkyDiveCoordSpace = params.coordSpace === "points" ? "points" : "norm1000";
    const mode = this.resolveMode(params.mode);
    const excluded = this.excludedAppsList();
    const myEpoch = this.cancelEpoch;
    const executed: Array<{ command: string; via: string; ms: number }> = [];
    const blocked: Array<{ command: string; action: "confirm" | "deny" | "error"; reason: string }> = [];

    if (params.app && this.gate.isExcludedApp(params.app, excluded)) {
      this.setState({ status: "paused_privacy", frontmostApp: params.app });
      return {
        ok: false,
        executed,
        blocked: [{ command: params.app, action: "deny", reason: `App '${params.app}' is excluded by privacy policy` }],
      };
    }

    this.setState({ status: "acting", ...(params.app ? { frontmostApp: params.app } : {}) });

    for (let idx = 0; idx < list.length; idx++) {
      const raw = list[idx];
      if (!this.isEnabled || myEpoch !== this.cancelEpoch) {
        return { ok: false, aborted: true, executed, blocked };
      }
      const normalized = normalizeGlideCommand(raw, coordSpace, this.displayBounds);
      const parsed = parseCommandLine(normalized);
      if ("error" in parsed) {
        blocked.push({ command: normalized, action: "error", reason: parsed.error });
        continue;
      }
      const verdict = this.gate.evaluate(parsed, {
        mode,
        confirmations: true,
        targetApp: parsed.verb === "open" ? undefined : params.app,
        excludedApps: excluded,
      });
      if (verdict.action !== "allow") {
        blocked.push({ command: normalized, action: verdict.action, reason: verdict.reason });
        continue;
      }
      const start = this.nowMs();
      const stepLabel = idx === 0 && params.label?.trim()
        ? params.label.trim().slice(0, 28)
        : summarizeAction(parsed.verb, normalized);
      try {
        const res = await this.axClient.perform({
          mode,
          allowDrive: this.deps.getConfig().allowDrive,
          app: parsed.verb === "open" ? undefined : params.app,
          command: normalized,
          label: stepLabel,
          excludedApps: excluded,
        }, AbortSignal.timeout(4_000));
        const ms = Math.max(1, this.nowMs() - start);
        executed.push({ command: normalized, via: res.via, ms });
        this.deps.onTrace?.({ ts: this.nowMs(), kind: "batch", command: normalized, label: stepLabel, via: res.via, ms });
        this.setState({
          lastAction: stepLabel,
          lastActionMs: ms,
          error: undefined,
        });
      } catch (err) {
        blocked.push({
          command: normalized,
          action: "error",
          reason: err instanceof Error ? err.message : String(err),
        });
        break;
      }
    }

    if (this.isEnabled && myEpoch === this.cancelEpoch) {
      this.setState({ status: "watching" });
      if (executed.length > 0) this.requestImmediateFrame();
    }
    return { ok: blocked.length === 0 && executed.length > 0, executed, blocked };
  }

  async inspectScreen(params: { app?: string; limit?: number } = {}): Promise<{
    ok: boolean;
    appName?: string;
    elements: Array<{ handle: string; role: string; title: string; centerNorm: [number, number]; enabled: boolean; actionable: boolean }>;
    error?: string;
  }> {
    if (!this.isEnabled) {
      return { ok: false, elements: [], error: "Glide is turned off." };
    }
    const excluded = this.excludedAppsList();
    if (params.app && this.gate.isExcludedApp(params.app, excluded)) {
      this.setState({ status: "paused_privacy", frontmostApp: params.app });
      return { ok: false, elements: [], error: `App '${params.app}' is excluded by privacy policy.` };
    }
    try {
      const obs = await this.axClient.observe({
        app: params.app,
        limit: Math.min(80, Math.max(10, params.limit ?? 40)),
        excludedApps: excluded,
      }, AbortSignal.timeout(4_000));
      const w = this.displayBounds.widthPt || 1710;
      const h = this.displayBounds.heightPt || 1112;
      const elements = obs.elements.map((el) => {
        const [fx, fy, fw, fh] = el.frame;
        const cx = Math.round(clampNorm(((fx + fw / 2) / w) * 1000));
        const cy = Math.round(clampNorm(((fy + fh / 2) / h) * 1000));
        return {
          handle: el.handle,
          role: el.role,
          title: (el.title || el.label || el.identifier || "").slice(0, 64),
          centerNorm: [cx, cy] as [number, number],
          enabled: el.enabled,
          actionable: el.actionable,
        };
      });
      this.setState({ frontmostApp: obs.appName, lastAction: "Инспекция экрана", error: undefined });
      return { ok: true, appName: obs.appName, elements };
    } catch (err) {
      return { ok: false, elements: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  async annotate(params: {
    action: "point" | "circle" | "arrow" | "highlight" | "status" | "clear" | "hide";
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    x2?: number;
    y2?: number;
    text?: string;
    coordSpace?: SkyDiveCoordSpace;
    seconds?: number;
  }): Promise<{ ok: boolean; error?: string }> {
    const coordSpace: SkyDiveCoordSpace = params.coordSpace === "points" ? "points" : "norm1000";
    try {
      await this.axClient.overlay({
        action: params.action,
        text: params.text,
        ...(params.x !== undefined ? { x: mapX(params.x, coordSpace, this.displayBounds) } : {}),
        ...(params.y !== undefined ? { y: mapY(params.y, coordSpace, this.displayBounds) } : {}),
        ...(params.width !== undefined ? { width: mapX(params.width, coordSpace, this.displayBounds) } : {}),
        ...(params.height !== undefined ? { height: mapY(params.height, coordSpace, this.displayBounds) } : {}),
        ...(params.x2 !== undefined ? { x2: mapX(params.x2, coordSpace, this.displayBounds) } : {}),
        ...(params.y2 !== undefined ? { y2: mapY(params.y2, coordSpace, this.displayBounds) } : {}),
        seconds: params.seconds ?? 2.5,
      }, AbortSignal.timeout(2_500));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Autonomous closed-loop visual + AX goal execution (runs async so voice stays live).
   */
  startGoal(params: {
    goal: string;
    targetText?: string;
    app?: string;
    mode?: "quick" | "mission";
    maxSteps?: number;
  }): { started: boolean; error?: string } {
    if (!this.isEnabled) {
      return { started: false, error: "Glide is currently turned off. Ask the user to enable Glide in the call bar." };
    }
    const planner = this.deps.resolveVisionPlanner?.() ?? null;
    if (!planner) {
      return { started: false, error: "No vision planner configured." };
    }
    this.activeGoalAbort?.abort();
    const ac = new AbortController();
    this.activeGoalAbort = ac;
    this.setState({ status: "acting", lastAction: params.goal.slice(0, 26), error: undefined });

    const agent = new GlideGoalAgent({
      axClient: this.axClient,
      captureFrame: this.captureFrame,
      getConfig: this.deps.getConfig,
      getDisplayBounds: this.getDisplayBounds,
      planner,
      onFrame: (f) => this.deps.onFrame(f),
      onStep: (step) => {
        this.deps.onTrace?.({
          ts: this.nowMs(),
          kind: "goal_step",
          goal: params.goal.slice(0, 80),
          step: step.step,
          action: step.action,
          label: step.label,
          command: step.command,
          x: step.x,
          y: step.y,
          changed: step.changed,
          url: step.url,
          model: step.modelUsed,
          ms: step.latencyMs,
          ...(step.note ? { note: step.note } : {}),
        });
        if (this.activeGoalAbort === ac && this.isEnabled) {
          const prog = params.mode === "mission" ? `${step.label} · шаг ${step.step}` : step.label;
          this.setState({ status: "acting", lastAction: prog.slice(0, 32) });
        }
      },
      nowMs: this.nowMs,
    });

    void agent.run({
      goal: params.goal,
      targetText: params.targetText,
      app: params.app,
      mode: params.mode,
      maxSteps: params.maxSteps,
      signal: ac.signal,
    }).then((result) => {
      if (this.activeGoalAbort === ac) this.activeGoalAbort = null;
      this.deps.onTrace?.({
        ts: this.nowMs(),
        kind: "goal_end",
        goal: params.goal.slice(0, 80),
        status: result.status,
        steps: result.steps.length,
        model: result.modelUsed,
        totalMs: result.totalMs,
      });
      if (this.isEnabled && !ac.signal.aborted) {
        this.setState({
          status: result.status === "privacy_excluded" ? "paused_privacy" : "watching",
          lastAction: result.status === "done"
            ? "Готово"
            : result.status === "need_user"
              ? "Жду тебя"
              : result.status === "stuck"
                ? "Не вышло"
                : undefined,
        });
        this.requestImmediateFrame();
        this.deps.onGoalSettled?.(result);
      }
    }).catch((err) => {
      if (this.activeGoalAbort === ac) this.activeGoalAbort = null;
      if (this.isEnabled && !ac.signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        this.setState({ status: "watching", error: msg });
        this.deps.onGoalSettled?.({ status: "stuck", goal: params.goal, answer: msg, steps: [] });
      }
    });

    return { started: true };
  }

  async emergencyStop(reason = "manual_stop"): Promise<SkyDiveCallState> {
    this.cancelEpoch += 1;
    this.activeGoalAbort?.abort();
    this.activeGoalAbort = null;
    this.stopPump();
    this.enabled = false;
    await this.axClient.cancel(reason).catch(() => undefined);
    await this.axClient.overlay({ action: "clear" }).catch(() => undefined);
    this.setState({ enabled: false, status: "stopped", lastAction: "Остановлено", fps: 0, error: undefined });
    return this.getState();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelEpoch += 1;
    this.activeGoalAbort?.abort();
    this.activeGoalAbort = null;
    this.enabled = false;
    this.stopPump();
  }
}
