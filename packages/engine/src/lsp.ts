import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { killProcessGroup, registerProcessGroupCleanup, type LspServerStatus } from "@chorux/core";

export type LspLanguage = "typescript" | "python" | "rust" | "go";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: number;
  code?: string | number;
  source?: string;
  message: string;
}

export interface LspLocation {
  uri: string;
  filePath: string;
  range: LspRange;
}

export interface LspSymbol {
  name: string;
  kind: number;
  location?: LspLocation;
  containerName?: string;
}

export interface LspServerOverride {
  command: string;
  args?: string[];
}

export interface LspManagerOptions {
  /** Primary workspace root (defaults to `process.cwd()`). */
  workspaceRoot?: string;
  /** JSON-RPC request timeout in ms (defaults to 5000). */
  requestTimeoutMs?: number;
  /** Default wait time for `publishDiagnostics` after document sync in ms (defaults to 500). */
  diagnosticsWaitMs?: number;
  /** Optional server command overrides per language (primarily for custom toolchains or tests). */
  servers?: Partial<Record<LspLanguage, LspServerOverride>>;
  /** Optional environment overrides used when locating binaries and spawning servers. */
  env?: Record<string, string | undefined>;
}

interface ResolvedBinary {
  executable: string;
  args: string[];
  displayCommand: string;
}

