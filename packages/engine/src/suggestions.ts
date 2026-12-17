import type { Suggestion, WorkState } from "@chorux/core";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isNonCodeArtifact } from "./evidence";

export interface SuggestionInput {
  sessionId: string;
  cwd: string;
  toolNames: string[];
  changedFiles: string[];
  previewUrl?: string;
  hasGit?: boolean;
  state?: WorkState;
  demo: boolean;
}

function detectTestCommand(cwd: string): string | null {
  const pkgPath = join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string>; devDependencies?: Record<string, string>; dependencies?: Record<string, string> };
      const scripts = pkg.scripts ?? {};
      if (scripts.test && !scripts.test.includes("no test specified")) return "npm test";
      if (scripts.typecheck) return "npm run typecheck";
      if (pkg.devDependencies?.vitest || pkg.devDependencies?.jest) return "npx vitest run";
      if (pkg.devDependencies?.playwright || pkg.devDependencies?.["@playwright/test"]) return "npx playwright test";
    } catch { /* ignore */ }
  }
  if (existsSync(join(cwd, "Cargo.toml"))) return "cargo test";
  if (existsSync(join(cwd, "pyproject.toml"))) return "pytest";
  return null;
}

export function generateSuggestions(input: SuggestionInput): Suggestion[] {
  const out: Array<Omit<Suggestion, "id">> = [];
  if (!input.changedFiles.length && !input.previewUrl) return [];
  const files = input.changedFiles.map((f) => f.toLowerCase());
  const web = files.some((f) => /\.(html|tsx|jsx|css|vue|svelte)$/.test(f)) || Boolean(input.previewUrl);
  const code = files.some((f) => !isNonCodeArtifact(f));
  const video = files.some((f) => /\.(mp4|mov|webm|mkv|m4v)$/.test(f));
  const docs = files.some((f) => /\.(md|mdx|pdf|docx|xlsx|csv|pptx)$/.test(f));
  const api = files.some((f) => /(api|route|server|handler)/.test(f));
  const testCmd = code ? detectTestCommand(input.cwd) : null;

  if (input.demo) return [];
  if (input.state !== "verified" && input.state !== "done") {
    return [{
      id: `${input.sessionId}_verify_${Date.now().toString(36)}`,
      label: "Review unfinished work", kind: "test",
      prompt: "Check what is still incomplete against the original request. Run the relevant checks, fix issues in scope and report remaining blockers.",
    }];
  }
  if (web && input.state === "verified") {
    out.push({
      label: "Deploy to production", kind: "deploy",
      prompt: "Deploy this project to production. Detect the framework, prepare the build, choose Vercel or Cloudflare Pages, and walk me through only the steps that need my credentials.",
    });
    out.push({
      label: "Check mobile layout", kind: "polish",
      prompt: "Open the live preview at a 390×844 viewport, inspect the responsive layout, fix overflow/tap-target/typography issues, and verify the console stays clean.",
    });
  }
  if (video && !web) {
    out.push({
      label: "Inspect video frames", kind: "polish",
      prompt: "Extract key frames from the rendered video with InspectVideoFrames, review pacing, legibility and visual alignment, and refine if anything looks off.",
    });
  }
  if (docs && !code && !video) {
    out.push({
      label: "Review & tighten", kind: "polish",
      prompt: "Review the generated document critically for clarity, missing angles, and actionable specifics, and tighten anything weak.",
    });
  }
  if (testCmd) {
    out.push({
      label: "Run tests & typecheck", kind: "test",
      prompt: `Run the project's verification (${testCmd}) and fix every failure. Do not stop at reporting: repair the cause, then re-run until green.`,
    });
  }
  if (input.state === "verified" && input.hasGit !== false && input.changedFiles.length > 0 && code) {
    out.push({
      label: "Commit & open a PR", kind: "git",
      prompt: "Review the full diff, group it into a clean commit with a precise message, push the branch, and open a pull request with a summary and a test plan.",
    });
  }
  if (api) {
    out.push({
      label: "Security pass on API", kind: "polish",
      prompt: "Audit the API surface for missing auth, input validation, injection, secret leakage and unsafe CORS. Fix what you find and add focused tests.",
    });
  }
  return out.slice(0, 4).map((s, i) => ({ ...s, id: `${input.sessionId}_sug_${Date.now().toString(36)}_${i}` }));
}
