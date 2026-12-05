import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEcosystemImport, scanEcosystem } from "../src/ecosystem-import";

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

describe("ecosystem import", () => {
  test("scans CLAUDE.md and Cursor skills and imports idempotently", () => {
    root = mkdtempSync(join(tmpdir(), "chorux-eco-"));
    writeFileSync(join(root, "CLAUDE.md"), "# Project Rules\nAlways run bun test.\n");
    mkdirSync(join(root, ".cursor", "skills", "deploy-app"), { recursive: true });
    writeFileSync(
      join(root, ".cursor", "skills", "deploy-app", "SKILL.md"),
      "---\nname: deploy-app\ndescription: Deploy cleanly\n---\n# Deploy\n",
    );
    mkdirSync(join(root, ".claude", "skills", "native-claude-skill"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "skills", "native-claude-skill", "SKILL.md"),
      "---\nname: native-claude-skill\ndescription: Already discovered natively\n---\n# Claude\n",
    );

    const scan1 = scanEcosystem(root);
    expect(scan1.rules.some((r) => r.label === "CLAUDE.md" && !r.imported)).toBe(true);
    expect(scan1.skills.some((s) => s.name === "deploy-app" && !s.alreadyInstalled)).toBe(true);
    expect(scan1.skills.some((s) => s.name === "native-claude-skill" && s.alreadyInstalled)).toBe(true);

    const imp1 = applyEcosystemImport(root, { rules: true, skills: true, mcp: false });
    expect(imp1.importedRules).toContain("CLAUDE.md");
    expect(imp1.importedSkills).toContain("deploy-app");
    expect(existsSync(join(root, ".chorux", "AGENT.md"))).toBe(true);
    expect(existsSync(join(root, ".chorux", "skills", "deploy-app", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(root, ".chorux", "AGENT.md"), "utf8")).toContain("Always run bun test.");

    const imp2 = applyEcosystemImport(root, { rules: true, skills: true, mcp: false });
    expect(imp2.importedRules).toEqual([]);
    expect(imp2.importedSkills).toEqual([]);
  });
});
