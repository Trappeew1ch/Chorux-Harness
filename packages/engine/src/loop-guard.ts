import { sha256 } from "@chorux/core";

type Observation = { name: string; input: unknown; fingerprint: string; content: string; isError?: boolean };
type Step = { key: string; target?: string; scratch?: string };
type Signal = "browser" | "cycle" | "probes" | undefined;

// Only compare completed turns. Parallel reads within one batch count once.
// Keep hashes, never the source text or command output.
function summarize(step: Observation): Step {
  const args = step.input as { command?: unknown; file_path?: unknown } | null;
  const command = step.name === "Bash" && typeof args?.command === "string" ? args.command : "";
  const scratch = command.match(/(?:^|[\s"'=])(?:\/private)?\/tmp\/([\w.-]+?)\d*\.(?:[cm]?[jt]s|py|rb|sh)\b/m)?.[1];
  const target = step.name === "Read" && typeof args?.file_path === "string"
    ? args.file_path.split("/").pop()
    : command.match(/(?:^|[\s"'/(])([\w.-]+\.(?:[cm]?[jt]sx?|py|rb|rs|go|java|cpp|swift))(?=["'\s),;]|$)/gm)
      ?.map(part => part.replace(/^[\s"'/(]/, "")).find(file => !command.includes("/tmp/" + file));
  const input = command ? command.trim() : step.fingerprint;
  const output = command ? step.content.replace(/\b\d+(?:\.\d+)?ms\b/g, "<ms>") : step.content;
  return { key: sha256(JSON.stringify([step.name, input, !!step.isError, output])), scratch, target };
}

export class LoopGuard {
  constructor(private readonly bot = false) {}
  private browserFailures: string[] = [];
  private history: Step[] = [];
  warning: Signal;
  stop: Signal;

  reset() {
    this.browserFailures = [];
    this.history = [];
    this.warning = this.stop = undefined;
  }

  observe(batch: Observation[]) {
    if (!batch.length || batch.some(s => !s.isError &&
      ["Edit", "NotebookEdit", "Write", "FileOps", "Wait", "AskUser", "Task"].includes(s.name) && !(this.bot && s.name === "Wait"))) {
      this.reset();
      return;
    }
    // A snapshot, wait or shell inspection between failed actions is not a recovery.
    // Count only known browser failures. Never retain page text or typed values.
    if (this.bot) {
      for (const s of batch) {
        if (s.name !== "Browser") continue;
        const a = s.input as {action?: string; steps?: {action?:string}[]} | null;
        const actions = a?.action === "batch" && Array.isArray(a.steps) ? a.steps : [a];
        if (!s.isError) {
          if (actions.some(t => /^(click|fill|type|upload|press_key|select|drag)$/.test(t?.action ?? ""))) this.browserFailures = [];
          continue;
        }
        let message = s.content;
        try { const parsed = JSON.parse(message); if (typeof parsed?.error === "string") message = parsed.error; } catch {}
        const category = message.match(/profile is busy in another session|Open a page with Browser first|Upload file not found|Click blocked|No element matched|not an editable|Timed out waiting|Invalid input for Browser|Provide a snapshot ref/i)?.[0]?.toLowerCase();
        if (!category) continue;
        this.browserFailures.push(category);
        if (this.browserFailures.length > 6) this.browserFailures.shift();
        const count = this.browserFailures.filter(v => v === category).length;
        if (count >= 2 || this.browserFailures.length >= 4) {
          this.warning = "browser";
          if (count >= 4 || this.browserFailures.length >= 6) this.stop = "browser";
          return;
        }
      }
    }
    const steps = batch.map(summarize);
    const step = steps.length === 1 ? steps[0] : { key: sha256(steps.map(s => s.key).sort().join("")) };
    this.history.push(step);
    if (this.history.length > 20) this.history.shift();
    const recent = this.history;
    const previous = this.warning;
    this.warning = undefined;

    // A, B, A, B … or repeated batches with cosmetic changes to descriptions.
    for (let period = 1; period <= 5 && period * 3 <= recent.length; period++) {
      const pattern = recent.slice(-period);
      if (period > 1 && pattern.every(s => s.key === pattern[0].key)) continue;
      const repeats = (n: number) => recent.length >= period * n &&
        recent.slice(-period * n).every((s, i) => s.key === pattern[i % period].key);
      if (!repeats(3)) continue;
      this.warning = "cycle";
      if (previous === "cycle" && repeats(4)) this.stop = "cycle";
      return;
    }

    // Numbered throwaway scripts interleaved with repeated inspections of one
    // source. Neither a long investigation nor a series of tests alone qualifies.
    if (!step.scratch) return;
    const window = recent.slice(-16);
    const probes = window.filter(s => s.scratch === step.scratch).length;
    const counts = new Map<string, number>();
    for (const { target } of window) if (target) counts.set(target, (counts.get(target) ?? 0) + 1);
    const inspections = Math.max(0, ...counts.values());
    if (probes >= 3 && inspections >= 4) this.warning = "probes";
    if (probes >= 5 && inspections >= 7) this.stop = "probes";
  }
}
