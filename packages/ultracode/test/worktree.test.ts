import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  WorktreeCreationError, WorktreeManager, type WorktreeManagerOptions, type WorktreeProgress,
} from "../src/worktree";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix = "chorux-worktree-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

function write(path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function commit(dir: string, message: string): string {
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=Test", "-c", "user.email=t@local", "commit", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function repo(branch = "main"): string {
  const dir = temp();
  git(dir, ["init", "-b", branch]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "t@local"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  write(join(dir, ".gitignore"), ".chorux/\n");
  write(join(dir, "base.txt"), "base\n");
  commit(dir, "base");
  return dir;
}

function manager(dir: string, options?: WorktreeManagerOptions): WorktreeManager {
  return new WorktreeManager(dir, join(dir, ".chorux", "worktrees"), options);
}

function phases(events: WorktreeProgress[]): string[] {
  return events.map((event) => event.phase);
}

describe("worktree isolation compatibility", () => {
  test("creates a worktree, commits a worker change and merges it back", () => {
    const dir = repo();
    const wt = manager(dir);
    expect(wt.isGitRepo()).toBe(true);
    const info = wt.create("w1");
    expect(info.baseRef).toBe("main");
    write(join(info.path, "worker.txt"), "worker output\n");
    const merged = wt.commitAndMerge(info, "chorux worker test");
    expect(merged.merged).toBe(true);
    expect(readFileSync(join(dir, "worker.txt"), "utf8")).toBe("worker output\n");
    wt.remove(info);
    expect(existsSync(info.path)).toBe(false);
    expect(git(dir, ["show-ref", "--verify", "refs/heads/chorux/worker-w1"])).toContain("chorux/worker-w1");
  });

  test("rejects non-git directories without creating anything", async () => {
    const dir = temp();
    const wt = manager(dir);
    expect(wt.isGitRepo()).toBe(false);
    expect(() => wt.create("w1")).toThrow(WorktreeCreationError);
    await expect(wt.createAsync("w1")).rejects.toBeInstanceOf(WorktreeCreationError);
    expect(existsSync(join(dir, ".chorux"))).toBe(false);
  });
});

describe("base refs", () => {
  test("prefers origin/main over local main and HEAD", () => {
    const dir = repo();
    const first = git(dir, ["rev-parse", "HEAD"]);
    write(join(dir, "base.txt"), "second\n");
    const second = commit(dir, "second");
    git(dir, ["update-ref", "refs/remotes/origin/main", first]);
    const wt = manager(dir);
    const info = wt.create("remote");
    expect(info.base).toBe(first);
    expect(info.baseRef).toBe("origin/main");
    expect(readFileSync(join(info.path, "base.txt"), "utf8")).toBe("base\n");
    expect(wt.resolveBaseRef()).toEqual({ requested: "origin/main", ref: "origin/main", commit: first, fallback: false });
    expect(wt.listBaseRefs()[0]).toBe("origin/main");
    expect(second).not.toBe(first);
  });

  test("falls back safely to main, master, then detached HEAD", () => {
    const main = repo();
    expect(manager(main).create("main-fallback").baseRef).toBe("main");

    const master = repo("master");
    expect(manager(master).create("master-fallback").baseRef).toBe("master");

    const detached = repo();
    const head = git(detached, ["rev-parse", "HEAD"]);
    git(detached, ["checkout", "--detach", head]);
    git(detached, ["branch", "-D", "main"]);
    const info = manager(detached).create("head-fallback");
    expect(info.baseRef).toBe("HEAD");
    expect(info.base).toBe(head);
  });

  test("supports project config, constructor override, and start-from override", () => {
    const dir = repo();
    const first = git(dir, ["rev-parse", "HEAD"]);
    write(join(dir, "base.txt"), "second\n");
    const second = commit(dir, "second");
    write(join(dir, "base.txt"), "third\n");
    commit(dir, "third");
    write(join(dir, "chorux.yaml"), `worktree:\n  baseRef: ${second}\n`);

    const configured = manager(dir);
    expect(configured.loadConfig().baseRef).toBe(second);
    expect(configured.create("configured").base).toBe(second);
    expect(configured.create("start", { startFrom: first }).base).toBe(first);
    expect(manager(dir, { baseRef: first }).create("constructor").base).toBe(first);
    expect(() => configured.create("missing", { startFrom: "does-not-exist" })).toThrow("Unknown worktree start-from ref");
    expect(existsSync(join(dir, ".chorux", "worktrees", "missing"))).toBe(false);
    expect(() => git(dir, ["show-ref", "--verify", "refs/heads/chorux/worker-missing"])).toThrow();
  });

  test("validates refs and falls back when a configured ref is absent", () => {
    const dir = repo();
    const head = git(dir, ["rev-parse", "HEAD"]);
    write(join(dir, "chorux.yaml"), "worktree:\n  baseRef: origin/release\n");
    const wt = manager(dir);
    expect(wt.resolveBaseRef()).toEqual({ requested: "origin/release", ref: "main", commit: head, fallback: true });
    expect(() => wt.create("bad", { startFrom: "--help" })).toThrow("not a valid git ref");
    expect(() => wt.create("bad", { startFrom: "HEAD:secret.txt" })).toThrow("not a valid git ref");
  });
});

describe("configuration validation and path safety", () => {
  test("rejects traversal, absolute paths, globs, .git, overlaps, and invalid modes", () => {
    const dir = repo();
    const wt = manager(dir);
    const invalid = [
      "sharedDirectories: ../outside\n",
      "sharedDirectories: /tmp/outside\n",
      "sharedDirectories: [.git]\n",
      "sharedDirectories: ['node_modules/*']\n",
      "sharedDirectories: node_modules\n",
      "sharedDirectories:\n  - path: cache\n    mode: hardlink\n",
      "sharedDirectories: not-a-list\n",
      "worktree:\n  baseRef: '../main'\n",
      "setupHook:\n  command: echo ok\n  timeoutMs: 0\n",
      "setupHook: [not, a, command]\n",
      "worktree: [not, a, mapping]\n",
      "sharedDirectories: [\n",
    ];
    for (const yaml of invalid) {
      write(join(dir, "chorux.yaml"), yaml);
      expect(() => wt.loadConfig()).toThrow();
    }

    write(join(dir, "chorux.yaml"), "sharedDirectories: [cache]\n");
    for (const include of ["../outside\n", "/tmp/outside\n", ".git/config\n", "cache/file\n"]) {
      write(join(dir, ".worktreeinclude"), include);
      expect(() => wt.loadConfig()).toThrow();
    }
  });

  test("accepts comments and exact include entries and the setup alias", () => {
    const dir = repo();
    write(join(dir, "chorux.yaml"), [
      "baseRef: HEAD",
      "sharedDirectories:",
      "  - node_modules",
      "  - path: cache",
      "    mode: auto",
      "setup:",
      "  command: pnpm install",
      "  timeoutMs: 2000",
      "",
    ].join("\n"));
    write(join(dir, ".worktreeinclude"), "# local files\n\n.env\n.vscode/settings.json\n.env\n");
    expect(manager(dir).loadConfig()).toEqual({
      baseRef: "HEAD",
      sharedDirectories: [{ path: "node_modules", mode: "symlink" }, { path: "cache", mode: "auto" }],
      includePaths: [".env", ".vscode/settings.json"],
      setupHook: { command: "pnpm install", timeoutMs: 2000 },
    });
  });

  test("never follows shared or include symlinks outside the project", () => {
    const dir = repo();
    const outside = temp("chorux-outside-");
    write(join(outside, "secret.txt"), "outside-secret\n");
    symlinkSync(outside, join(dir, "shared"), "dir");
    write(join(dir, "chorux.yaml"), "sharedDirectories: [shared]\n");
    const wt = manager(dir);
    expect(() => wt.create("shared")).toThrow("must not symlink outside the project");
    expect(existsSync(join(dir, ".chorux", "worktrees", "shared"))).toBe(false);

    rmSync(join(dir, "shared"));
    symlinkSync(join(outside, "secret.txt"), join(dir, ".env"));
    write(join(dir, "chorux.yaml"), "");
    write(join(dir, ".worktreeinclude"), ".env\n");
    expect(() => wt.create("include")).toThrow("must not symlink outside the project");
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("outside-secret\n");
  });

  test("rejects config files symlinked outside the project", () => {
    const dir = repo();
    const outside = temp("chorux-outside-");
    write(join(outside, "config.yaml"), "sharedDirectories: [node_modules]\n");
    symlinkSync(join(outside, "config.yaml"), join(dir, "chorux.yaml"));
    expect(() => manager(dir).loadConfig()).toThrow("must not symlink outside the project");
  });

  test("refuses traversal ids, existing paths, and existing branches without deleting them", () => {
    const dir = repo();
    const wt = manager(dir);
    expect(() => wt.create("../escape")).toThrow("Worktree id");
    const existing = join(dir, ".chorux", "worktrees", "existing");
    write(join(existing, "user.txt"), "keep me\n");
    expect(() => wt.create("existing")).toThrow("already exists");
    expect(readFileSync(join(existing, "user.txt"), "utf8")).toBe("keep me\n");

    git(dir, ["branch", "chorux/worker-taken"]);
    expect(() => wt.create("taken")).toThrow();
    expect(git(dir, ["show-ref", "--verify", "refs/heads/chorux/worker-taken"])).toContain("chorux/worker-taken");
    expect(existsSync(join(dir, ".chorux", "worktrees", "taken"))).toBe(false);
  });

  test("does not follow a destination symlink when copying includes", () => {
    const dir = repo();
    const outside = temp("chorux-outside-");
    symlinkSync(outside, join(dir, "linked"), "dir");
    commit(dir, "tracked destination symlink");
    rmSync(join(dir, "linked"));
    write(join(dir, "linked", "settings.json"), "local setting\n");
    write(join(dir, ".worktreeinclude"), "linked/settings.json\n");

    let failure: unknown;
    try { manager(dir).create("blocked"); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WorktreeCreationError);
    const info = (failure as WorktreeCreationError).info;
    expect(existsSync(info.path)).toBe(true);
    expect(lstatSync(join(info.path, "linked")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, "settings.json"))).toBe(false);
  });
});

describe("shared directories and local includes", () => {
  test("symlinks shared directories, copies includes, and never commits copied secrets", () => {
    const dir = repo();
    const secret = "API_KEY=do-not-print-or-commit\n";
    write(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1\n");
    write(join(dir, ".env"), secret);
    write(join(dir, ".vscode", "settings.json"), '{"editor.tabSize": 2}\n');
    write(join(dir, ".worktreeinclude"), "# local-only\n.env\n.vscode/settings.json\n");
    write(join(dir, "chorux.yaml"), "sharedDirectories: [node_modules]\n");
    const events: WorktreeProgress[] = [];
    const wt = manager(dir);
    const info = wt.create("local", { onProgress: (event) => { events.push(event); } });

    expect(lstatSync(join(info.path, "node_modules")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(info.path, "node_modules"))).toBe(realpathSync(join(dir, "node_modules")));
    expect(readFileSync(join(info.path, ".env"), "utf8")).toBe(secret);
    expect(readFileSync(join(info.path, ".vscode", "settings.json"), "utf8")).toBe('{"editor.tabSize": 2}\n');
    expect(info.localOnlyPaths).toEqual(["node_modules", ".env", ".vscode/settings.json"]);
    expect(JSON.stringify(events)).not.toContain("do-not-print-or-commit");

    write(join(info.path, "node_modules", "pkg", "index.js"), "module.exports = 2\n");
    expect(readFileSync(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 2\n");
    write(join(info.path, "worker.txt"), "worker\n");
    git(info.path, ["add", "-f", ".env", "node_modules"]);
    expect(wt.commitAndMerge(info, "worker change").merged).toBe(true);
    const tracked = git(dir, ["ls-tree", "-r", "--name-only", "HEAD"]).split("\n");
    expect(tracked).not.toContain(".env");
    expect(tracked).not.toContain("node_modules");
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe(secret);
    expect(readFileSync(join(dir, "worker.txt"), "utf8")).toBe("worker\n");
  });

  test("APFS clone mode creates an independent tree and preserves nested symlinks", () => {
    const dir = repo();
    const outside = temp("chorux-outside-");
    write(join(outside, "secret.txt"), "outside\n");
    write(join(dir, "cache", "data.txt"), "source\n");
    symlinkSync(outside, join(dir, "cache", "external"), "dir");
    write(join(dir, "chorux.yaml"), "sharedDirectories:\n  - path: cache\n    mode: clone\n");
    const info = manager(dir).create("clone");
    expect(lstatSync(join(info.path, "cache")).isDirectory()).toBe(true);
    expect(lstatSync(join(info.path, "cache")).isSymbolicLink()).toBe(false);
    expect(info.sharedDirectories?.[0].mode).toBe(process.platform === "darwin" ? "clone" : "copy");
    expect(readlinkSync(join(info.path, "cache", "external"))).toBe(outside);
    expect(existsSync(join(info.path, "cache", "secret.txt"))).toBe(false);
    write(join(info.path, "cache", "data.txt"), "worker\n");
    expect(readFileSync(join(dir, "cache", "data.txt"), "utf8")).toBe("source\n");
  });

  test("leaves tracked destination files untouched and reports a warning", () => {
    const dir = repo();
    write(join(dir, "settings", "keep.json"), "committed\n");
    write(join(dir, ".env"), "committed env\n");
    commit(dir, "tracked local paths");
    write(join(dir, "settings", "keep.json"), "uncommitted source\n");
    write(join(dir, ".env"), "uncommitted source env\n");
    write(join(dir, "chorux.yaml"), "sharedDirectories: [settings]\n");
    write(join(dir, ".worktreeinclude"), ".env\nmissing.txt\n");
    const info = manager(dir).create("existing-dest");
    expect(readFileSync(join(info.path, "settings", "keep.json"), "utf8")).toBe("committed\n");
    expect(readFileSync(join(info.path, ".env"), "utf8")).toBe("committed env\n");
    expect(info.copiedPaths).toEqual([]);
    expect(info.sharedDirectories).toEqual([]);
    expect(info.warnings).toContain("Destination exists, left untouched: settings");
    expect(info.warnings).toContain("Destination exists, left untouched: .env");
    expect(info.warnings).toContain("Include missing, skipped: missing.txt");
  });

  test("removes a shared symlink without deleting its project target", () => {
    const dir = repo();
    write(join(dir, "node_modules", "keep.js"), "keep\n");
    write(join(dir, "chorux.yaml"), "sharedDirectories: [node_modules]\n");
    const wt = manager(dir);
    const info = wt.create("link-remove");
    wt.remove(info);
    expect(existsSync(info.path)).toBe(false);
    expect(readFileSync(join(dir, "node_modules", "keep.js"), "utf8")).toBe("keep\n");
  });
});

describe("setup hooks and background creation", () => {
  test("runs the setup hook in the worktree with bounded timeout and captured output", () => {
    const dir = repo();
    write(join(dir, "chorux.yaml"), [
      "setupHook:",
      "  command: |",
      "    printf 'hook stdout\\n'",
      "    printf 'hook stderr\\n' >&2",
      "    printf '%s|%s|%s' \"$CHORUX_WORKTREE_ID\" \"$CHORUX_WORKTREE_BRANCH\" \"$CHORUX_WORKTREE_BASE\" > setup.txt",
      "  timeoutMs: 2000",
      "",
    ].join("\n"));
    const events: WorktreeProgress[] = [];
    const info = manager(dir).create("setup", { onProgress: (event) => { events.push(event); } });
    expect(info.setup?.exitCode).toBe(0);
    expect(info.setup?.timedOut).toBe(false);
    expect(info.setup?.stdout).toBe("hook stdout\n");
    expect(info.setup?.stderr).toBe("hook stderr\n");
    expect(readFileSync(join(info.path, "setup.txt"), "utf8")).toBe(`setup|chorux/worker-setup|${info.base}`);
    expect(JSON.stringify(events)).not.toContain("hook stdout");
    expect(events.at(-1)?.info?.setup?.stdout).toBe("");
  });

  test("keeps the worktree and captures output when setup fails, without echoing it", () => {
    const dir = repo();
    write(join(dir, "chorux.yaml"), "setupHook: \"printf PRIVATE-OUTPUT; printf PRIVATE-ERROR >&2; exit 7\"\n");
    const events: WorktreeProgress[] = [];
    let failure: unknown;
    try { manager(dir).create("failed", { onProgress: (event) => { events.push(event); } }); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WorktreeCreationError);
    const caught = failure as WorktreeCreationError;
    expect(existsSync(caught.info.path)).toBe(true);
    expect(caught.info.setup?.exitCode).toBe(7);
    expect(caught.info.setup?.stdout).toBe("PRIVATE-OUTPUT");
    expect(caught.info.setup?.stderr).toBe("PRIVATE-ERROR");
    expect(caught.message).not.toContain("PRIVATE-OUTPUT");
    expect(caught.message).not.toContain("PRIVATE-ERROR");
    expect(JSON.stringify(events)).not.toContain("PRIVATE-OUTPUT");
    expect(phases(events).at(-1)).toBe("failed");
  });

  test("bounds synchronous setup time and retains the incomplete worktree", () => {
    const dir = repo();
    write(join(dir, "chorux.yaml"), "setupHook:\n  command: sleep 5\n  timeoutMs: 100\n");
    let failure: unknown;
    const started = Date.now();
    try { manager(dir).create("timeout"); } catch (error) { failure = error; }
    expect(Date.now() - started).toBeLessThan(2000);
    expect(failure).toBeInstanceOf(WorktreeCreationError);
    const caught = failure as WorktreeCreationError;
    expect(caught.info.setup?.timedOut).toBe(true);
    expect(existsSync(caught.info.path)).toBe(true);
  });

  test("kills setup descendants on synchronous timeout", async () => {
    const dir = repo();
    write(join(dir, "chorux.yaml"), [
      "setupHook:",
      "  command: |",
      "    sleep 5 &",
      "    child=$!",
      "    printf '%s' \"$child\" > child.pid",
      "    wait",
      "  timeoutMs: 200",
      "",
    ].join("\n"));
    let failure: unknown;
    try { manager(dir).create("descendant"); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WorktreeCreationError);
    const info = (failure as WorktreeCreationError).info;
    const pid = Number(readFileSync(join(info.path, "child.pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    const deadline = Date.now() + 1000;
    while (true) {
      try { process.kill(pid, 0); }
      catch { break; }
      if (Date.now() >= deadline) throw new Error(`Setup descendant ${pid} survived timeout`);
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 10));
    }
  });

  test("bounds asynchronous setup output and reports truncation", async () => {
    const dir = repo();
    write(join(dir, "chorux.yaml"), "setupHook: \"yes x | head -c 4096\"\n");
    let failure: unknown;
    try { await manager(dir, { setupOutputLimit: 1024 }).createAsync("output"); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WorktreeCreationError);
    const caught = failure as WorktreeCreationError;
    expect(caught.info.setup?.outputTruncated).toBe(true);
    expect(caught.info.setup?.stdout.length).toBeLessThanOrEqual(1024);
    expect(existsSync(caught.info.path)).toBe(true);
  });

  test("createAsync yields progress without blocking and supports async observers", async () => {
    const dir = repo();
    write(join(dir, "chorux.yaml"), "setupHook: \"sleep 0.1; printf ready\"\n");
    const events: WorktreeProgress[] = [];
    let settled = false;
    const pending = manager(dir).createAsync("background", {
      onProgress: async (event) => { await Promise.resolve(); events.push(event); },
    }).then((info) => { settled = true; return info; });
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    expect(settled).toBe(false);
    const info = await pending;
    expect(info.setup?.stdout).toBe("ready");
    expect(phases(events)).toEqual([
      "validating", "resolving-base", "creating", "sharing-directories",
      "copying-includes", "running-setup", "done",
    ]);
    expect(events.at(-1)?.info?.path).toBe(info.path);
  });

  test("createAsync applies shared directories, includes, and setup hooks", async () => {
    const dir = repo();
    write(join(dir, "node_modules", "keep.js"), "dependency\n");
    write(join(dir, ".env"), "ASYNC_SECRET=value\n");
    write(join(dir, ".worktreeinclude"), ".env\n");
    write(join(dir, "chorux.yaml"), [
      "sharedDirectories: [node_modules]",
      "setupHook: \"test -L node_modules && test -f .env && printf async-ready\"",
      "",
    ].join("\n"));
    const events: WorktreeProgress[] = [];
    const info = await manager(dir).createAsync("async-full", {
      onProgress: async (event) => { events.push(event); },
    });
    expect(lstatSync(join(info.path, "node_modules")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(info.path, ".env"), "utf8")).toBe("ASYNC_SECRET=value\n");
    expect(info.setup?.stdout).toBe("async-ready");
    expect(JSON.stringify(events)).not.toContain("ASYNC_SECRET");
    expect(phases(events).at(-1)).toBe("done");
  });

  test("createAsync can be aborted during setup and keeps diagnostics", async () => {
    const dir = repo();
    write(join(dir, "chorux.yaml"), "setupHook: sleep 5\n");
    const controller = new AbortController();
    let failure: unknown;
    try {
      await manager(dir).createAsync("abort", {
        signal: controller.signal,
        setupTimeoutMs: 2000,
        onProgress: (event) => { if (event.phase === "running-setup") controller.abort(); },
      });
    } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(WorktreeCreationError);
    const caught = failure as WorktreeCreationError;
    expect(caught.message).toContain("aborted");
    expect(caught.info.setup?.signal).toBe("SIGKILL");
    expect(existsSync(caught.info.path)).toBe(true);
  });
});

describe("non-destructive removal", () => {
  test("refuses dirty, untracked, ignored, and copied user files", () => {
    const dir = repo();
    write(join(dir, ".gitignore"), ".chorux/\nprivate.ignored\n.env\n");
    write(join(dir, ".worktreeinclude"), ".env\n");
    commit(dir, "ignore private files");
    write(join(dir, ".env"), "secret\n");
    const wt = manager(dir);
    const info = wt.create("safe-remove");

    write(join(info.path, "user.txt"), "untracked\n");
    expect(() => wt.remove(info)).toThrow("user files");
    expect(readFileSync(join(info.path, "user.txt"), "utf8")).toBe("untracked\n");
    rmSync(join(info.path, "user.txt"));

    write(join(info.path, "private.ignored"), "ignored\n");
    expect(() => wt.remove(info)).toThrow("user files");
    rmSync(join(info.path, "private.ignored"));

    expect(() => wt.remove(info)).toThrow("user files");
    expect(readFileSync(join(info.path, ".env"), "utf8")).toBe("secret\n");
    rmSync(join(info.path, ".env"));

    write(join(info.path, "base.txt"), "dirty\n");
    expect(() => wt.remove(info)).toThrow("dirty worktree");
    expect(readFileSync(join(info.path, "base.txt"), "utf8")).toBe("dirty\n");
    git(info.path, ["restore", "base.txt"]);
    wt.remove(info);
    expect(existsSync(info.path)).toBe(false);
  });

  test("refuses forged worktree paths", () => {
    const dir = repo();
    const outside = temp("chorux-outside-");
    write(join(outside, "user.txt"), "keep\n");
    const wt = manager(dir);
    expect(() => wt.remove({ id: "forged", path: outside, branch: "chorux/worker-forged", base: "x" })).toThrow("not managed");
    expect(readFileSync(join(outside, "user.txt"), "utf8")).toBe("keep\n");
  });
});

describe("merge conflict inspection and resolution", () => {
  test("inspects without mutation, resolves explicit content, and finishes the merge", () => {
    const dir = repo();
    write(join(dir, "clash.txt"), "base\n");
    commit(dir, "conflict base");
    const wt = manager(dir);
    const info = wt.create("conflict");
    write(join(info.path, "clash.txt"), "worker\n");
    write(join(dir, "clash.txt"), "project\n");
    commit(dir, "project change");

    const merged = wt.commitAndMerge(info, "worker conflict");
    expect(merged.merged).toBe(false);
    expect(merged.conflicts?.map((entry) => entry.path)).toEqual(["clash.txt"]);
    expect(existsSync(info.path)).toBe(true);
    const beforeFile = readFileSync(join(dir, "clash.txt"), "utf8");
    const beforeIndex = git(dir, ["diff", "--cached", "--binary"]);
    const beforeHead = git(dir, ["rev-parse", "MERGE_HEAD"]);
    const report = wt.inspectConflicts();
    expect(report.inMerge).toBe(true);
    expect(report.conflicts[0].kind).toBe("both-modified");
    expect(report.conflicts[0].stages.base).toBeTruthy();
    expect(report.conflicts[0].stages.ours).toBeTruthy();
    expect(report.conflicts[0].stages.theirs).toBeTruthy();
    expect(readFileSync(join(dir, "clash.txt"), "utf8")).toBe(beforeFile);
    expect(git(dir, ["diff", "--cached", "--binary"])).toBe(beforeIndex);
    expect(git(dir, ["rev-parse", "MERGE_HEAD"])).toBe(beforeHead);
    expect(() => wt.continueMerge()).toThrow("Unresolved conflicts");

    wt.resolveConflict("clash.txt", { content: "resolved\n" });
    expect(readFileSync(join(dir, "clash.txt"), "utf8")).toBe("resolved\n");
    expect(wt.inspectConflicts().conflicts).toEqual([]);
    const completed = wt.continueMerge("manual resolution");
    expect(completed.merged).toBe(true);
    expect(readFileSync(join(dir, "clash.txt"), "utf8")).toBe("resolved\n");
    expect(wt.inspectConflicts().inMerge).toBe(false);
    expect(existsSync(info.path)).toBe(true);
  });

  test("handles ours/theirs, modify-delete, binary, and literal pathspec conflicts", () => {
    const dir = repo();
    write(join(dir, "ours.txt"), "base ours\n");
    write(join(dir, "theirs.txt"), "base theirs\n");
    write(join(dir, "delete.txt"), "base delete\n");
    write(join(dir, "binary.bin"), new Uint8Array([0, 1, 2]));
    write(join(dir, "weird[1].txt"), "base weird\n");
    commit(dir, "multi conflict base");
    const wt = manager(dir);
    const info = wt.create("multi");
    write(join(info.path, "ours.txt"), "worker ours\n");
    write(join(info.path, "theirs.txt"), "worker theirs\n");
    write(join(info.path, "delete.txt"), "worker delete\n");
    write(join(info.path, "binary.bin"), new Uint8Array([0, 3, 4]));
    write(join(info.path, "weird[1].txt"), "worker weird\n");

    write(join(dir, "ours.txt"), "project ours\n");
    write(join(dir, "theirs.txt"), "project theirs\n");
    rmSync(join(dir, "delete.txt"));
    write(join(dir, "binary.bin"), new Uint8Array([0, 5, 6]));
    write(join(dir, "weird[1].txt"), "project weird\n");
    commit(dir, "project multi change");

    expect(wt.commitAndMerge(info, "multi worker").merged).toBe(false);
    const report = wt.inspectConflicts();
    expect(report.conflicts).toHaveLength(5);
    expect(report.conflicts.find((entry) => entry.path === "binary.bin")?.binary).toBe(true);
    expect(report.conflicts.find((entry) => entry.path === "delete.txt")?.kind).toBe("deleted-by-us");
    expect(() => wt.resolveConflict("delete.txt", "ours")).toThrow("without deleting");
    expect(existsSync(join(dir, "delete.txt"))).toBe(true);

    wt.resolveConflict("ours.txt", "ours");
    wt.resolveConflict("theirs.txt", "theirs");
    wt.resolveConflict("delete.txt", { content: "restored\n" });
    wt.resolveConflict("binary.bin", { content: new Uint8Array([0, 9, 9]) });
    wt.resolveConflict("weird[1].txt", { content: "literal resolution\n" });
    expect(wt.continueMerge().merged).toBe(true);
    expect(readFileSync(join(dir, "ours.txt"), "utf8")).toBe("project ours\n");
    expect(readFileSync(join(dir, "theirs.txt"), "utf8")).toBe("worker theirs\n");
    expect(readFileSync(join(dir, "delete.txt"), "utf8")).toBe("restored\n");
    expect([...readFileSync(join(dir, "binary.bin"))]).toEqual([0, 9, 9]);
    expect(readFileSync(join(dir, "weird[1].txt"), "utf8")).toBe("literal resolution\n");
  });

  test("works when the manager cwd is a project subdirectory", () => {
    const dir = repo();
    write(join(dir, "sub", "keep.txt"), "sub\n");
    commit(dir, "subdirectory");
    write(join(dir, "clash.txt"), "base\n");
    commit(dir, "sub conflict base");
    const wt = new WorktreeManager(join(dir, "sub"));
    const info = wt.create("sub");
    write(join(info.path, "clash.txt"), "worker\n");
    write(join(dir, "clash.txt"), "project\n");
    commit(dir, "sub project change");
    expect(wt.commitAndMerge(info, "sub worker").conflicts?.[0].path).toBe("clash.txt");
    expect(wt.inspectConflicts().conflicts[0].path).toBe("clash.txt");
    wt.resolveConflict("clash.txt", { content: "sub resolved\n" });
    expect(wt.continueMerge().merged).toBe(true);
    expect(readFileSync(join(dir, "clash.txt"), "utf8")).toBe("sub resolved\n");
  });
});
