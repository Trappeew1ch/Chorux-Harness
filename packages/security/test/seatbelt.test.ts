import { describe, expect, test } from "bun:test";
import {
  createSandboxAdapter,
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
});
