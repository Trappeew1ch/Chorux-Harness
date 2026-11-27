import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalizeSandboxPolicy,
  createSandboxAdapter,
  DEFAULT_SANDBOX_ENV_ALLOWLIST,
  diagnoseSandboxDenial,
  generateSeatbeltProfile,
  isPathWithin,
  normalizeSandboxPolicy,
  SeatbeltAdapter,
  type PreparedSandboxCommand,
} from "../src/index";

const identityPaths = { realpath: (path: string) => path, isDirectory: () => true };

describe("Seatbelt profile generation", () => {
  test("escapes profile strings and grants writes only to project and temp roots", () => {
    const projectRoot = '/work/project "quoted" \\backslash';
    const tempDir = '/tmp/temp "quoted"';
    const readOnly = "/opt/read-only";
    const profile = generateSeatbeltProfile({ projectRoot, tempDirs: [tempDir], readOnlyPaths: [readOnly] });

    expect(profile).toContain(`(subpath ${JSON.stringify(projectRoot)})`);
    expect(profile).toContain(`(subpath ${JSON.stringify(tempDir)})`);
    expect(profile).toContain(`(subpath ${JSON.stringify(readOnly)})`);
    expect(profile).toContain('(import "system.sb")');
    expect(profile).toContain("(deny network*)");
    expect(profile).not.toContain("(allow network*)");

    const writes = profile.slice(profile.indexOf("; Writes"));
    expect(writes).toContain(JSON.stringify(projectRoot));
    expect(writes).toContain(JSON.stringify(tempDir));
    expect(writes).not.toContain(JSON.stringify(readOnly));
    expect(writes).not.toContain('(subpath "/tmp")');
  });

  test("network access requires explicit opt-in", () => {
    const profile = generateSeatbeltProfile({ projectRoot: "/work/project", allowNetwork: true });
    expect(profile).toContain("(allow network*)");
    expect(profile).not.toContain("(deny network*)");
  });

  test("generation is deterministic and deduplicates roots", () => {
    const policy = { projectRoot: "/work/project", tempDirs: ["/tmp/b", "/tmp/a", "/tmp/a"] };
    expect(generateSeatbeltProfile(policy)).toBe(generateSeatbeltProfile(policy));
    const profile = generateSeatbeltProfile(policy);
    expect(profile.match(/\(subpath "\/tmp\/a"\)/gu)).toHaveLength(2); // read and write sections
    expect(profile.match(/\(subpath "\/tmp\/b"\)/gu)).toHaveLength(2);
  });

  test("rejects relative, root, control-character, and broadening temp paths", () => {
    expect(() => generateSeatbeltProfile({ projectRoot: "relative" })).toThrow("absolute");
    expect(() => generateSeatbeltProfile({ projectRoot: "/" })).toThrow("filesystem root");
    expect(() => generateSeatbeltProfile({ projectRoot: "/work/project\n(allow network*)" })).toThrow("control");
    expect(() => generateSeatbeltProfile({ projectRoot: "/work/project", tempDirs: ["/work"] }))
      .toThrow("must not be an ancestor");
    expect(() => generateSeatbeltProfile({ projectRoot: "/work/project", tempDirs: ["/"] }))
      .toThrow("filesystem root");
  });
});

describe("sandbox path boundaries", () => {
  test("uses path components rather than string prefixes", () => {
    expect(isPathWithin("/work/project", "/work/project")).toBe(true);
    expect(isPathWithin("/work/project", "/work/project/src/a.ts")).toBe(true);
    expect(isPathWithin("/work/project", "/work/project-other/a.ts")).toBe(false);
    expect(isPathWithin("/work/project", "/work/project/../secret")).toBe(false);
    expect(isPathWithin("/work/project", "/work")).toBe(false);
    expect(isPathWithin("/work/project/", "/work/project/file")).toBe(true);
  });

  test("normalizes traversal and permits sibling temp directories", () => {
    const normalized = normalizeSandboxPolicy({
      projectRoot: "/work/team/../project",
      tempDirs: ["/tmp/project-other", "/tmp/project-other/../cache"],
    });
    expect(normalized.projectRoot).toBe("/work/project");
    expect(normalized.tempDirs).toEqual(["/tmp/project-other", "/tmp/cache"]);
  });
});

