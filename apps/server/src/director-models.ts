import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { findDirector } from "@chorux/engine";
import { isReasoningLevel } from "@chorux/llm";
import type { DirectorModel, DirectorLevel } from "@chorux/core";

export async function cliCatalog(): Promise<DirectorModel[]> {
  const list: DirectorModel[] = [];
  if (findDirector("codex")) {
    try {
      const cache = await Bun.file(join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json")).json();
      for (const m of cache.models) {
        if (m.visibility !== "list" || !m.slug) continue;
        const levels = (m.supported_reasoning_levels ?? []).map((r: { effort: string }) => r.effort).filter(isReasoningLevel);
        list.push({ cli: "codex", source: "Codex", model: m.slug, label: m.display_name || m.slug, levels });
      }
    } catch { /* Fresh CLI installations may not have a model cache yet. */ }
    if (!list.length) list.push({ cli: "codex", source: "Codex", model: "default", label: "Codex default", levels: [] });
  }
  if (findDirector("claude")) {
    for (const model of ["sonnet", "opus", "haiku"]) list.push({
      cli: "claude", source: "Claude Code", model, label: "Claude " + model[0].toUpperCase() + model.slice(1),
      levels: model === "opus" ? ["low","medium","high","xhigh","max"] : model === "sonnet" ? ["low","medium","high"] : [],
    });
  }
  return list;
}

export function parseAgyModels(output: string): DirectorModel[] {
  const groups = new Map<string, DirectorModel>();
  for (const line of output.split(/\r?\n/)) {
    const [model, label] = line.split(/\t+/);
    if (!model || !label || !/^[\w.-]+$/.test(model)) continue;
    const match = /-(low|medium|high|xhigh|max)$/.exec(model);
    const family = match ? model.slice(0, -match[0].length) : model;
    const entry: DirectorModel = groups.get(family) ?? {
      cli: "agy", source: "Antigravity", model, label: match ? label.replace(/ \(\w+\)$/, "") : label, levels: [],
    };
    if (match) {
      const level = match[1] as DirectorLevel;
      (entry.variants ??= {})[level] = model;
      entry.levels.push(level);
      if (level === "medium") entry.model = model;
    }
    groups.set(family, entry);
  }
  const order = ["low","medium","high","xhigh","max"];
  for (const g of groups.values()) g.levels.sort((a,b) => order.indexOf(a) - order.indexOf(b));
  return [...groups.values()];
}

let cached: { until: number; models: Promise<DirectorModel[]> } | undefined;
export function agyCatalog() {
  const path = findDirector("agy");
  if (!path) return Promise.resolve([]);
  if (cached && cached.until > Date.now()) return cached.models;
  const models = (async () => {
    const proc = Bun.spawn([path, "models"], { cwd: tmpdir(), stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), 30000);
    try {
      const output = await new Response(proc.stdout).text();
      if (await proc.exited) throw new Error("Antigravity models unavailable");
      return parseAgyModels(output);
    } finally { clearTimeout(timer); }
  })().catch(() => { cached = undefined; return []; });
  cached = { until: Date.now() + 300000, models };
  return models;
}