interface PendingRpc {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface DocState {
  version: number;
  content: string;
  lastSyncSeq: number;
}

interface DiagWaiter {
  targetSeq: number;
  resolve(): void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_DIAGNOSTICS_WAIT_MS = 500;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;

const LANGUAGES: readonly LspLanguage[] = ["typescript", "python", "rust", "go"];

const EXT_TO_LANGUAGE: Record<string, { language: LspLanguage; languageId: string }> = {
  ".ts": { language: "typescript", languageId: "typescript" },
  ".tsx": { language: "typescript", languageId: "typescriptreact" },
  ".js": { language: "typescript", languageId: "javascript" },
  ".jsx": { language: "typescript", languageId: "javascriptreact" },
  ".mjs": { language: "typescript", languageId: "javascript" },
  ".cjs": { language: "typescript", languageId: "javascript" },
  ".mts": { language: "typescript", languageId: "typescript" },
  ".cts": { language: "typescript", languageId: "typescript" },
  ".py": { language: "python", languageId: "python" },
  ".pyi": { language: "python", languageId: "python" },
  ".rs": { language: "rust", languageId: "rust" },
  ".go": { language: "go", languageId: "go" },
};

const WORKSPACE_MARKERS: Record<LspLanguage, readonly string[]> = {
  typescript: ["tsconfig.json", "jsconfig.json", "package.json", ".git"],
  python: ["pyproject.toml", "pyrightconfig.json", "setup.py", "requirements.txt", ".git"],
  rust: ["Cargo.toml", ".git"],
  go: ["go.mod", ".git"],
};

const DEFAULT_DISPLAY_COMMAND: Record<LspLanguage, string> = {
  typescript: "typescript-language-server --stdio",
  python: "pyright-langserver --stdio",
  rust: "rust-analyzer",
  go: "gopls",
};

function isExecutableFile(candidate: string): boolean {
  try {
    if (!existsSync(candidate)) return false;
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(name: string, pathValue: string | undefined): string | null {
  if (!pathValue) return null;
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = join(dir, name + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function findUpBinary(startDir: string, relSegments: readonly string[]): string | null {
  let dir = resolve(startDir);
  while (true) {
    const candidate = join(dir, ...relSegments);
    if (isExecutableFile(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function withinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function canonicalPath(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    try {
      return join(realpathSync(parent), basename(abs));
    } catch {
      return abs;
    }
  }
}

function pathToCanonicalUri(filePath: string): string {
  return pathToFileURL(canonicalPath(filePath)).toString();
}

function normalizeUri(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  try {
    return pathToCanonicalUri(fileURLToPath(uri));
  } catch {
    return uri;
  }
}

function uriToFilePath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  try {
    return fileURLToPath(uri);
  } catch {
    return uri;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parsePosition(value: unknown): LspPosition | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.line !== "number" || typeof value.character !== "number") return null;
  return { line: value.line, character: value.character };
}

function parseRange(value: unknown): LspRange | null {
  if (!isPlainObject(value)) return null;
  const start = parsePosition(value.start);
  const end = parsePosition(value.end);
  if (!start || !end) return null;
  return { start, end };
}

function parseLocation(value: unknown): LspLocation | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.uri === "string") {
    const range = parseRange(value.range);
    if (!range) return null;
    return { uri: value.uri, filePath: uriToFilePath(value.uri), range };
  }
  if (typeof value.targetUri === "string") {
    const range = parseRange(value.targetSelectionRange) ?? parseRange(value.targetRange);
    if (!range) return null;
    return { uri: value.targetUri, filePath: uriToFilePath(value.targetUri), range };
  }
  return null;
}

function normalizeLocations(result: unknown): LspLocation[] {
  if (!result) return [];
  const items = Array.isArray(result) ? result : [result];
  const out: LspLocation[] = [];
  for (const item of items) {
    const loc = parseLocation(item);
    if (loc) out.push(loc);
  }
  return out;
}

function formatHoverContents(contents: unknown): string | null {
  if (!contents) return null;
  if (typeof contents === "string") return contents.trim() || null;
  if (Array.isArray(contents)) {
    const parts = contents
      .map((item) => formatHoverContents(item))
      .filter((part): part is string => Boolean(part));
    return parts.length ? parts.join("\n\n") : null;
  }
  if (isPlainObject(contents)) {
    if (typeof contents.value === "string") {
      if (typeof contents.language === "string" && contents.language) {
        return `\`\`\`${contents.language}\n${contents.value}\n\`\`\``;
      }
      return contents.value.trim() || null;
    }
  }
  return null;
}

function normalizeSymbols(result: unknown, docUri?: string): LspSymbol[] {
  if (!Array.isArray(result)) return [];
  const out: LspSymbol[] = [];

  const visit = (item: unknown, parentName?: string) => {
    if (!isPlainObject(item) || typeof item.name !== "string" || typeof item.kind !== "number") return;
    let location = parseLocation(item.location);
    if (!location && docUri) {
      const range = parseRange(item.selectionRange) ?? parseRange(item.range);
      if (range) location = { uri: docUri, filePath: uriToFilePath(docUri), range };
    }
    const containerName = typeof item.containerName === "string" ? item.containerName : parentName;
    out.push({
      name: item.name,
      kind: item.kind,
      ...(location ? { location } : {}),
      ...(containerName ? { containerName } : {}),
    });
    if (Array.isArray(item.children)) {
      for (const child of item.children) visit(child, item.name);
    }
  };

  for (const entry of result) visit(entry);
  return out;
}

function parseDiagnostics(value: unknown): LspDiagnostic[] {
  if (!Array.isArray(value)) return [];
  const out: LspDiagnostic[] = [];
  for (const item of value) {
    if (!isPlainObject(item) || typeof item.message !== "string") continue;
    const range = parseRange(item.range);
    if (!range) continue;
    out.push({
      range,
      ...(typeof item.severity === "number" ? { severity: item.severity } : {}),
      ...(typeof item.code === "string" || typeof item.code === "number" ? { code: item.code } : {}),
      ...(typeof item.source === "string" ? { source: item.source } : {}),
      message: item.message,
    });
  }
  return out;
}

/** Single (workspaceRoot, language) stdio LSP client using Content-Length JSON-RPC 2.0 framing. */
class LspClient {
  private proc?: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private unregisterCleanup?: () => void;
  private initPromise?: Promise<boolean>;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly docs = new Map<string, DocState>();
  private readonly diagnosticsByUri = new Map<string, LspDiagnostic[]>();
  private readonly diagSeqByUri = new Map<string, number>();
  private readonly diagWaiters = new Map<string, Set<DiagWaiter>>();
  private nextId = 1;
  private initialized = false;
  private disposed = false;
  private stderrBuf = "";
  lastError?: string;

  constructor(
    readonly language: LspLanguage,
    readonly root: string,
    readonly binary: ResolvedBinary,
    private readonly requestTimeoutMs: number,
    private readonly env: Record<string, string>,
  ) {}

  get isRunning(): boolean {
    return Boolean(!this.disposed && this.initialized && this.proc && this.proc.exitCode === null);
  }

  getDiagSeq(uriKey: string): number {
    return this.diagSeqByUri.get(uriKey) ?? 0;
  }

  getDiagnostics(uriKey: string): LspDiagnostic[] {
    return this.diagnosticsByUri.get(uriKey) ?? [];
  }

  cachedDiagnosticsEntries(): Array<{ uri: string; diagnostics: LspDiagnostic[] }> {
    return [...this.diagnosticsByUri.entries()].map(([uri, diagnostics]) => ({ uri, diagnostics }));
  }

  hasDoc(uriKey: string): boolean {
    return this.docs.has(uriKey);
  }

  getDoc(uriKey: string): DocState | undefined {
    return this.docs.get(uriKey);
  }

  async ensureInitialized(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.isRunning) return true;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this.startAndInitialize().finally(() => {
      if (!this.initialized) this.initPromise = undefined;
    });
    return this.initPromise;
  }

  private async startAndInitialize(): Promise<boolean> {
    this.lastError = undefined;
    try {
      this.proc = Bun.spawn([this.binary.executable, ...this.binary.args], {
        cwd: this.root,
        env: this.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: process.platform !== "win32",
      });
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      return false;
    }

    const proc = this.proc;
    this.unregisterCleanup?.();
    this.unregisterCleanup = registerProcessGroupCleanup(proc.pid);
    void this.readStdout(proc);
    void this.readStderr(proc);
    void proc.exited.then((code) => {
      this.unregisterCleanup?.();
      this.unregisterCleanup = undefined;
      if (!this.disposed && code !== 0) {
        const tail = this.stderrBuf.trim();
        this.lastError = tail ? `LSP exited (${code}): ${tail}` : `LSP exited with code ${code}`;
      }
      this.initialized = false;
      this.rejectAllPending(new Error(this.lastError ?? `LSP server closed (code ${code})`));
      this.flushAllDiagWaiters();
    });

    const rootUri = pathToCanonicalUri(this.root);
    try {
      await this.rawRequest("initialize", {
        processId: process.pid,
        clientInfo: { name: "chorux", version: "0.1.0" },
        rootPath: this.root,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: basename(this.root) || this.root }],
        capabilities: {
          workspace: {
            workspaceFolders: true,
            configuration: true,
          },
          textDocument: {
            synchronization: {
              dynamicRegistration: false,
              willSave: false,
              willSaveWaitUntil: false,
              didSave: true,
            },
            hover: {
              dynamicRegistration: false,
              contentFormat: ["markdown", "plaintext"],
            },
            definition: {
              dynamicRegistration: false,
              linkSupport: true,
            },
            references: {
              dynamicRegistration: false,
            },
            documentSymbol: {
              dynamicRegistration: false,
              hierarchicalDocumentSymbolSupport: true,
            },
            publishDiagnostics: {
              relatedInformation: true,
              versionSupport: true,
            },
          },
        },
      });
      if (this.disposed || proc.exitCode !== null) return false;
      this.sendNotification("initialized", {});
      this.initialized = true;
      return true;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.killProcess();
      return false;
    }
  }

  async syncDocument(uriKey: string, languageId: string, content: string): Promise<void> {
    if (!(await this.ensureInitialized())) return;
    const prev = this.docs.get(uriKey);
    const seqBefore = this.getDiagSeq(uriKey);
    if (!prev) {
      const state: DocState = { version: 1, content, lastSyncSeq: seqBefore };
      this.docs.set(uriKey, state);
      this.sendNotification("textDocument/didOpen", {
        textDocument: { uri: uriKey, languageId, version: 1, text: content },
      });
      return;
    }

    const nextVersion = prev.version + 1;
    if (content !== prev.content) {
      this.diagnosticsByUri.delete(uriKey);
    }
    prev.version = nextVersion;
    prev.content = content;
    prev.lastSyncSeq = seqBefore;
    this.sendNotification("textDocument/didChange", {
      textDocument: { uri: uriKey, version: nextVersion },
      contentChanges: [{ text: content }],
    });
  }

  async waitForDiagnosticsSince(uriKey: string, sinceSeq: number, waitMs: number): Promise<LspDiagnostic[]> {
    if (this.getDiagSeq(uriKey) > sinceSeq || waitMs <= 0 || this.disposed) {
      return this.getDiagnostics(uriKey);
    }
    const targetSeq = sinceSeq + 1;
    await new Promise<void>((resolveWait) => {
      let waiters = this.diagWaiters.get(uriKey);
      if (!waiters) {
        waiters = new Set();
        this.diagWaiters.set(uriKey, waiters);
      }
      const waiter: DiagWaiter = {
        targetSeq,
        resolve: () => {
          clearTimeout(waiter.timer);
          waiters?.delete(waiter);
          if (waiters && waiters.size === 0) this.diagWaiters.delete(uriKey);
          resolveWait();
        },
        timer: setTimeout(() => {
          waiters?.delete(waiter);
          if (waiters && waiters.size === 0) this.diagWaiters.delete(uriKey);
          resolveWait();
        }, waitMs),
      };
      waiters.add(waiter);
    });
    return this.getDiagnostics(uriKey);
  }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (!(await this.ensureInitialized())) {
      throw new Error(this.lastError ?? `LSP server for ${this.language} is not running`);
    }
    return this.rawRequest<T>(method, params);
  }

  private rawRequest<T = unknown>(method: string, params?: unknown): Promise<T> {
    const proc = this.proc;
    if (this.disposed || !proc || proc.exitCode !== null) {
      return Promise.reject(new Error(`LSP server for ${this.language} is not running`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`LSP request "${method}" timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolveReq(value as T),
        reject: rejectReq,
        timer,
      });

      try {
        this.writeFrame({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectReq(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private sendNotification(method: string, params?: unknown): void {
    const proc = this.proc;
    if (this.disposed || !proc || proc.exitCode !== null) return;
    try {
      this.writeFrame({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
    } catch {
      // ignore broken pipe during shutdown
    }
  }

  private writeFrame(payload: unknown): void {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null) throw new Error("LSP process is not running");
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "ascii");
    proc.stdin.write(Buffer.concat([header, body]));
    void proc.stdin.flush();
  }

  private async readStdout(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
    const reader = proc.stdout.getReader();
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (value && value.byteLength > 0) {
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
        }
        while (buffer.length > 0) {
          const crlfIdx = buffer.indexOf("\r\n\r\n");
          const lfIdx = buffer.indexOf("\n\n");
          let headerEnd = -1;
          let sepLen = 0;
          if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx <= lfIdx)) {
            headerEnd = crlfIdx;
            sepLen = 4;
          } else if (lfIdx !== -1) {
            headerEnd = lfIdx;
            sepLen = 2;
          }
          if (headerEnd === -1) {
            if (buffer.length > MAX_HEADER_BYTES) {
              this.lastError = "LSP header exceeded maximum size";
              buffer = Buffer.alloc(0);
            }
            break;
          }

          const headerText = buffer.subarray(0, headerEnd).toString("ascii");
          const match = /^Content-Length:\s*(\d+)\s*$/im.exec(headerText);
          if (!match) {
            buffer = buffer.subarray(headerEnd + sepLen);
            continue;
          }
          const contentLength = Number(match[1]);
          if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_MESSAGE_BYTES) {
            buffer = buffer.subarray(headerEnd + sepLen);
            continue;
          }
          const frameEnd = headerEnd + sepLen + contentLength;
          if (buffer.length < frameEnd) break;

          const bodyBytes = buffer.subarray(headerEnd + sepLen, frameEnd);
          buffer = buffer.subarray(frameEnd);
          try {
            const msg = JSON.parse(bodyBytes.toString("utf8")) as unknown;
            this.handleMessage(msg);
          } catch {
            // ignore malformed JSON-RPC frame
          }
        }
        if (done) break;
      }
    } catch {
      // stream closed on shutdown
    } finally {
      reader.releaseLock();
    }
  }

  private async readStderr(proc: Bun.Subprocess<"pipe", "pipe", "pipe">): Promise<void> {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        const text = decoder.decode(value, { stream: !done });
        if (text) {
          this.stderrBuf = (this.stderrBuf + text).slice(-MAX_STDERR_BYTES);
        }
        if (done) break;
      }
    } catch {
      // ignore stderr closed
    } finally {
      reader.releaseLock();
    }
  }

  private handleMessage(raw: unknown): void {
    if (!isPlainObject(raw)) return;
    const hasId = raw.id !== undefined && raw.id !== null;
    const method = typeof raw.method === "string" ? raw.method : undefined;

    if (hasId && !method) {
      const id = typeof raw.id === "number" ? raw.id : Number(raw.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (isPlainObject(raw.error)) {
        const msg = typeof raw.error.message === "string" ? raw.error.message : "LSP request failed";
        pending.reject(new Error(msg));
      } else {
        pending.resolve(raw.result);
      }
      return;
    }

    if (hasId && method) {
      // Server-initiated request: reply safely so servers never block waiting on client capabilities.
      let result: unknown = null;
      if (method === "workspace/configuration") {
        const items = isPlainObject(raw.params) && Array.isArray(raw.params.items) ? raw.params.items : [];
        result = items.map(() => ({}));
      } else if (method === "workspace/workspaceFolders") {
        const rootUri = pathToCanonicalUri(this.root);
        result = [{ uri: rootUri, name: basename(this.root) || this.root }];
      } else if (method === "workspace/applyEdit") {
        result = { applied: false };
      }
      try {
        this.writeFrame({ jsonrpc: "2.0", id: raw.id, result });
      } catch {
        // ignore closed stdin
      }
      return;
    }

    if (method === "textDocument/publishDiagnostics" && isPlainObject(raw.params)) {
      const uri = typeof raw.params.uri === "string" ? normalizeUri(raw.params.uri) : "";
      if (!uri) return;
      const diagnostics = parseDiagnostics(raw.params.diagnostics);
      this.diagnosticsByUri.set(uri, diagnostics);
      const nextSeq = this.getDiagSeq(uri) + 1;
      this.diagSeqByUri.set(uri, nextSeq);
      const waiters = this.diagWaiters.get(uri);
      if (waiters) {
        for (const waiter of [...waiters]) {
          if (nextSeq >= waiter.targetSeq) waiter.resolve();
        }
      }
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private flushAllDiagWaiters(): void {
    for (const waiters of this.diagWaiters.values()) {
      for (const waiter of [...waiters]) waiter.resolve();
    }
    this.diagWaiters.clear();
  }

  private killProcess(): void {
    const proc = this.proc;
    this.unregisterCleanup?.();
    this.unregisterCleanup = undefined;
    if (!proc) return;
    try { proc.stdin.end(); } catch { /* ignore */ }
    if (proc.exitCode === null && proc.signalCode === null) {
      killProcessGroup(proc.pid, "SIGTERM", 300);
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.sendNotification("exit");
    this.disposed = true;
    this.initialized = false;
    this.rejectAllPending(new Error("LspManager disposed"));
    this.flushAllDiagWaiters();
    this.killProcess();
  }
}

/**
 * Multi-language stdio LSP client manager spawning servers lazily per `(workspaceRoot, language)`.
 * Gracefully degrades without throwing when a language server binary is not installed.
 */
export class LspManager {
  private readonly primaryRoot: string;
  private readonly explicitRoot: boolean;
  private readonly requestTimeoutMs: number;
  private readonly diagnosticsWaitMs: number;
  private readonly overrides: Partial<Record<LspLanguage, LspServerOverride>>;
  private readonly env: Record<string, string>;
  private readonly clients = new Map<string, LspClient>();
  private disposed = false;

  constructor(optionsOrRoot?: string | LspManagerOptions) {
    const opts: LspManagerOptions = typeof optionsOrRoot === "string"
      ? { workspaceRoot: optionsOrRoot }
      : (optionsOrRoot ?? {});
    this.explicitRoot = Boolean(opts.workspaceRoot);
    this.primaryRoot = resolve(opts.workspaceRoot ?? process.cwd());
    this.requestTimeoutMs = Math.max(100, opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.diagnosticsWaitMs = Math.max(0, opts.diagnosticsWaitMs ?? DEFAULT_DIAGNOSTICS_WAIT_MS);
    this.overrides = opts.servers ?? {};
    const mergedEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries({ ...process.env, ...opts.env })) {
      if (value !== undefined) mergedEnv[key] = value;
    }
    this.env = mergedEnv;
  }

  /** Return the supported language for a file path, or `null` if unsupported. */
  languageForFile(filePath: string): LspLanguage | null {
    const ext = extname(filePath).toLowerCase();
    return EXT_TO_LANGUAGE[ext]?.language ?? null;
  }

  /** Whether a file extension is handled by one of the configured LSP languages. */
  supportsFile(filePath: string): boolean {
    return this.languageForFile(filePath) !== null;
  }

  /** Whether the language for `filePath` is supported AND its server binary is installed/available. */
  isAvailableForFile(filePath: string): boolean {
    const lang = this.languageForFile(filePath);
    if (!lang) return false;
    const abs = this.resolveFilePath(filePath);
    const root = this.resolveWorkspaceRoot(abs, lang);
    return this.resolveBinary(lang, root, dirname(abs)) !== null;
  }

  /** Return availability and runtime status for all supported languages (and active roots). */
  status(): LspServerStatus[] {
    const seen = new Set<string>();
    const statuses: LspServerStatus[] = [];

    for (const client of this.clients.values()) {
      const key = `${client.root}::${client.language}`;
      seen.add(key);
      statuses.push({
        language: client.language,
        command: client.binary.displayCommand,
        available: true,
        running: client.isRunning,
        root: client.root,
        ...(client.lastError ? { error: client.lastError } : {}),
      });
    }

    for (const language of LANGUAGES) {
      const key = `${this.primaryRoot}::${language}`;
      if (seen.has(key)) continue;
      const binary = this.resolveBinary(language, this.primaryRoot);
      statuses.push({
        language,
        command: binary?.displayCommand ?? this.defaultCommandLabel(language),
        available: binary !== null,
        running: false,
        root: this.primaryRoot,
      });
    }

    return statuses;
  }

  /** Return synchronous cached error/warning counts across all opened files for this workspace. */
  cachedDiagnosticsSummary(): { errors: number; warnings: number; topFile?: string } {
    let errors = 0;
    let warnings = 0;
    let topFile: string | undefined;
    for (const client of this.clients.values()) {
      for (const { uri, diagnostics } of client.cachedDiagnosticsEntries()) {
        for (const diag of diagnostics) {
          if (diag.severity === 1) {
            errors++;
            if (!topFile) {
              try {
                topFile = relative(this.primaryRoot, fileURLToPath(uri)) || uri;
              } catch {
                topFile = uri;
              }
            }
          } else if (diag.severity === 2) {
            warnings++;
          }
        }
      }
    }
    return { errors, warnings, ...(topFile ? { topFile } : {}) };
  }

  /**
   * Synchronize document contents with the appropriate language server.
   * Sends `textDocument/didOpen` on first sync and `textDocument/didChange` on subsequent syncs.
   */
  async syncDocument(filePath: string, content?: string): Promise<void> {
    if (this.disposed) return;
    const resolved = await this.prepareClientForFile(filePath);
    if (!resolved) return;
    const text = content ?? this.safeReadFile(resolved.absPath);
    if (text === null) return;
    await resolved.client.syncDocument(resolved.uriKey, resolved.languageId, text);
  }

  /**
   * Synchronize (if needed) and return diagnostics published for `filePath`.
   */
  async diagnostics(filePath: string, content?: string, waitMs = this.diagnosticsWaitMs): Promise<LspDiagnostic[]> {
    if (this.disposed) return [];
    const resolved = await this.prepareClientForFile(filePath);
    if (!resolved) return [];

    const existingDoc = resolved.client.getDoc(resolved.uriKey);
    const nextContent = content ?? (!existingDoc ? this.safeReadFile(resolved.absPath) : null);

    if (!existingDoc) {
      if (nextContent === null) return [];
      await resolved.client.syncDocument(resolved.uriKey, resolved.languageId, nextContent);
    } else if (content !== undefined && content !== existingDoc.content) {
      await resolved.client.syncDocument(resolved.uriKey, resolved.languageId, content);
    } else if (content === undefined) {
      const diskContent = this.safeReadFile(resolved.absPath);
      if (diskContent !== null && diskContent !== existingDoc.content) {
        await resolved.client.syncDocument(resolved.uriKey, resolved.languageId, diskContent);
      }
    }

    const doc = resolved.client.getDoc(resolved.uriKey);
    if (!doc) return [];
    return resolved.client.waitForDiagnosticsSince(resolved.uriKey, doc.lastSyncSeq, waitMs);
  }

  /** Query `textDocument/definition` at a 0-based position. */
  async definition(filePath: string, line: number, character: number): Promise<LspLocation[]> {
    const ready = await this.ensureFileOpen(filePath);
    if (!ready) return [];
    const result = await ready.client.request("textDocument/definition", {
      textDocument: { uri: ready.uriKey },
      position: { line, character },
    });
    return normalizeLocations(result);
  }

  /** Query `textDocument/references` at a 0-based position. */
  async references(filePath: string, line: number, character: number, includeDeclaration = true): Promise<LspLocation[]> {
    const ready = await this.ensureFileOpen(filePath);
    if (!ready) return [];
    const result = await ready.client.request("textDocument/references", {
      textDocument: { uri: ready.uriKey },
      position: { line, character },
      context: { includeDeclaration },
    });
    return normalizeLocations(result);
  }

  /** Query `textDocument/hover` at a 0-based position and return formatted text or `null`. */
  async hover(filePath: string, line: number, character: number): Promise<string | null> {
    const ready = await this.ensureFileOpen(filePath);
    if (!ready) return null;
    const result = await ready.client.request("textDocument/hover", {
      textDocument: { uri: ready.uriKey },
      position: { line, character },
    });
    if (!isPlainObject(result)) return null;
    return formatHoverContents(result.contents);
  }

  /**
   * Search symbols in a file (`textDocument/documentSymbol`) or across the workspace (`workspace/symbol`).
   */
  async symbols(query: string, filePath?: string): Promise<LspSymbol[]> {
    if (this.disposed) return [];
    const needle = query.trim().toLowerCase();

    if (filePath) {
      const ready = await this.ensureFileOpen(filePath);
      if (!ready) return [];
      try {
        const docResult = await ready.client.request("textDocument/documentSymbol", {
          textDocument: { uri: ready.uriKey },
        });
        const docSymbols = normalizeSymbols(docResult, ready.uriKey);
        const filtered = needle
          ? docSymbols.filter((s) =>
              s.name.toLowerCase().includes(needle)
              || (s.containerName?.toLowerCase().includes(needle) ?? false))
          : docSymbols;
        if (filtered.length > 0 || !needle) return filtered;
      } catch {
        // fall through to workspace/symbol
      }
      try {
        const wsResult = await ready.client.request("workspace/symbol", { query });
        return normalizeSymbols(wsResult);
      } catch {
        return [];
      }
    }

    const targets = await this.activeOrPrimaryClients();
    if (targets.length === 0) return [];
    const results = await Promise.all(
      targets.map(async (client) => {
        try {
          const raw = await client.request("workspace/symbol", { query });
          return normalizeSymbols(raw);
        } catch {
          return [];
        }
      }),
    );
    return results.flat();
  }

  /** Terminate all spawned language servers cleanly and reject pending requests. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const client of this.clients.values()) {
      client.dispose();
    }
    this.clients.clear();
  }

  private resolveFilePath(filePath: string): string {
    return isAbsolute(filePath) ? resolve(filePath) : resolve(this.primaryRoot, filePath);
  }

  private resolveWorkspaceRoot(absFile: string, language: LspLanguage): string {
    if (this.explicitRoot && withinRoot(this.primaryRoot, absFile)) {
      return this.primaryRoot;
    }
    const markers = WORKSPACE_MARKERS[language];
    let dir = dirname(absFile);
    while (true) {
      for (const marker of markers) {
        if (existsSync(join(dir, marker))) return dir;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return this.explicitRoot ? this.primaryRoot : dirname(absFile);
  }

  private defaultCommandLabel(language: LspLanguage): string {
    const override = this.overrides[language];
    if (override) return [override.command, ...(override.args ?? [])].join(" ").trim();
    return DEFAULT_DISPLAY_COMMAND[language];
  }

  private resolveBinary(language: LspLanguage, root: string, fileDir?: string): ResolvedBinary | null {
    const pathEnv = this.env.PATH;
    const home = this.env.HOME || homedir();
    const override = this.overrides[language];
    if (override) {
      const cmd = override.command.trim();
      if (!cmd) return null;
      const args = [...(override.args ?? [])];
      let executable: string | null = null;
      if (cmd.includes("/") || cmd.includes("\\")) {
        const absCmd = isAbsolute(cmd) ? cmd : resolve(root, cmd);
        if (isExecutableFile(absCmd)) executable = absCmd;
      } else {
        executable = findInPath(cmd, pathEnv);
      }
      if (!executable) return null;
      return { executable, args, displayCommand: [cmd, ...args].join(" ").trim() };
    }

    if (language === "typescript") {
      const binName = process.platform === "win32" ? "typescript-language-server.cmd" : "typescript-language-server";
      const localBin = (fileDir ? findUpBinary(fileDir, ["node_modules", ".bin", binName]) : null)
        ?? findUpBinary(root, ["node_modules", ".bin", binName])
        ?? findInPath("typescript-language-server", pathEnv);
      if (!localBin) return null;
      return {
        executable: localBin,
        args: ["--stdio"],
        displayCommand: "typescript-language-server --stdio",
      };
    }

    if (language === "python") {
      const pyright = (fileDir ? findUpBinary(fileDir, [".venv", "bin", "pyright-langserver"]) : null)
        ?? findUpBinary(root, [".venv", "bin", "pyright-langserver"])
        ?? findUpBinary(root, ["venv", "bin", "pyright-langserver"])
        ?? findInPath("pyright-langserver", pathEnv);
      if (pyright) {
        return {
          executable: pyright,
          args: ["--stdio"],
          displayCommand: "pyright-langserver --stdio",
        };
      }
      const pylsp = (fileDir ? findUpBinary(fileDir, [".venv", "bin", "pylsp"]) : null)
        ?? findUpBinary(root, [".venv", "bin", "pylsp"])
        ?? findUpBinary(root, ["venv", "bin", "pylsp"])
        ?? findInPath("pylsp", pathEnv);
      if (!pylsp) return null;
      return { executable: pylsp, args: [], displayCommand: "pylsp" };
    }

    if (language === "rust") {
      const cargoBin = join(home, ".cargo", "bin", process.platform === "win32" ? "rust-analyzer.exe" : "rust-analyzer");
      const ra = findInPath("rust-analyzer", pathEnv) ?? (isExecutableFile(cargoBin) ? cargoBin : null);
      if (!ra) return null;
      return { executable: ra, args: [], displayCommand: "rust-analyzer" };
    }

    if (language === "go") {
      const goBin = join(this.env.GOPATH || join(home, "go"), "bin", process.platform === "win32" ? "gopls.exe" : "gopls");
      const gopls = findInPath("gopls", pathEnv) ?? (isExecutableFile(goBin) ? goBin : null);
      if (!gopls) return null;
      return { executable: gopls, args: [], displayCommand: "gopls" };
    }

    return null;
  }

  private getOrCreateClient(language: LspLanguage, root: string, fileDir?: string): LspClient | null {
    const key = `${root}::${language}`;
    const existing = this.clients.get(key);
    if (existing) return existing;
    const binary = this.resolveBinary(language, root, fileDir);
    if (!binary) return null;
    const client = new LspClient(language, root, binary, this.requestTimeoutMs, this.env);
    this.clients.set(key, client);
    return client;
  }

  private async prepareClientForFile(filePath: string): Promise<{
    client: LspClient;
    absPath: string;
    uriKey: string;
    languageId: string;
  } | null> {
    const ext = extname(filePath).toLowerCase();
    const spec = EXT_TO_LANGUAGE[ext];
    if (!spec) return null;
    const absPath = this.resolveFilePath(filePath);
    const root = this.resolveWorkspaceRoot(absPath, spec.language);
    const client = this.getOrCreateClient(spec.language, root, dirname(absPath));
    if (!client) return null;
    return {
      client,
      absPath,
      uriKey: pathToCanonicalUri(absPath),
      languageId: spec.languageId,
    };
  }

  private async ensureFileOpen(filePath: string): Promise<{
    client: LspClient;
    absPath: string;
    uriKey: string;
    languageId: string;
  } | null> {
    if (this.disposed) return null;
    const resolved = await this.prepareClientForFile(filePath);
    if (!resolved) return null;
    if (!resolved.client.hasDoc(resolved.uriKey)) {
      const content = this.safeReadFile(resolved.absPath);
      if (content === null) return null;
      await resolved.client.syncDocument(resolved.uriKey, resolved.languageId, content);
    }
    return resolved;
  }

  private async activeOrPrimaryClients(): Promise<LspClient[]> {
    const running = [...this.clients.values()].filter((c) => c.isRunning);
    if (running.length > 0) return running;
    const started: LspClient[] = [];
    for (const language of LANGUAGES) {
      const hasOverride = Boolean(this.overrides[language]);
      const hasMarker = WORKSPACE_MARKERS[language]
        .filter((m) => m !== ".git")
        .some((m) => existsSync(join(this.primaryRoot, m)));
      if (!hasOverride && !hasMarker) continue;
      const client = this.getOrCreateClient(language, this.primaryRoot);
      if (client && (await client.ensureInitialized())) started.push(client);
    }
    return started;
  }

  private safeReadFile(absPath: string): string | null {
    try {
      return readFileSync(absPath, "utf8");
    } catch {
      return null;
    }
  }
}
