export interface PlannedWorker {
  id: string;
  title: string;
  task: string;
  dependencies: string[];
  writeScope: string[];
  focusFiles?: string[];
  tokenBudget?: number;
}

function strings(raw: unknown, limit: number, validate: (value: string) => boolean): string[] | undefined {
  if (!Array.isArray(raw) || raw.length > limit || raw.some((value) => typeof value !== "string" || !validate(value))) return undefined;
  return [...new Set(raw as string[])];
}

const validId = (value: string) => /^[a-z][a-z0-9_-]{0,39}$/.test(value);
const scope = (value: string) => value.length > 0 && value.length <= 180 && /^[a-z0-9_@./*-]+$/i.test(value)
  && !value.startsWith("/") && !value.split("/").some((part) => part === "" || part === "." || part === ".." || part === ".git");

export function understandPlan(input: unknown, maxWorkers: number): PlannedWorker[] {
  if (!Array.isArray(input) || !input.length || input.length > maxWorkers) throw new Error(`Plan must contain 1–${maxWorkers} workers.`);
  const nodes = input.map((entry: unknown): PlannedWorker => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Each plan step must be an object.");
    const raw = entry as Partial<Record<keyof PlannedWorker, unknown>>;
    if (typeof raw.id !== "string" || !validId(raw.id)) throw new Error("Every plan step needs a stable lowercase ID.");
    if (typeof raw.title !== "string" || !raw.title.trim() || raw.title.length > 120) throw new Error(`Invalid title for step ${raw.id}.`);
    if (typeof raw.task !== "string" || !raw.task.trim() || raw.task.length > 4000) throw new Error(`Invalid task for step ${raw.id}.`);
    const dependencies = strings(raw.dependencies, maxWorkers, validId);
    const writeScope = strings(raw.writeScope, 16, scope);
    if (!dependencies || !writeScope) throw new Error(`Invalid dependencies or write scope for step ${raw.id}.`);
    const focusFiles = raw.focusFiles !== undefined ? strings(raw.focusFiles, 16, scope) : undefined;
    if (raw.focusFiles !== undefined && !focusFiles) throw new Error(`Invalid focusFiles for step ${raw.id}.`);
    const tokenBudget = raw.tokenBudget ?? undefined;
    if (tokenBudget !== undefined && (typeof tokenBudget !== "number" || !Number.isSafeInteger(tokenBudget)
      || tokenBudget < 12_000 || tokenBudget > 120_000)) {
      throw new Error(`Step ${raw.id} needs a token budget from 12,000 to 120,000.`);
    }
    return { id: raw.id, title: raw.title.trim(), task: raw.task.trim(), dependencies, writeScope, ...(focusFiles ? { focusFiles } : {}), tokenBudget };
  });
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length) throw new Error("Plan step IDs must be unique.");
  const visiting = new Set<string>();
  const seen = new Set<string>();
  function visit(node: PlannedWorker) {
    if (seen.has(node.id)) return;
    if (visiting.has(node.id)) throw new Error(`Plan has a dependency cycle at ${node.id}.`);
    visiting.add(node.id);
    for (const id of node.dependencies) {
      const dependency = byId.get(id);
      if (!dependency) throw new Error(`Step ${node.id} depends on unknown step ${id}.`);
      visit(dependency);
    }
    visiting.delete(node.id);
    seen.add(node.id);
  }
  nodes.forEach(visit);
  return nodes;
}
