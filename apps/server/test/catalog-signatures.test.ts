import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCatalog, signCatalog, trustedCatalogKeys } from "../src/catalog-signatures";
import { catalogPluginFor, pluginCatalogFor } from "../src/plugins";
import { skillPackCatalogStatus, skillPackServiceFor } from "../src/skillpacks";

const key = generateKeyPairSync("ed25519");
const publicPem = key.publicKey.export({ type: "spki", format: "pem" }).toString();
const privatePem = key.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const header = { keyId: "team-key", revision: 3 };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

test("catalog signatures bind the kind, revision, identity and exact payload", () => {
  const keys = trustedCatalogKeys(JSON.stringify({ "team-key": publicPem }));
  const catalog = { schemaVersion: 1, entries: [] };
  const envelope = signCatalog("plugins", header, encode(catalog), privatePem);
  expect(readCatalog(encode(envelope), "plugins", keys)).toEqual({ payload: catalog, signed: header });
  expect(() => readCatalog(encode(envelope), "skillpacks", keys)).toThrow("wrong format or kind");
  expect(() => readCatalog(encode(envelope), "plugins", new Map())).toThrow("not trusted");
  expect(() => readCatalog(encode({ ...envelope, revision: 4 }), "plugins", keys)).toThrow("does not match");
  expect(() => readCatalog(encode({ ...envelope, payload: encode({ polluted: true }).toString("base64") }), "plugins", keys))
    .toThrow("does not match");
  expect(readCatalog(encode(catalog), "plugins", keys)).toEqual({ payload: catalog });
});

test("server binds plugin requests to their pinned versions and reloads signed skill catalogs", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "chorux-catalog-test-"));
  const previous = process.env.CHORUX_TRUSTED_CATALOG_KEYS;
  process.env.CHORUX_TRUSTED_CATALOG_KEYS = JSON.stringify({ "team-key": publicPem });
  const pluginDir = join(cwd, ".chorux", "plugins");
  const skillsDir = join(cwd, ".chorux", "skillpacks");
  const plugin = (version: string, byte: string) => ({
    id: "demouser/demo", version, source: { url: "https://github.com/demouser/demo", commit: byte.repeat(40) },
    contentHash: "sha256:" + byte.repeat(64),
  });
  const v1 = plugin("1.0.0", "a");
  const v2 = plugin("2.0.0", "b");
  const pluginCatalog = { schemaVersion: 1, entries: [v1, v2] };
  const skill = (version: string) => ({
    manifest: { schemaVersion: 1, kind: "skill", id: "handoff", version, name: "Handoff", description: "Review handoff.",
      publisher: "demouser", review: { status: "approved", reviewedBy: "Fixture curator", reviewedAt: "2026-11-26T00:00:00.000Z" },
      guide: { topic: "harness" } },
    files: {},
  });
  try {
    mkdirSync(pluginDir, { recursive: true });
    mkdirSync(skillsDir, { recursive: true });
    const pluginPath = join(pluginDir, "catalog.json");
    writeFileSync(pluginPath, encode(pluginCatalog));
    expect(catalogPluginFor(cwd, v1).catalogTrust).toBe("unverified");
    expect(() => catalogPluginFor(cwd, { ...v1, contentHash: "sha256:" + "c".repeat(64) })).toThrow("Refresh");
    writeFileSync(pluginPath, encode(signCatalog("plugins", header, encode(pluginCatalog), privatePem)));
    expect(pluginCatalogFor(cwd).entries.map(({ version }) => version)).toEqual(["1.0.0", "2.0.0"]);
    expect(catalogPluginFor(cwd, v2)).toMatchObject({ catalogTrust: "catalog", source: { ref: v2.source.commit } });

    const skillPath = join(skillsDir, "catalog.json");
    expect((await skillPackServiceFor(cwd).list()).some(({ target }) => target.id === "handoff")).toBe(false);
    writeFileSync(skillPath, encode(signCatalog("skillpacks", header, encode([skill("1.0.0")]), privatePem)));
    expect((await skillPackServiceFor(cwd).list()).some(({ target }) => target.id === "handoff")).toBe(true);
    expect(skillPackCatalogStatus(cwd).catalogSignature).toEqual(header);
    writeFileSync(skillPath, encode({ ...signCatalog("skillpacks", header, encode([]), privatePem), revision: 20 }));
    expect((await skillPackServiceFor(cwd).list()).map(({ target }) => target.id)).toEqual(["starter-engineering"]);
    expect(skillPackCatalogStatus(cwd).catalogError).toContain("does not match");
  } finally {
    if (previous === undefined) delete process.env.CHORUX_TRUSTED_CATALOG_KEYS;
    else process.env.CHORUX_TRUSTED_CATALOG_KEYS = previous;
    rmSync(cwd, { recursive: true, force: true });
  }
});
