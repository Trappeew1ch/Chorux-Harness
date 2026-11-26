import { afterEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  contentHashForSnapshot,
  createPluginManager,
  deriveGitPublisher,
  parseCatalog,
  parseManifest,
  PluginError,
  reviewHash,
  satisfiesSemver,
  validateCatalogEntry,
  type CatalogEntry,
  type PluginLimits,
  type PluginManifest,
  type SnapshotFile,
} from "../src/index";

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

async function temporaryDirectory(prefix = "chorux-plugins-"): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).reverse().map((directory) => rm(directory, { recursive: true, force: true })));
});

async function git(args: string[], cwd: string): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z",
    },
  });
  return result.stdout;
}

interface FixtureOptions {
  id?: string;
  version?: string;
  engine?: string;
  theme?: Record<string, string>;
  commands?: Array<Record<string, unknown>>;
  skills?: Record<string, string>;
  extra?: Record<string, string>;
  extraManifest?: Record<string, unknown>;
}

function manifestFor(options: FixtureOptions): PluginManifest {
  const contributes: PluginManifest["contributes"] = {};
  if (options.theme !== undefined) contributes.theme = { file: ".chorux/theme.json" };
  if (options.commands !== undefined) contributes.commands = options.commands as unknown as PluginManifest["contributes"]["commands"];
  if (options.skills !== undefined) contributes.skills = { folder: "skills" };
  return {
    manifestVersion: 1,
    id: options.id ?? "local/demo",
    version: options.version ?? "1.0.0",
    engines: { chorux: options.engine ?? "^0.1.0" },
    contributes,
    ...options.extraManifest,
  };
}

async function writeFixture(root: string, options: FixtureOptions = {}): Promise<PluginManifest> {
  const manifest = manifestFor(options);
  await mkdir(join(root, ".chorux"), { recursive: true });
  await writeFile(join(root, ".chorux/plugin.json"), JSON.stringify(manifest, null, 2));
  if (options.theme !== undefined) await writeFile(join(root, ".chorux/theme.json"), JSON.stringify(options.theme, null, 2));
  for (const [path, content] of Object.entries(options.skills ?? {})) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  for (const [path, content] of Object.entries(options.extra ?? {})) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return manifest;
}

async function makeManager(base: string, limits?: Partial<PluginLimits>) {
  return createPluginManager({ managedRoot: join(base, "managed"), choruxVersion: "0.1.7", limits });
}

async function initRepository(base: string, options: FixtureOptions, origin?: string): Promise<string> {
  const repository = join(base, "repository");
  await mkdir(repository, { recursive: true });
  await git(["init", "-q"], repository);
  await git(["config", "user.name", "Plugin Tests"], repository);
  await git(["config", "user.email", "plugins@example.invalid"], repository);
  if (origin) await git(["remote", "add", "origin", origin], repository);
  await writeFixture(repository, options);
  await commitRepository(repository);
  return repository;
}

async function commitRepository(repository: string): Promise<string> {
  await git(["add", "-A"], repository);
  await git(["commit", "-qm", "fixture"], repository);
  return (await git(["rev-parse", "HEAD"], repository)).trim();
}

async function payloadFiles(managedRoot: string, id: string): Promise<SnapshotFile[]> {
  const plugins = join(managedRoot, "plugins");
  for (const name of await readdir(plugins)) {
    const directory = join(plugins, name);
    try {
      const manifest = JSON.parse(await readFile(join(directory, ".chorux/plugin.json"), "utf8")) as { id: string };
      if (manifest.id !== id) continue;
      const files: SnapshotFile[] = [];
      async function visit(relative: string): Promise<void> {
        for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
          const path = relative ? `${relative}/${entry.name}` : entry.name;
          if (entry.isDirectory()) await visit(path);
          else files.push({ path, bytes: await readFile(join(directory, path)) });
        }
      }
      await visit("");
      return files;
    } catch {
      // A differently named/corrupt payload is not the requested plugin.
    }
  }
  throw new Error(`No managed payload for ${id}`);
}

