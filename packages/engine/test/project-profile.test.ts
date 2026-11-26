import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import { directCheck } from "../src/evidence";
import { affectedProjectChecks, projectProfile, verificationTargets } from "../src/project-profile";

test("selects checks for the touched JS package or Python workspace member", () => {
  const root = mkdtempSync(join(tmpdir(), "chorux-check-targets-"));
  const storage = new Storage(":memory:");
  try {
    mkdirSync(join(root, "packages", "web"), { recursive: true });
    mkdirSync(join(root, "python", "worker"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({
      packageManager: "pnpm@10.0.0", workspaces: ["packages/*"], scripts: { test: "vitest run" },
    }));
    const js = join(root, "packages", "web", "package.json");
    writeFileSync(js, JSON.stringify({ scripts: { test: "vitest run", typecheck: "tsc --noEmit", dev: "vite" } }));
    writeFileSync(join(root, "pyproject.toml"), '[tool.uv.workspace]\nmembers = ["python/*"]\n');
    writeFileSync(join(root, "uv.lock"), "version = 1\n");
    writeFileSync(join(root, "python", "worker", "pyproject.toml"), "[tool.pytest.ini_options]\naddopts = '-q'\n[tool.ruff]\n");

    const profile = projectProfile(storage, root);
    expect(affectedProjectChecks(profile, ["packages/web/src/main.ts"]).map((target) => target.command))
      .toEqual(["pnpm run test", "pnpm run typecheck"]);
    expect(affectedProjectChecks(profile, ["python/worker/worker.py"]).map((target) => target.command))
      .toEqual(["uv run --locked pytest", "uv run --locked ruff check ."]);
    expect(affectedProjectChecks(profile, ["package.json"]).map((target) => target.cwd))
      .toEqual(expect.arrayContaining([".", "packages/web", "python/worker"]));
    expect(verificationTargets(storage, root, ["python/worker/worker.py"]))
      .toContain("python/worker → uv run --locked pytest");
    writeFileSync(js, JSON.stringify({ scripts: { "test:unit": "vitest run --dir unit" } }));
    const changed = projectProfile(storage, root);
    expect(changed.signature).not.toBe(profile.signature);
    expect(affectedProjectChecks(changed, ["packages/web/src/main.ts"]).map((target) => target.command)).toEqual(["pnpm run test:unit"]);
  } finally {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("recognizes Python checks launched through their configured runtimes", () => {
  expect(directCheck({ command: "uv run --locked pytest" })?.label).toBe("pytest");
  expect(directCheck({ command: "poetry run pytest tests/unit" })?.label).toBe("pytest");
  expect(directCheck({ command: "python3 -m pytest" })?.label).toBe("pytest");
  expect(directCheck({ command: "uv run --locked ruff check ." })?.label).toBe("ruff");
  expect(directCheck({ command: "python3 -m pytest || true" })).toBeUndefined();
});
