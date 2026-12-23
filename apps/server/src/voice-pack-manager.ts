import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type VoicePackLifecycleState =
  | "not_installed"
  | "installed"
  | "installing"
  | "starting"
  | "warming"
  | "ready"
  | "error";

export interface VoicePackHealth {
  protocol: number;
  version: string;
  state: "idle" | "warming" | "ready" | "error";
  error?: string | null;
  mock?: boolean;
  profile: string;
  label?: string;
  stt?: { engine: string; model: string; languages: string[]; warm: boolean; error?: string | null };
  tts?: {
    engine: string;
    model: string;
    speaker: string;
    sampleRate: number;
    streaming: boolean;
    streamingInterval?: number;
    instruct: boolean;
    warm: boolean;
    error?: string | null;
  };
  cuesReady?: boolean;
  activeGeneration?: number | null;
}

export interface VoicePackStatus {
  state: VoicePackLifecycleState;
  installed: boolean;
  running: boolean;
  ready: boolean;
  url: string;
  port: number;
  packDir: string | null;
  profile: string;
  version: string | null;
  downloadSizeMb: number;
  error: string | null;
  health: VoicePackHealth | null;
}

export interface VoicePackManagerOptions {
  port?: number;
  host?: string;
  defaultProfile?: string;
  packDir?: string;
  repoRoot?: string;
  fetchImpl?: typeof fetch;
}

interface PackManifest {
  version?: string;
  protocol?: number;
  defaultProfile?: string;
  profiles?: Array<{ id: string; downloadSizeMb?: number }>;
}

const DEFAULT_PORT = 4328;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PROFILE = "dot-warm";

function resolveUvBinary(): string | null {
  const which = Bun.which("uv");
  if (which) return which;
  const fallbacks = [
    join(homedir(), ".local", "bin", "uv"),
    "/opt/homebrew/bin/uv",
    "/usr/local/bin/uv",
  ];
  for (const p of fallbacks) {
    if (existsSync(p)) return p;
  }
  return null;
}

export class VoicePackManager {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  private readonly explicitPackDir?: string;
  private readonly repoRoot?: string;
  private readonly fetchImpl: typeof fetch;
  private profile: string;
  private token: string | null = null;
  private child: ChildProcess | null = null;
  private installing = false;
  private starting = false;
  private lastError: string | null = null;