async function catalogEntryFor(managedRoot: string, id: string, repository: string): Promise<CatalogEntry> {
  const state = await createPluginManager({ managedRoot, choruxVersion: "0.1.7" }).then((manager) => manager.get(id));
  if (!state) throw new Error("Plugin not installed");
  return {
    id,
    version: state.version,
    source: { url: pathToFileURL(repository).toString(), commit: (await git(["rev-parse", "HEAD"], repository)).trim() },
    contentHash: contentHashForSnapshot(await payloadFiles(managedRoot, id)),
  };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

describe("tier-one manifests and reviews", () => {
  it("shows exact theme, command and skill contributions before enable", async () => {
    const base = await temporaryDirectory();
    const source = join(base, "source");
    const marker = join(base, "executed");
    await writeFixture(source, {
      theme: { "--accent": "#ff8800", "--radius": "8px" },
      commands: [
        { id: "review", title: "Review", prompt: "Review {{selection}}", tools: ["Read", "Grep"] },
        { id: "explain", title: "Explain", promptFile: "prompts/explain.md", tools: [] },
      ],
      skills: { "skills/review/SKILL.md": "# Review carefully\n", "skills/reference/notes.md": "Reference notes\n" },
      extra: {
        "prompts/explain.md": "Explain {{selection}}\n",
        "index.js": `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`,
      },
    });
    const manager = await makeManager(base);

    const review = await manager.prepare(source);
    expect(review.id).toBe("local/demo");
    expect(review.publisher).toBe("local");
    expect(review.trustTier).toBe("unverified");
    expect(review.contributions.theme?.tokens).toEqual({ "--accent": "#ff8800", "--radius": "8px" });
    expect(review.contributions.commands[0]).toMatchObject({ prompt: "Review {{selection}}", tools: ["Grep", "Read"] });
    expect(review.contributions.commands[1]).toMatchObject({ prompt: "Explain {{selection}}\n", promptSource: "prompts/explain.md" });
    expect(review.contributions.skills.map((skill) => skill.path)).toEqual(["skills/reference/notes.md", "skills/review/SKILL.md"]);
    expect(review.files.map((file) => file.path)).not.toContain("index.js");
    expect(await manager.list()).toEqual([]);

    const installed = await manager.install(source);
    expect(installed.enabled).toBe(false);
    expect(installed.reviewHash).toBe(reviewHash(review));
    expect(await manager.contributions()).toEqual({ themes: [], commands: [], skills: [] });
    await expectCode(manager.enable(installed.id, "0".repeat(64)), "REVIEW_CHANGED");
    await manager.enable(installed.id, installed.reviewHash);

    const runtime = await manager.contributions();
    expect(runtime.themes[0]).toEqual({ pluginId: "local/demo", variables: { "--accent": "#ff8800", "--radius": "8px" } });
    expect(runtime.commands.map((command) => command.id)).toEqual(["review", "explain"]);
    expect(runtime.skills).toHaveLength(2);
    expect(existsSync(marker)).toBe(false);

    const reloaded = await createPluginManager({ managedRoot: join(base, "managed"), choruxVersion: "0.1.7" });
    expect((await reloaded.get("local/demo"))?.enabled).toBe(true);
    expect((await reloaded.contributions()).commands).toHaveLength(2);
  });

  it("accepts inline CSS-variable JSON and a string skills folder", async () => {
    const base = await temporaryDirectory();
    const source = join(base, "source");
    await writeFixture(source, {
      commands: [{ id: "x", title: "X", prompt: "x", tools: [] }],
      skills: { "skills/SKILL.md": "# Skill\n" },
      extraManifest: { contributes: { theme: { "--accent": "red", "--radius": "4px" }, skills: "skills" } },
    });
    const manager = await makeManager(base);
    const review = await manager.prepare(source);
    expect(review.contributions.theme).toMatchObject({
      file: ".chorux/theme.json",
      tokens: { "--accent": "red", "--radius": "4px" },
    });
    expect(review.contributions.skills[0].path).toBe("skills/SKILL.md");
    const installed = await manager.install(source);
    await manager.enable(installed.id, installed.reviewHash);
    expect((await manager.contributions()).themes[0].variables["--accent"]).toBe("red");
  });

  it("rejects executable extensions, unknown capabilities and incompatible engines", async () => {
    const base = await temporaryDirectory();
    const manager = await makeManager(base);
    const cases: Array<[string, FixtureOptions]> = [
      ["worker field", { commands: [{ id: "x", title: "X", prompt: "x" }], extraManifest: { main: "index.js" } }],
      ["panel contribution", { commands: [{ id: "x", title: "X", prompt: "x" }], extraManifest: { contributes: { panels: [] } } }],
      ["wrong engine", { commands: [{ id: "x", title: "X", prompt: "x" }], engine: "^9.0.0" }],
      ["raw CSS theme", { commands: [{ id: "x", title: "X", prompt: "x" }], extraManifest: { contributes: { theme: ":root {}" } } }],
      ["empty contributions", { commands: [{ id: "x", title: "X", prompt: "x" }], extraManifest: { contributes: { commands: [] } } }],
    ];
    for (const [label, options] of cases) {
      const source = join(base, label.replaceAll(" ", "-"));
      await writeFixture(source, options);
      await expect(manager.prepare(source)).rejects.toBeInstanceOf(PluginError);
    }
    expect(parseManifest(manifestFor({ commands: [{ id: "x", title: "X", prompt: "x", tools: [] }] }), {
      manifestBytes: 65536, fileBytes: 524288, totalBytes: 8388608, maxFiles: 512, maxDepth: 12,
      maxCommands: 64, maxToolsPerCommand: 64, maxThemeTokens: 256, maxSkillFiles: 128,
      gitTimeoutMs: 120000, gitOutputBytes: 1048576,
    }).id).toBe("local/demo");
  });

  it("rejects traversal, symlink escapes, active CSS and size overruns", async () => {
    const base = await temporaryDirectory();
    const manager = await makeManager(base);
    const traversal = join(base, "traversal");
    await writeFixture(traversal, { theme: {} });
    const manifest = JSON.parse(await readFile(join(traversal, ".chorux/plugin.json"), "utf8"));
    manifest.contributes.theme.file = "../outside.json";
    await writeFile(join(traversal, ".chorux/plugin.json"), JSON.stringify(manifest));
    await expectCode(manager.prepare(traversal), "UNSAFE_PATH");

    const linked = join(base, "linked");
    await mkdir(join(linked, ".chorux"), { recursive: true });
    await writeFixture(linked, { theme: {} });
    await rm(join(linked, ".chorux/theme.json"));
    await writeFile(join(base, "outside.json"), '{"--accent":"red"}');
    await symlink(join(base, "outside.json"), join(linked, ".chorux/theme.json"));
    await expectCode(manager.prepare(linked), "SYMLINK_NOT_ALLOWED");

    const skillLink = join(base, "skill-link");
    await writeFixture(skillLink, { skills: {} });
    await mkdir(join(base, "outside-skills"));
    await writeFile(join(base, "outside-skills/SKILL.md"), "outside");
    await symlink(join(base, "outside-skills"), join(skillLink, "skills"));
    await expectCode(manager.prepare(skillLink), "SYMLINK_NOT_ALLOWED");

    const activeCss = join(base, "active-css");
    await writeFixture(activeCss, { theme: { "--accent": "url(javascript:alert(1))" } });
    await expectCode(manager.prepare(activeCss), "INVALID_MANIFEST");

    const oversized = join(base, "oversized");
    await writeFixture(oversized, { theme: { "--accent": "red" } });
    await expectCode(makeManager(base, { totalBytes: 100 }).then((limited) => limited.prepare(oversized)), "LIMIT_EXCEEDED");
  });

  it("detects managed-byte tampering and uninstalls with zero leftovers", async () => {
    const base = await temporaryDirectory();
    const source = join(base, "source");
    await writeFixture(source, { theme: { "--accent": "red" } });
    const manager = await makeManager(base);
    const installed = await manager.install(source);
    await manager.enable(installed.id, installed.reviewHash);
    const files = await payloadFiles(join(base, "managed"), installed.id);
    const directory = join(base, "managed", "plugins", (await readdir(join(base, "managed", "plugins")))[0]);
    await writeFile(join(directory, ".chorux/theme.json"), '{"--accent":"blue"}');
    await expectCode(manager.contributions(), "CONTENT_CHANGED");
    expect(files.length).toBeGreaterThan(0);

    await manager.uninstall(installed.id);
    expect(await manager.list()).toEqual([]);
    expect(existsSync(join(base, "managed"))).toBe(false);
  });
});

describe("publishers and catalogs", () => {
  it("derives publishers from repository owners and reserves official namespaces", () => {
    expect(deriveGitPublisher("https://github.com/Acme/theme.git")).toBe("acme");
    expect(deriveGitPublisher("git@github.com:acme/theme.git")).toBe("acme");
    expect(deriveGitPublisher("ssh://git@gitlab.com/acme/theme.git")).toBe("acme");
  });

  it("uses a local git repository's owner and rejects reserved unverified publishers", async () => {
    const base = await temporaryDirectory();
    const repository = await initRepository(base, { id: "acme/demo", commands: [{ id: "x", title: "X", prompt: "x" }] }, "https://github.com/acme/demo.git");
    const manager = await makeManager(base);
    const installed = await manager.install({ kind: "git", url: pathToFileURL(repository).toString() });
    expect(installed.publisher).toBe("acme");
    await manager.uninstall(installed.id);
    expect((await manager.install(repository)).publisher).toBe("acme");

    const reservedBase = await temporaryDirectory();
    const reservedRepository = await initRepository(reservedBase, { id: "chorux/demo", commands: [{ id: "x", title: "X", prompt: "x" }] }, "https://github.com/chorux/demo.git");
    const reservedManager = await makeManager(reservedBase);
    await expectCode(reservedManager.install({ kind: "git", url: pathToFileURL(reservedRepository).toString() }), "RESERVED_PUBLISHER");
  });

  it("installs catalog entries pinned to SHA and canonical content hash", async () => {
    const base = await temporaryDirectory();
    const repository = await initRepository(base, {
      version: "1.0.0",
      theme: { "--accent": "red" },
      commands: [{ id: "x", title: "X", prompt: "x", tools: ["Read"] }],
    });
    const managedRoot = join(base, "managed");
    const manager = await createPluginManager({ managedRoot, choruxVersion: "0.1.7" });
    const direct = await manager.install({ kind: "git", url: pathToFileURL(repository).toString() });
    expect(direct.review.source).toMatchObject({ kind: "git", commit: await git(["rev-parse", "HEAD"], repository).then((value) => value.trim()) });
    const entry = await catalogEntryFor(managedRoot, "local/demo", repository);
    expect(validateCatalogEntry(entry)).toEqual(entry);
    await manager.uninstall("local/demo");

    const catalogManager = await createPluginManager({ managedRoot, choruxVersion: "0.1.7" });
    const installed = await catalogManager.installCatalogEntry(entry);
    expect(installed.trustTier).toBe("catalog");
    expect(installed.contentHash).toBe(entry.contentHash);
    await catalogManager.enable(installed.id, installed.reviewHash);
    expect((await catalogManager.contributions()).themes[0].variables["--accent"]).toBe("red");

    await writeFixture(repository, { version: "2.0.0", theme: { "--accent": "blue" } });
    await commitRepository(repository);
    await catalogManager.uninstall("local/demo");
    const pinned = await catalogManager.installCatalogEntry(entry);
    expect(pinned.version).toBe("1.0.0");
    expect(pinned.review.contributions.theme?.tokens["--accent"]).toBe("red");
  });

  it("switches between pinned versions after a matching review and hot reloads the rollback", async () => {
    const base = await temporaryDirectory();
    const repository = await initRepository(base, { version: "1.0.0", theme: { "--accent": "red" } });
    const managed = join(base, "managed");
    const manager = await createPluginManager({ managedRoot: managed, choruxVersion: "0.1.7" });
    const url = pathToFileURL(repository).toString();
    const direct = await manager.install({ kind: "git", url });
    const firstVersion = await catalogEntryFor(managed, direct.id, repository);
    await manager.enable(direct.id, direct.reviewHash);
    await writeFixture(repository, { version: "2.0.0", theme: { "--accent": "blue" } });
    await commitRepository(repository);
    const changed = await manager.prepare({ kind: "git", url });
    const secondVersion = { ...firstVersion, version: "2.0.0", contentHash: changed.contentHash,
      source: { url, commit: (await git(["rev-parse", "HEAD"], repository)).trim() } };
    const apply = (entry: CatalogEntry, reviewed?: string) => manager.update(direct.id,
      { kind: "git", url, ref: entry.source.commit },
      { catalogEntry: entry, catalogTrust: "catalog", reviewVersionChange: true, approve: Boolean(reviewed), expectedReviewHash: reviewed });
    const upgrade = await apply(secondVersion);
    expect(upgrade).toMatchObject({ reprompt: true, applied: false });
    await expectCode(apply(secondVersion, "old-review"), "REVIEW_CHANGED");
    expect((await apply(secondVersion, reviewHash(upgrade.review))).plugin.version).toBe("2.0.0");
    expect((await manager.contributions()).themes[0].variables["--accent"]).toBe("blue");
    const rollback = await apply(firstVersion);
    expect(rollback).toMatchObject({ reprompt: true, applied: false });
    expect(rollback.reasons[0]).toBe("Version changes from 2.0.0 to 1.0.0.");
    expect((await apply(firstVersion, reviewHash(rollback.review))).plugin.version).toBe("1.0.0");
    expect((await manager.contributions()).themes[0].variables["--accent"]).toBe("red");
  });

  it("refuses mismatched catalog bytes and malformed or unpinned listings", async () => {
    const base = await temporaryDirectory();
    const repository = await initRepository(base, { theme: { "--accent": "red" } });
    const managedRoot = join(base, "managed");
    const manager = await createPluginManager({ managedRoot, choruxVersion: "0.1.7" });
    const installed = await manager.install({ kind: "git", url: pathToFileURL(repository).toString() });
    const entry = await catalogEntryFor(managedRoot, "local/demo", repository);
    await manager.uninstall("local/demo");

    const wrongHash = { ...entry, contentHash: `sha256:${"0".repeat(64)}` };
    await expectCode(manager.installCatalogEntry(wrongHash), "CATALOG_HASH_MISMATCH");
    expect(await manager.list()).toEqual([]);
    expect(await readdir(join(managedRoot, "plugins"))).toEqual([]);
    expect(installed.contentHash).not.toBe(wrongHash.contentHash);

    expect(() => parseCatalog({ schemaVersion: 1, entries: [{ ...entry, source: { url: entry.source.url, commit: "main" } }] })).toThrow();
    expect(() => parseCatalog({ schemaVersion: 1, entries: [entry, entry] })).toThrow();
    expect(() => validateCatalogEntry({ ...entry, id: "other/demo", source: { ...entry.source, url: "https://github.com/acme/demo.git" } })).toThrow();
  });

  it("allows reserved official publishers only through a verified catalog entry", async () => {
    const base = await temporaryDirectory();
    const repository = await initRepository(base, { id: "official/demo", theme: { "--accent": "red" } });
    const managedRoot = join(base, "managed");
    const manager = await createPluginManager({ managedRoot, choruxVersion: "0.1.7" });
    const entry: CatalogEntry = {
      id: "official/demo",
      version: "1.0.0",
      source: { url: pathToFileURL(repository).toString(), commit: (await git(["rev-parse", "HEAD"], repository)).trim() },
      contentHash: contentHashForSnapshot([
        { path: ".chorux/plugin.json", bytes: await readFile(join(repository, ".chorux/plugin.json")) },
        { path: ".chorux/theme.json", bytes: await readFile(join(repository, ".chorux/theme.json")) },
      ]),
    };
    const official = await manager.installCatalogEntry(entry);
    expect(official.publisher).toBe("official");
    expect(official.trustTier).toBe("official");
  });
});

describe("updates", () => {
  it("stays silent for content edits and re-prompts for added capabilities", async () => {
    const base = await temporaryDirectory();
    const repository = await initRepository(base, {
      commands: [{ id: "x", title: "X", prompt: "first", tools: ["Read"] }],
    });
    const manager = await makeManager(base);
    const sourceForHead = async () => ({ kind: "git" as const, url: pathToFileURL(repository).toString(), ref: (await git(["rev-parse", "HEAD"], repository)).trim() });
    const installed = await manager.install(await sourceForHead());
    await manager.enable(installed.id, installed.reviewHash);

    await writeFixture(repository, { version: "1.1.0", commands: [{ id: "x", title: "X", prompt: "second", tools: ["Read"] }] });
    const secondCommit = await commitRepository(repository);
    const silent = await manager.update("local/demo", { kind: "git", url: pathToFileURL(repository).toString(), ref: secondCommit });
    expect(silent).toMatchObject({ reprompt: false, applied: true, changed: true });
    expect(silent.plugin.enabled).toBe(true);
    expect(silent.plugin.version).toBe("1.1.0");

    await writeFixture(repository, { version: "1.2.0", commands: [{ id: "x", title: "X", prompt: "third", tools: ["Read", "Write"] }] });
    const thirdCommit = await commitRepository(repository);
    const thirdSource = { kind: "git" as const, url: pathToFileURL(repository).toString(), ref: thirdCommit };
    const proposal = await manager.update("local/demo", thirdSource);
    expect(proposal).toMatchObject({ reprompt: true, applied: false, changed: true });
    expect(proposal.reasons.join(" ")).toContain("tool:Write");
    expect((await manager.get("local/demo"))?.version).toBe("1.1.0");
    expect((await manager.contributions()).commands[0].prompt).toBe("second");

    const approved = await manager.update("local/demo", thirdSource, { approve: true, expectedReviewHash: reviewHash(proposal.review) });
    expect(approved).toMatchObject({ reprompt: true, applied: true });
    expect(approved.plugin.enabled).toBe(true);
    expect((await manager.contributions()).commands[0].tools).toEqual(["Read", "Write"]);

    await writeFixture(repository, { version: "1.2.1", commands: [{ id: "x", title: "X", prompt: "fourth", tools: ["Read"] }] });
    const reducedCommit = await commitRepository(repository);
    const reduced = await manager.update("local/demo", { kind: "git", url: pathToFileURL(repository).toString(), ref: reducedCommit });
    expect(reduced).toMatchObject({ reprompt: false, applied: true });
  });

  it("treats new commands and skills as added capabilities", async () => {
    const base = await temporaryDirectory();
    const source = join(base, "source");
    await writeFixture(source, { commands: [{ id: "x", title: "X", prompt: "first", tools: [] }] });
    const manager = await makeManager(base);
    const installed = await manager.install(source);
    await manager.enable(installed.id, installed.reviewHash);

    await writeFixture(source, { version: "1.1.0", commands: [{ id: "x", title: "X", prompt: "second", tools: [] }] });
    expect(await manager.update(installed.id, source)).toMatchObject({ reprompt: false, applied: true });

    await writeFixture(source, { version: "1.2.0", commands: [
      { id: "x", title: "X", prompt: "second", tools: [] },
      { id: "y", title: "Y", prompt: "new command", tools: [] },
    ] });
    const commandProposal = await manager.update(installed.id, source);
    expect(commandProposal.reprompt).toBe(true);
    expect(commandProposal.reasons.join(" ")).toContain("command:y");
    await manager.update(installed.id, source, { approve: true, expectedReviewHash: reviewHash(commandProposal.review) });

    await writeFixture(source, { version: "1.3.0", commands: [
      { id: "x", title: "X", prompt: "second", tools: [] },
      { id: "y", title: "Y", prompt: "new command", tools: [] },
    ], skills: { "skills/new/SKILL.md": "# New skill\n" } });
    const skillProposal = await manager.update(installed.id, source);
    expect(skillProposal.reprompt).toBe(true);
    expect(skillProposal.reasons.join(" ")).toContain("skill:skills/new/SKILL.md");
  });

  it("re-prompts when trust rises even if capabilities and bytes are unchanged", async () => {
    const base = await temporaryDirectory();
    const repository = await initRepository(base, { theme: { "--accent": "red" } });
    const managedRoot = join(base, "managed");
    const manager = await createPluginManager({ managedRoot, choruxVersion: "0.1.7" });
    const commit = (await git(["rev-parse", "HEAD"], repository)).trim();
    const source = { kind: "git" as const, url: pathToFileURL(repository).toString(), ref: commit };
    const installed = await manager.install(source);
    await manager.enable(installed.id, installed.reviewHash);
    const entry = await catalogEntryFor(managedRoot, "local/demo", repository);

    const proposal = await manager.update("local/demo", source, { catalogEntry: entry });
    expect(proposal).toMatchObject({ reprompt: true, applied: false });
    expect(proposal.reasons.join(" ")).toContain("Trust tier rose");
    expect((await manager.get("local/demo"))?.trustTier).toBe("unverified");
    const approved = await manager.update("local/demo", source, { catalogEntry: entry, approve: true, expectedReviewHash: reviewHash(proposal.review) });
    expect(approved.plugin.trustTier).toBe("catalog");
    expect(approved.plugin.enabled).toBe(true);
  });
});

describe("semver support", () => {
  it("supports the engine range forms used by manifests", () => {
    expect(satisfiesSemver("0.1.7", "^0.1.0")).toBe(true);
    expect(satisfiesSemver("0.2.0", "^0.1.0")).toBe(false);
    expect(satisfiesSemver("1.2.9", "~1.2.0")).toBe(true);
    expect(satisfiesSemver("1.9.0", "~1")).toBe(true);
    expect(satisfiesSemver("2.0.0", "~1")).toBe(false);
    expect(satisfiesSemver("1.3.0", "~1.2.0")).toBe(false);
    expect(satisfiesSemver("2.0.0", "^1.0.0 || >=2.0.0 <3.0.0")).toBe(true);
  });
});
