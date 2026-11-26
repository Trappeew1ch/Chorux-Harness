import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { homedir } from "node:os";

export interface ShadowCommit {
  commit: string;
  changed: boolean;
  stat: string;
}

/** Hard ceiling for any single git call. A slow git must never freeze a run. */
const GIT_TIMEOUT_MS = 20_000;
/** Never stage huge media into the shadow repo — checkpoints are for code. */
const MAX_BLOB_BYTES = 20 * 1024 * 1024;
const workspaceQueues = new Map<string, Promise<unknown>>();
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * Shadow git checkpoints. A private bare repo at .chorux/shadow.git with the
 * project as work-tree: no commits, refs or hooks leak into the user's repo.
 *
 * Scaling rule: a workspace can be 40 GB of media and 450k files, so this
 * class NEVER does an unscoped `git add -A` of the whole tree. Staging is
 * driven by exact paths the engine tracked, or by a `status` stat-scan when
 * a free-form command ran. Every git call is killed at GIT_TIMEOUT_MS.
 */
export class ShadowGit {
  readonly gitDir: string;
  private initialized = false;

  constructor(readonly cwd: string) {
    this.gitDir = join(cwd, ".chorux", "shadow.git");
  }

  private env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.cwd,
      GIT_INDEX_FILE: join(this.gitDir, "index"),
      GIT_AUTHOR_NAME: "Chorux",
      GIT_AUTHOR_EMAIL: "chorux@localhost",
      GIT_COMMITTER_NAME: "Chorux",
      GIT_COMMITTER_EMAIL: "chorux@localhost",
      GIT_CONFIG_NOSYSTEM: "1",
    };
  }

  private runGit(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", args, {
        cwd: this.cwd, env, encoding: "utf8", maxBuffer: 20 * 1024 * 1024,
        timeout: GIT_TIMEOUT_MS, killSignal: "SIGKILL",
      }, (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args[0]}: ${(stderr || error.message).trim().slice(0, 250)}`));
        else resolve(stdout);
      });
    });
  }

  private git(args: string[]): Promise<string> {
    return this.runGit(args, this.env());
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const key = resolve(this.cwd);
    const previous = workspaceQueues.get(key);
    const next = previous ? previous.then(work, work) : Promise.resolve().then(work);
    workspaceQueues.set(key, next);
    const clear = () => { if (workspaceQueues.get(key) === next) workspaceQueues.delete(key); };
    void next.then(clear, clear);
    return next;
  }

  /** Never scan the whole home directory or filesystem root for checkpoints. */
  isSafe(): boolean {
    const cwd = resolve(this.cwd);
    const home = resolve(homedir());
    if (cwd === home || cwd === resolve("/")) return false;
    if (cwd === resolve(home, "Documents")) return false;
    return true;
  }

  private repoRelative(path: string): string | undefined {
    const abs = resolve(this.cwd, path);
    if (!abs.startsWith(resolve(this.cwd) + sep)) return undefined;
    return relative(this.cwd, abs) || undefined;
  }

  /** Big media never enters the shadow repo — it would bloat it by gigabytes. */
  private stageable(path: string): boolean {
    const rel = this.repoRelative(path);
    if (!rel) return false;
    try {
      const st = statSync(join(this.cwd, rel));
      if (st.isFile() && st.size > MAX_BLOB_BYTES) return false;
    } catch { /* deleted between listing and staging — deletions are stageable */ }
    return true;
  }

  private async init(): Promise<void> {
    if (this.initialized) return;
    if (!this.isSafe()) return;
    if (!existsSync(join(this.gitDir, "HEAD"))) {
      mkdirSync(this.gitDir, { recursive: true });
      const env = { ...process.env };
      delete env.GIT_DIR;
      delete env.GIT_WORK_TREE;
      delete env.GIT_INDEX_FILE;
      await this.runGit(["init", "--bare", this.gitDir], env);
      const exclude = join(this.gitDir, "info", "exclude");
      mkdirSync(join(this.gitDir, "info"), { recursive: true });
      writeFileSync(exclude, [
        ".chorux/", ".git/", "node_modules/", "dist/", "build/", ".next/", "coverage/",
        ".DS_Store", "*.log", ".env", ".env.*", ".venv/", "__pycache__/",
      ].join("\n") + "\n");
      try { await this.git(["symbolic-ref", "HEAD", "refs/heads/main"]); } catch { /* already set */ }
    }
    this.initialized = true;
  }

  hasChanges(): Promise<boolean> {
    return this.enqueue(() => this.hasChangesNow());
  }

  private async hasChangesNow(): Promise<boolean> {
    if (!this.isSafe()) return false;
    await this.init();
    try { return (await this.git(["status", "--porcelain"])).trim().length > 0; } catch { return false; }
  }

  /**
   * The session baseline is an empty-tree marker, created instantly. The
   * pre-session tree is deliberately NOT committed: staging a whole workspace
   * once cost minutes and gigabytes on large projects, and it froze the very
   * first write of a run. Per-turn checkpoints carry the real snapshots.
   */
  baseline(): Promise<string> {
    return this.enqueue(() => this.baselineNow());
  }

  private async baselineNow(): Promise<string> {
    if (!this.isSafe()) return "";
    await this.init();
    let head = "";
    try { head = (await this.git(["rev-parse", "HEAD"])).trim(); } catch { /* no commits */ }
    if (!head) {
      head = (await this.git(["commit-tree", EMPTY_TREE, "-m", "Chorux session baseline"])).trim();
      try { await this.git(["update-ref", "HEAD", head]); } catch { /* ignore */ }
    }
    return head;
  }

  /** True when the ref is an empty marker with nothing recorded in it. */
  isEmptyBaseline(ref: string): Promise<boolean> {
    return this.enqueue(() => this.isEmptyBaselineNow(ref));
  }

  private async isEmptyBaselineNow(ref: string): Promise<boolean> {
    if (!ref) return true;
    try { return (await this.git(["rev-parse", `${ref}^{tree}`])).trim() === EMPTY_TREE; } catch { return false; }
  }

  changedFilesSince(ref: string): Promise<string[]> {
    return this.enqueue(() => this.changedFilesSinceNow(ref));
  }

  private async changedFilesSinceNow(ref: string): Promise<string[]> {
    if (!ref || !this.isSafe()) return [];
    await this.init();
    const out: string[] = [];
    try {
      out.push(...(await this.git(["diff", "--name-only", "-z", ref])).split("\0").filter(Boolean));
    } catch { /* fall through to the working-tree listing */ }
    try {
      // Untracked files never enter `diff` until staged; list them without hashing.
      out.push(...(await this.git(["ls-files", "-z", "--others", "--exclude-standard"])).split("\0").filter(Boolean));
    } catch { /* ignore */ }
    return [...new Set(out)].slice(0, 500);
  }

  /**
   * Stage and commit a checkpoint. Two bounded strategies, never a full-tree
   * `add -A`: exact `paths` the engine tracked for its writes, or — after a
   * free-form command — a `status` stat-scan that stages only what it
   * reports (skipping oversized media).
   */
  commit(label: string, opts: { paths?: string[]; scan?: boolean } = {}): Promise<ShadowCommit> {
    return this.enqueue(() => this.commitNow(label, opts));
  }

  private async commitNow(label: string, opts: { paths?: string[]; scan?: boolean } = {}): Promise<ShadowCommit> {
    if (!this.isSafe()) return { commit: "", changed: false, stat: "" };
    await this.init();
    const paths = (opts.paths ?? [])
      .map((p) => this.repoRelative(p))
      .filter((p): p is string => Boolean(p));
    const listed = opts.scan ? await this.changedFilesNow() : [];
    const bounded = [...new Set([...paths, ...listed])].filter((p) => this.stageable(p)).slice(0, 500);
    if (!bounded.length) return this.unchanged();
    await this.git(["--literal-pathspecs", "add", "-A", "--ignore-errors", "--", ...bounded]);
    try {
      await this.git(["commit", "-m", label.replace(/"/g, "'").slice(0, 200)]);
    } catch { return this.unchanged(); }
    const commit = (await this.git(["rev-parse", "HEAD"])).trim();
    let stat = "";
    try { stat = (await this.git(["show", "--stat", "--oneline", "--no-color", "HEAD"])).trim(); } catch { /* ignore */ }
    return { commit, changed: true, stat: stat.slice(0, 4000) };
  }

  private async unchanged(): Promise<ShadowCommit> {
    let head = "";
    try { head = (await this.git(["rev-parse", "HEAD"])).trim(); } catch { /* no commits yet */ }
    return { commit: head, changed: false, stat: "" };
  }

  diff(ref = "HEAD"): Promise<string> {
    return this.enqueue(() => this.diffNow(ref));
  }

  private async diffNow(ref = "HEAD"): Promise<string> {
    if (!this.isSafe()) return "(checkpoints are disabled for the home directory)";
    await this.init();
    try {
      let stat = "";
      let body = "";
      try {
        stat = (await this.git(["diff", "--stat", ref])).trim();
        body = (await this.git(["diff", "--no-color", ref])).slice(0, 300_000);
      } catch { /* no commits yet */ }
      // New files appear in the diff via intent-to-add — no content hashing.
      let untrackedNote = "";
      try {
        const others = (await this.git(["ls-files", "-z", "--others", "--exclude-standard"])).split("\0").filter(Boolean);
        const small = others.filter((p) => this.stageable(p)).slice(0, 500);
        if (small.length) {
          try { await this.git(["add", "-N", "--", ...small]); } catch { /* best effort */ }
          stat = (await this.git(["diff", "--stat", ref])).trim();
          body = (await this.git(["diff", "--no-color", ref])).slice(0, 300_000);
        } else if (others.length) {
          untrackedNote = `\n\n(+${others.length} untracked files not shown)`;
        }
      } catch { /* ignore */ }
      return `${stat}\n\n${body}`.trim() + untrackedNote || "(no changes)";
    } catch (e) {
      return `Diff unavailable: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  changedFiles(): Promise<string[]> {
    return this.enqueue(() => this.changedFilesNow());
  }

  private async changedFilesNow(): Promise<string[]> {
    if (!this.isSafe()) return [];
    await this.init();
    try {
      return (await this.git(["status", "--porcelain", "-z", "--untracked-files=all", "--no-renames"])).split("\0").filter(Boolean).map((l) => l.slice(3));
    } catch { return []; }
  }

  /**
   * Restore the work-tree to a checkpoint. Files added after the checkpoint are
   * removed; tracked modifications/deletions are restored. Untracked files the
   * checkpoint never knew about are left alone only if they are not in the diff.
   */
  restore(ref: string): Promise<string> {
    return this.enqueue(() => this.restoreNow(ref));
  }

  private async restoreNow(ref: string): Promise<string> {
    if (!this.isSafe()) throw new Error("Checkpoints are disabled for this workspace");
    await this.init();
    if (!ref) throw new Error("Empty checkpoint ref");
    if (await this.isEmptyBaselineNow(ref)) {
      throw new Error("This is the session baseline marker — the workspace state before the session was not snapshotted. Restore a later checkpoint instead.");
    }
    const out = await this.git(["diff", "--name-status", ref]);
    const removed: string[] = [];
    const restored: string[] = [];
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      const [status, ...rest] = line.split("\t");
      const path = rest[rest.length - 1];
      if (!path) continue;
      const abs = resolve(this.cwd, path);
      if (!abs.startsWith(resolve(this.cwd) + sep)) continue;
      if (status.startsWith("A")) {
        if (existsSync(abs)) { unlinkSync(abs); removed.push(path); }
      } else {
        await this.git(["checkout", ref, "--", path]);
        restored.push(path);
      }
    }
    return `Restored ${restored.length} file(s)${removed.length ? `, removed ${removed.length} file(s) added after the checkpoint` : ""}.${restored.length ? `\n${restored.slice(0, 30).join("\n")}` : ""}`;
  }
}

export function readText(path: string, max = 5000): string {
  try { return readFileSync(path, "utf8").slice(0, max); } catch { return ""; }
}