describe("Seatbelt command wrapper", () => {
  test("canonicalizes symlinks before profile generation", () => {
    const adapter = new SeatbeltAdapter({
      realpath: (path) => path === "/links/project" ? "/real/project" : path,
      isDirectory: () => true,
    });
    const result = adapter.prepare(["printf", "ok"], { projectRoot: "/links/project" }) as PreparedSandboxCommand;
    expect(result.supported).toBe(true);
    expect(result.cwd).toBe("/real/project");
    expect(result.profile).toContain('(subpath "/real/project")');
    expect(result.profile).not.toContain("/links/project");
    expect(result.argv).toEqual(["-p", result.profile ?? "", "--", "printf", "ok"]);
  });

  test("preserves only the environment allow-list without putting values in argv", () => {
    const adapter = new SeatbeltAdapter(identityPaths);
    const source = { PATH: "/usr/bin:/bin", SECRET_TOKEN: "do-not-copy", CUSTOM: "custom-value", LANG: undefined };
    const defaults = adapter.prepare("true", { projectRoot: "/work/project", env: source }) as PreparedSandboxCommand;
    expect(defaults.env).toEqual({ PATH: "/usr/bin:/bin" });

    const explicit = adapter.prepare("true", {
      projectRoot: "/work/project",
      env: source,
      envAllowList: ["CUSTOM", "SECRET_TOKEN", "PATH"],
    }) as PreparedSandboxCommand;
    expect(explicit.env).toEqual({ CUSTOM: "custom-value", SECRET_TOKEN: "do-not-copy", PATH: "/usr/bin:/bin" });
    expect(JSON.stringify(explicit.argv)).not.toContain("custom-value");
    expect(explicit.profile).not.toContain("do-not-copy");
  });

  test("wraps shell strings without shell interpolation and preserves argv commands", () => {
    const adapter = new SeatbeltAdapter(identityPaths);
    const shell = adapter.prepare("printf '%s' \"$HOME\"", { projectRoot: "/work/project" }) as PreparedSandboxCommand;
    expect(shell.argv.at(-1) ?? "").toBe("printf '%s' \"$HOME\"");
    expect(shell.argv.at(-5)).toBe("/bin/bash");
    expect(shell.argv.at(-4)).toBe("--noprofile");
    expect(shell.argv.at(-3)).toBe("--norc");
  });

  test("factory selects Seatbelt on darwin", () => {
    const adapter = createSandboxAdapter({ platform: "darwin", ...identityPaths });
    expect(adapter.backend).toBe("seatbelt");
    expect(adapter.prepare("true", { projectRoot: "/work/project" }).supported).toBe(true);
  });

  test("grants read/write for trustedPaths, exposes macOS app read roots, and gates IPC", () => {
    const profileDefault = generateSeatbeltProfile({
      projectRoot: "/work/project",
      trustedPaths: ["/Users/alice/shared"],
    });
    expect(profileDefault).toContain('(subpath "/Applications")');
    expect(profileDefault).toContain('(subpath "/System/Applications")');
    expect(profileDefault).toContain('(subpath "/Library/Apple")');
    expect(profileDefault).toContain('(subpath "/Users/alice/shared")');
    expect(profileDefault).not.toContain("com.apple.pasteboard.1");
    expect(profileDefault).not.toContain("(allow appleevent-send)");

    const writes = profileDefault.slice(profileDefault.indexOf("; Writes"));
    expect(writes).toContain('(subpath "/Users/alice/shared")');
    expect(writes).not.toContain('(subpath "/Applications")');

    const profileIpc = generateSeatbeltProfile({
      projectRoot: "/work/project",
      allowPasteboard: true,
      allowAppleEvents: true,
    });
    expect(profileIpc).toContain('(allow mach-lookup (global-name "com.apple.pasteboard.1"))');
    expect(profileIpc).toContain("(allow appleevent-send)");
  });

  test("canonicalizeSandboxPolicy keeps valid trustedPaths and skips missing optional paths", () => {
    const root = mkdtempSync(join(tmpdir(), "chorux-sb-root-"));
    const trusted = mkdtempSync(join(tmpdir(), "chorux-sb-trusted-"));
    const filePath = join(root, "not-a-dir.txt");
    writeFileSync(filePath, "hi");
    try {
      const normalized = canonicalizeSandboxPolicy({
        projectRoot: root,
        trustedPaths: [trusted, join(root, "does-not-exist-optional")],
      });
      expect(normalized.trustedPaths).toHaveLength(1);
      expect(() => canonicalizeSandboxPolicy({
        projectRoot: root,
        trustedPaths: [filePath],
      })).toThrow("must be a directory");
      expect(() => canonicalizeSandboxPolicy({
        projectRoot: root,
        trustedPaths: ["relative/path"],
      })).toThrow("absolute path");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(trusted, { recursive: true, force: true });
    }
  });

  test("DEFAULT_SANDBOX_ENV_ALLOWLIST copies toolchain vars without copying secrets", () => {
    expect(DEFAULT_SANDBOX_ENV_ALLOWLIST).toEqual(expect.arrayContaining([
      "PATH", "HOME", "SHELL", "TMPDIR", "BUN_INSTALL", "HOMEBREW_PREFIX",
      "GOPATH", "CARGO_HOME", "RUSTUP_HOME", "SSH_AUTH_SOCK", "GH_TOKEN", "SUDO_ASKPASS",
    ]));
    const adapter = new SeatbeltAdapter(identityPaths);
    const prepared = adapter.prepare("true", {
      projectRoot: "/work/project",
      env: {
        PATH: "/usr/bin",
        BUN_INSTALL: "/Users/alice/.bun",
        SUDO_ASKPASS: "/usr/bin/false",
        AWS_SECRET_ACCESS_KEY: "super-secret",
      },
    }) as PreparedSandboxCommand;
    expect(prepared.env).toEqual({
      PATH: "/usr/bin",
      BUN_INSTALL: "/Users/alice/.bun",
      SUDO_ASKPASS: "/usr/bin/false",
    });
  });

  test("diagnoseSandboxDenial detects seatbelt errors and ignores exit 0", () => {
    expect(diagnoseSandboxDenial("touch: /etc/foo: Operation not permitted", 1)).toContain("Trusted Path");
    expect(diagnoseSandboxDenial("zsh: operation not permitted: sudo", 126)).toContain("Full Access");
    expect(diagnoseSandboxDenial("sandbox-exec: profile error", 71)).toContain("Seatbelt");
    expect(diagnoseSandboxDenial("deny(1) file-write-create /tmp/x")).toContain("Trusted Path");
    expect(diagnoseSandboxDenial("EPERM: operation not permitted, open '/var/root'", 1)).toContain("Safety Settings");
    expect(diagnoseSandboxDenial("Operation not permitted", 0)).toBeUndefined();
    expect(diagnoseSandboxDenial("normal compiler error", 1)).toBeUndefined();
  });
});