  constructor(opts: VoicePackManagerOptions = {}) {
    this.host = opts.host ?? DEFAULT_HOST;
    this.port = opts.port ?? Number(process.env.CHORUX_VOICE_PACK_PORT || DEFAULT_PORT);
    this.url = `http://${this.host}:${this.port}`;
    this.profile = opts.defaultProfile ?? DEFAULT_PROFILE;
    this.explicitPackDir = opts.packDir ?? process.env.CHORUX_VOICE_PACK_DIR;
    this.repoRoot = opts.repoRoot;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  getAuthToken(): string | null {
    return this.token ?? (process.env.CHORUX_VOICE_TOKEN?.trim() || null);
  }

  findPackDir(): string | null {
    const candidates: string[] = [];
    if (this.explicitPackDir) candidates.push(resolve(this.explicitPackDir));
    candidates.push(resolve(process.cwd(), "..", "chorux-voice-pack"));
    if (this.repoRoot) candidates.push(resolve(this.repoRoot, "..", "chorux-voice-pack"));
    candidates.push(join(homedir(), "Documents", "Chorux", "chorux-voice-pack"));
    candidates.push(join(homedir(), "Library", "Application Support", "Chorux", "voice-pack", "repo"));

    for (const dir of candidates) {
      if (existsSync(join(dir, "manifest.json")) && existsSync(join(dir, "pyproject.toml"))) {
        return dir;
      }
    }
    return null;
  }

  private readManifest(packDir: string | null): PackManifest | null {
    if (!packDir) return null;
    try {
      const p = join(packDir, "manifest.json");
      if (!existsSync(p)) return null;
      return JSON.parse(readFileSync(p, "utf8")) as PackManifest;
    } catch {
      return null;
    }
  }

  private isVenvReady(packDir: string | null): boolean {
    if (!packDir) return false;
    return existsSync(join(packDir, ".venv", "bin", "python"));
  }

  async probeHealth(timeoutMs = 450): Promise<VoicePackHealth | null> {
    try {
      const res = await this.fetchImpl(`${this.url}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      return (await res.json()) as VoicePackHealth;
    } catch {
      return null;
    }
  }

  /**
   * Pure local metadata + loopback health probe.
   * NEVER spawns Python, touches HuggingFace, or downloads weights.
   */
  async getStatus(): Promise<VoicePackStatus> {
    const packDir = this.findPackDir();
    const manifest = this.readManifest(packDir);
    const installed = Boolean(packDir && this.isVenvReady(packDir));
    const profileMeta = manifest?.profiles?.find((p) => p.id === this.profile) ?? manifest?.profiles?.[0];
    const health = await this.probeHealth(400);

    let state: VoicePackLifecycleState;
    if (this.installing) {
      state = "installing";
    } else if (health) {
      if (health.state === "ready") state = "ready";
      else if (health.state === "warming") state = "warming";
      else if (health.state === "error") state = "error";
      else state = "starting";
    } else if (this.starting) {
      state = "starting";
    } else if (this.lastError && installed) {
      state = "error";
    } else if (installed) {
      state = "installed";
    } else {
      state = "not_installed";
    }

    return {
      state,
      installed,
      running: Boolean(health),
      ready: Boolean(health && health.state === "ready"),
      url: this.url,
      port: this.port,
      packDir,
      profile: health?.profile ?? this.profile,
      version: health?.version ?? manifest?.version ?? null,
      downloadSizeMb: profileMeta?.downloadSizeMb ?? 2400,
      error: health?.error ?? this.lastError,
      health,
    };
  }

  async install(): Promise<VoicePackStatus> {
    if (this.installing) return this.getStatus();
    const packDir = this.findPackDir();
    if (!packDir) {
      this.lastError = "Не найдена папка chorux-voice-pack (ожидается ../chorux-voice-pack или ~/Library/Application Support/Chorux/voice-pack/repo).";
      return this.getStatus();
    }
    const uv = resolveUvBinary();
    if (!uv) {
      this.lastError = "Не найден uv. Установи uv (https://docs.astral.sh/uv/) и повтори.";
      return this.getStatus();
    }

    this.installing = true;
    this.lastError = null;
    try {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        const proc = spawn(uv, ["sync"], {
          cwd: packDir,
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env },
        });
        let stderr = "";
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-1500);
        });
        proc.on("error", rejectPromise);
        proc.on("close", (code) => {
          if (code === 0) resolvePromise();
          else rejectPromise(new Error(`uv sync exited with code ${code}: ${stderr.trim()}`));
        });
      });
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.installing = false;
    }
    return this.getStatus();
  }

  async start(opts?: { profile?: string }): Promise<VoicePackStatus> {
    if (opts?.profile) this.profile = opts.profile;
    const already = await this.probeHealth(400);
    if (already && already.state !== "error") {
      return this.getStatus();
    }

    const packDir = this.findPackDir();
    if (!packDir || !this.isVenvReady(packDir)) {
      this.lastError = "Local Live Voice Pack ещё не установлен.";
      return this.getStatus();
    }

    const uv = resolveUvBinary();
    const venvPython = join(packDir, ".venv", "bin", "python");
    const cmd = existsSync(venvPython) ? venvPython : uv;
    const args = existsSync(venvPython)
      ? ["-m", "chorux_voice", "--host", this.host, "--port", String(this.port), "--profile", this.profile]
      : ["run", "--project", packDir, "python", "-m", "chorux_voice", "--host", this.host, "--port", String(this.port), "--profile", this.profile];

    if (!cmd) {
      this.lastError = "Не найден Python окружения voice-pack или uv.";
      return this.getStatus();
    }

    this.starting = true;
    this.lastError = null;
    if (!this.token) {
      this.token = process.env.CHORUX_VOICE_TOKEN?.trim() || randomBytes(24).toString("hex");
    }

    try {
      const child = spawn(cmd, args, {
        cwd: packDir,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          CHORUX_VOICE_TOKEN: this.token,
        },
      });
      this.child = child;
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-1200);
      });
      child.on("exit", (code) => {
        if (this.child === child) this.child = null;
        if (code && code !== 0 && !this.lastError) {
          this.lastError = `voice-pack exited (${code}): ${stderr.trim()}`;
        }
      });

      // Wait briefly for loopback /health to come online (model warming continues asynchronously).
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        if (!this.child) break;
        const h = await this.probeHealth(350);
        if (h) break;
        await new Promise((r) => setTimeout(r, 250));
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.starting = false;
    }

    return this.getStatus();
  }

  async stop(): Promise<VoicePackStatus> {
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      await new Promise<void>((resolvePromise) => {
        const timer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch { /* ignore */ }
          resolvePromise();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolvePromise();
        });
        try { child.kill("SIGTERM"); } catch {
          clearTimeout(timer);
          resolvePromise();
        }
      });
    }
    return this.getStatus();
  }
}
