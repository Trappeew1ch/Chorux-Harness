import { DIFF_REVIEW_POLICY } from "@chorux/core";
import vm from "node:vm";
import { readdirSync, statSync } from "node:fs";
import {
  type AgentRunResult, type AgentSpec, type ChoruxEvent, type RunCheck, type SwarmRunInfo, type SwarmWorkerInfo,
  Semaphore, id, now,
} from "@chorux/core";
import type { Storage } from "@chorux/storage";
import { mailboxHub } from "@chorux/tools";
import { ScopeLocks, withTimeout } from "./locks";
import { WorktreeManager, type WorktreeInfo } from "./worktree";
import { understandPlan, type PlannedWorker } from "./plan";

export interface UltracodeAgentOptions {
  sessionId: string;
  cwd: string;
  allowedTools?: string[];
  maxTurns?: number;
  signal?: AbortSignal;
  onSessionCreated?: (childSessionId: string) => void;
}

export interface UltracodeDeps {
  storage: Storage;
  cwd: string;
  runAgent: (spec: AgentSpec, opts: UltracodeAgentOptions) => Promise<AgentRunResult>;
  emit: (e: ChoruxEvent) => void;
  diff?: () => string | Promise<string>;
  maxConcurrent?: number;
  maxTotal?: number;
  /** Per-run base ref for isolated worktrees. */
  worktreeBaseRef?: string;
  /** Maximum specs accepted by one runTeam call (guard against runaway scripts). */
  maxTeam?: number;
}

export interface UltracodeRunOptions {
  script?: string;
  name?: string;
  args?: Record<string, unknown>;
  requireVerification?: boolean;
  repairVerification?: boolean;
  reviewChecks?: boolean;
  timeoutMs?: number;
}

export interface UltracodeResult {
  run: SwarmRunInfo;
  summary: string;
  verified: boolean;
  filesTouched: string[];
  verifierReport?: string;
  checks: RunCheck[];
}

interface SandboxApi {
  spawnAgent(spec: AgentSpec): Promise<AgentRunResult>;
  runTeam(specs: AgentSpec[]): Promise<AgentRunResult[]>;
  runPlan(steps: unknown): Promise<AgentRunResult[]>;
  verifyDiff(opts?: { focus?: string }): Promise<AgentRunResult>;
  sendMessage(from: string, to: string, text: string): void;
  drainMessages(agentId: string): unknown[];
  log(...args: unknown[]): void;
  args: Record<string, unknown>;
}

export const DEFAULT_SCRIPT = String.raw`
const task = args.task || "Continue the current objective.";
const dirs = Array.isArray(args.dirs) ? args.dirs : [];
const files = Array.isArray(args.files) ? args.files : [];

// One planner decides whether this is a conversation/idea or real repo work.
// This is the guard against spinning up a survey fleet for "what do you think?".
const planner = await spawnAgent({
  role: "Planner",
  label: "plan the approach",
  prompt: [
    "You are the planning lead for this request.",
    "Decide whether it needs code changes or is a discussion/idea/answer.",
    "",
    "Request:",
    task,
    "",
    "Workspace directories: " + (dirs.join(", ") || "(none)"),
    "Root files: " + (files.join(", ") || "(none)"),
    "",
    "Use RepoMap/FindSymbol/Read/Glob/Grep only if you need to identify the relevant directory and exact files.",
    "Return ONLY a JSON object:",
    '{"mode":"answer"|"build","dirs":["dir1"],"answer":"...","plan":"...","work":[{"id":"part","title":"Short task","task":"Concrete acceptance criteria","dependencies":[],"writeScope":["src/part/**"],"focusFiles":["src/part/file.ts"]}]}',
    "",
    "Rules:",
    '- mode "answer" for questions, ideas, brainstorming, explanations, reviews of what exists, or any request that should be discussed before editing.',
    '- mode "build" only when the user clearly wants files created or changed now.',
    '- dirs must be a subset of the workspace directories above (max 2, only relevant ones).',
    '- For "answer", put the complete, concrete answer in "answer" (markdown allowed).',
    '- For "build", put a short implementation plan in "plan".',
    '- For substantial changes in a Git project, set work to up to four concrete worker steps. Include dependencies on shared contracts, narrow repo-relative writeScope globs, and optional exact focusFiles so workers skip redundant repo scanning.',
    '- For a focused single change, omit work. A read-only step uses an empty writeScope.',
  ].join("\n"),
  tools: ["Read", "Glob", "Grep", "RepoMap", "FindSymbol"],
  writeScope: [],
  maxTurns: 8,
});

if (!planner.ok) throw new Error(planner.error || "Planning worker failed");

function parseDecision(text) {
  const raw = String(text || "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const value = JSON.parse(raw.slice(start, end + 1));
      if (value && (value.mode === "answer" || value.mode === "build")) return value;
    } catch { /* not JSON */ }
  }
  return null;
}

const decision = parseDecision(planner.summary);
const build = /(implement|build|fix|create|edit|write|refactor|сделай|исправ|добав|созда|переделай|почини|напиши)/i.test(task);

if (decision && decision.mode === "answer") {
  return { summary: decision.answer || planner.summary, answerOnly: true };
}
if (!decision && !build) {
  return { summary: planner.summary, answerOnly: true };
}

if (Array.isArray(decision?.work) && decision.work.length) {
  const results = await runPlan(decision.work);
  if (results.some((result) => !result.ok)) throw new Error(results.find((result) => !result.ok).error || "A planned step was blocked.");
  return { summary: results.map((result) => result.summary).join("\n\n").slice(0, 10000) };
}

// Survey only the directories the planner actually named, never the whole workspace.
const relevant = decision && Array.isArray(decision.dirs)
  ? decision.dirs.filter((d) => dirs.includes(d)).slice(0, 2)
  : [];

const recon = relevant.length
  ? await runTeam(relevant.map((dir) => ({
      role: "Explore",
      label: "survey " + dir,
      prompt: "Read-only reconnaissance for this request:\n" + task + "\n\nMap the directory '" + dir + "': key files, entry points, conventions, risks. Return a compact report with exact paths. Do not edit anything.",
      tools: ["Read", "Glob", "Grep", "RepoMap", "FindSymbol"],
      writeScope: [],
      maxTurns: 6,
    })))
  : [];
const findings = recon.filter((r) => r.ok).map((r) => r.summary).join("\n\n").slice(0, 6500);

const impl = await spawnAgent({
  role: "general",
  label: "implement",
  prompt: "Implement this request in the current repository:\n" + task
    + (decision && decision.plan ? "\n\nPlan:\n" + decision.plan : "")
    + (findings ? "\n\nReconnaissance:\n" + findings : "")
    + "\n\nEdit the files directly. Follow existing conventions. Run the project's verification (build/tests) and fix failures. Do not stop at a plan.",
  writeScope: ["**/*"],
  maxTurns: 24,
});
if (!impl.ok) throw new Error(impl.error || "Implementation worker failed");

return { summary: impl.summary };
`;

/** Normalize persisted terminal runs, including snapshots saved before workers acknowledged an abort. */
export function settleUnfinishedWorkers(run: SwarmRunInfo): SwarmRunInfo {
  if (run.state === "running") return run;
  const reason = run.error ?? "The parent run ended before this worker finished.";
  const workers = run.workers.map((worker): SwarmWorkerInfo =>
    worker.state === "queued" || worker.state === "running"
      ? { ...worker, state: "cancelled", progress: undefined, error: reason, endedAt: run.endedAt }
      : worker);
  return { ...run, workers, stats: {
    ...run.stats,
    done: workers.filter((worker) => worker.state === "done").length,
    failed: workers.filter((worker) => worker.state === "failed" || worker.state === "cancelled").length,
  } };
}

export class UltracodeRuntime {
  private locks = new ScopeLocks();
  private worktrees: WorktreeManager;
  private runs = new Map<string, SwarmRunInfo>();
  private cancelled = new Set<string>();
  private runAborts = new Map<string, AbortController>();

  constructor(private deps: UltracodeDeps) {
    this.worktrees = new WorktreeManager(deps.cwd, undefined, { baseRef: deps.worktreeBaseRef });
  }

  getRun(runId: string): SwarmRunInfo | undefined { return this.runs.get(runId); }
  listRuns(): SwarmRunInfo[] { return [...this.runs.values()]; }
  worktreeManager(): WorktreeManager { return this.worktrees; }
  updateWorkerStatus(runId: string, workerId: string, status: "todo" | "in-review" | "done", note: string): SwarmWorkerInfo | undefined {
    const worker = this.runs.get(runId)?.workers.find((item) => item.id === workerId);
    if (!worker) return undefined;
    worker.status = status;
    worker.statusNote = note.slice(0, 2000);
    worker.unread = false;
    this.emit({ type: "swarm.worker", runId, worker });
    return worker;
  }

  /** Stop scheduling new workers and abort every in-flight worker. */
  cancel(sessionId: string): boolean {
    let cancelled = false;
    for (const run of this.runs.values()) {
      if (run.sessionId !== sessionId || run.state !== "running") continue;
      this.cancelled.add(run.id);
      run.error = "Aborted by user";
      this.runAborts.get(run.id)?.abort();
      cancelled = true;
    }
    return cancelled;
  }

  private emit(event: ChoruxEvent): void { this.deps.emit(event); }

  async run(sessionId: string, task: string, opts: UltracodeRunOptions = {}): Promise<UltracodeResult> {
    const dirs = listTopDirs(this.deps.cwd);
    const files = listRootFiles(this.deps.cwd);
    const script = opts.script ?? DEFAULT_SCRIPT;

    const run: SwarmRunInfo = {
      id: id("swarm"), sessionId,
      scriptName: opts.name ?? (opts.script ? "custom" : "survey-implement-verify"),
      state: "running", workers: [], startedAt: now(),
      stats: { total: 0, done: 0, failed: 0, maxConcurrent: this.deps.maxConcurrent ?? 4 },
    };
    this.runs.set(run.id, run);
    const runAbort = new AbortController();
    this.runAborts.set(run.id, runAbort);
    this.emit({ type: "swarm.run", run });

    const semaphore = new Semaphore(this.deps.maxConcurrent ?? 4);
    const maxTotal = this.deps.maxTotal ?? 24;
    let total = 0;
    let verified = false;
    let verificationAttempted = false;
    let answerOnly = false;
    let scriptReturn: unknown;
    let verifierReport: string | undefined;
    let blockingFindings: string | undefined;
    let repairReport: string | undefined;
    let integration: WorktreeInfo | undefined;
    let integrationFailed = false;
    let planStarted = false;
    let planInProgress = false;
    let verifiedIntegrationCommit: string | undefined;
    let integrationChecks: RunCheck[] | undefined;
    let originalBranch: string | undefined;
    const results: AgentRunResult[] = [];
    const latestChecks = () => {
      if (integrationChecks) return integrationChecks;
      const checks = new Map<string, RunCheck>();
      for (const result of results) {
        for (const check of result.checks ?? []) checks.set(check.key ?? check.kind, check);
      }
      return [...checks.values()];
    };

    const spawnWorker = async (spec: AgentSpec, step?: PlannedWorker, target?: WorktreeInfo): Promise<AgentRunResult> => {
      if (this.cancelled.has(run.id) || runAbort.signal.aborted) {
        return { ok: false, summary: "Ultracode run aborted.", filesTouched: [], tokensIn: 0, tokensOut: 0, error: "Aborted by user" };
      }
      total++;
      if (total > maxTotal) throw new Error(`Ultracode total-worker cap (${maxTotal}) reached`);
      const worker: SwarmWorkerInfo = {
        id: id("worker"), runId: run.id, role: spec.role,
        label: spec.label ?? spec.role, state: "queued", model: spec.model,
        tokensIn: 0, tokensOut: 0, planStepId: step?.id,
      };
      run.workers.push(worker);
      run.stats.total = run.workers.length;
      this.emit({ type: "swarm.worker", runId: run.id, worker });

      const release = await semaphore.acquire();
      if (this.cancelled.has(run.id) || runAbort.signal.aborted) {
        release();
        if (!run.endedAt) {
          worker.state = "cancelled";
          worker.error = "Aborted by user";
          worker.endedAt = now();
          this.emit({ type: "swarm.worker", runId: run.id, worker });
        }
        return { ok: false, summary: "Ultracode run aborted.", filesTouched: [], tokensIn: 0, tokensOut: 0, error: "Aborted by user" };
      }
      worker.state = "running";
      worker.startedAt = now();
      worker.label = spec.label ?? spec.role;
      this.emit({ type: "swarm.worker", runId: run.id, worker });

      const releaseLocks = await this.locks.acquire(worker.id, spec.writeScope ?? []);
      let worktree: WorktreeInfo | undefined;
      let cwd = target?.path ?? this.deps.cwd;
      try {
        runAbort.signal.throwIfAborted();
        if (spec.isolation === "worktree" && this.worktrees.isGitRepo()) {
          worktree = await this.worktrees.createAsync(worker.id, {
            startFrom: target?.branch,
            signal: runAbort.signal,
            onProgress: (progress) => {
              worker.progress = progress.message;
              worker.worktreeId = worker.id;
              worker.worktreePath = progress.path;
              this.emit({ type: "swarm.worker", runId: run.id, worker });
            },
          });
          cwd = worktree.path;
        }
        const result = await this.deps.runAgent(spec, {
          sessionId, cwd, allowedTools: spec.tools, maxTurns: spec.maxTurns,
          signal: runAbort.signal,
          onSessionCreated: (childSessionId) => {
            worker.sessionId = childSessionId;
            worker.progress = undefined;
            this.emit({ type: "swarm.worker", runId: run.id, worker });
          },
        });
        if (run.endedAt) return result;
        worker.tokensIn += result.tokensIn;
        worker.tokensOut += result.tokensOut;
        worker.model = result.model ?? spec.model;
        worker.state = result.ok ? "done" : "failed";
        if (runAbort.signal.aborted && !result.ok) worker.state = "cancelled";
        worker.error = result.error;
        worker.resultPreview = result.summary.slice(0, 600);
        worker.progress = undefined;
        worker.status = "todo";
        worker.statusNote = "";
        worker.unread = true;
        for (const f of result.filesTouched) worker.currentFile = f;
        if (worktree && result.ok && !runAbort.signal.aborted) {
          const merge = this.worktrees.commitAndMerge(worktree, `chorux(${spec.role}): ${spec.label ?? spec.role}`,
            { into: target, scope: step?.writeScope ?? spec.writeScope });
          if (!merge.merged) {
            if (target) {
              integrationFailed = true;
              if (run.integration) {
                run.integration.state = merge.conflicts?.length ? "conflicted" : "unverified";
                run.integration.detail = merge.detail;
              }
            }
            result.ok = false;
            result.error = `${result.error ? result.error + "; " : ""}${merge.detail}`;
            result.summary += `\n\n[worktree] ${merge.detail}`;
            worker.state = "failed";
            worker.error = merge.detail;
            if (merge.conflicts?.length) {
              this.emit({ type: "worktree.conflicts", sessionId, worktreeId: target?.id ?? worktree.id, conflicts: merge.conflicts });
            }
          }
        }
        if (!result.ok) run.stats.failed++;
        else run.stats.done++;
        results.push(result);
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const result: AgentRunResult = { ok: false, summary: `Worker failed: ${message}`, filesTouched: [], tokensIn: 0, tokensOut: 0, error: message };
        if (!run.endedAt) {
          worker.state = runAbort.signal.aborted ? "cancelled" : "failed";
          worker.error = message;
          run.stats.failed++;
          results.push(result);
        }
        return result;
      } finally {
        releaseLocks();
        release();
        if (!run.endedAt) {
          worker.endedAt = now();
          run.stats.tokens = (run.stats.tokens ?? 0) + worker.tokensIn + worker.tokensOut;
          this.emit({ type: "swarm.worker", runId: run.id, worker });
        }
      }
    };

    const verifyDiff = async (verifyOpts: { focus?: string } = {}): Promise<AgentRunResult> => {
      if (planInProgress) throw new Error("Wait for the planned workers to finish before verifying the integration.");
      verificationAttempted = true;
      verifiedIntegrationCommit = undefined;
      const before = integration ? this.worktrees.readIntegration(integration) : undefined;
      const diff = before ? before.diff : await this.deps.diff?.() ?? "";
      const runChecks = Boolean(opts.reviewChecks || integration);
      blockingFindings = undefined;
      if ((opts.name === "ship" || opts.name === "review") && !diff.trim()) {
        verifierReport = "No local changes to review.";
        return { ok: false, summary: verifierReport, error: verifierReport, filesTouched: [], tokensIn: 0, tokensOut: 0 };
      }
      const excerpt = diff.length > 24_000
        ? diff.slice(0, 12_000) + "\n[Diff excerpt. Read the affected files before deciding.]\n" + diff.slice(-12_000)
        : diff;
      const result = await spawnWorker({
        role: "Verifier",
        label: "adversarial verifier",
        prompt: [
          `Independent review policy v${DIFF_REVIEW_POLICY.version}. ${DIFF_REVIEW_POLICY.instruction}`,
          "Use the final line VERDICT: PASS or VERDICT: FAIL. If you cannot establish whether the changes are ready, return FAIL and explain the blocker.",
          runChecks ? "Run the smallest relevant existing project checks. Do not edit files, publish, approve, or merge. A relevant failing check means FAIL." : "",
          "Task: " + (verifyOpts.focus ?? task).slice(0, 4000),
          ...latestChecks().filter((check) => !check.passed).map((check) => "Recorded failing check: " + check.kind),
          "Diff:\n" + (excerpt || "(empty)"),
        ].filter(Boolean).join("\n\n"),
        tools: runChecks ? ["Read", "Glob", "Grep", "Bash"] : ["Read", "Glob", "Grep"],
        writeScope: [],
        maxTurns: runChecks ? 12 : 8,
      }, undefined, integration);
      const verdicts = [...result.summary.matchAll(/^\s*VERDICT:[ \t]*(PASS|FAIL)\b/gim)];
      const verdict = verdicts.length === 1 ? verdicts[0][1].toUpperCase() : undefined;
      if (integration) integrationChecks = result.checks ?? [];
      const failedChecks = latestChecks().filter((check) => !check.passed);
      const after = integration ? this.worktrees.readIntegration(integration) : undefined;
      const integrationProof = !integration || Boolean(!integrationFailed && before?.clean && after?.clean
        && before.commit === after.commit && integrationChecks?.some((check) => check.passed));
      const evidenceFailed = failedChecks.length > 0 || !integrationProof;
      verified = result.ok && verdict === "PASS" && !evidenceFailed;
      if (verified && integration && after && run.integration) {
        verifiedIntegrationCommit = after.commit;
        run.integration = { ...run.integration, commit: after.commit, state: "ready" };
      } else if (run.integration?.state === "assembling") {
        run.integration.state = "unverified";
        run.integration.detail = "The assembled commit still needs a passing project check and independent review.";
      }
      if (result.ok && (verdict === "FAIL" || evidenceFailed)) {
        blockingFindings = result.summary.slice(0, 3200)
          + (failedChecks.length ? "\nRecorded failing checks: " + failedChecks.map((check) => check.kind).join(", ") : "")
          + (!integrationProof ? "\nThe integration commit needs a passing foreground check on its unchanged checkout." : "");
      }
      verifierReport = result.ok && verdict
        ? result.summary
        : "Review could not be confirmed: " + (result.error ?? result.summary);
      if (evidenceFailed && verdict === "PASS") verifierReport += "\nA recorded project check failed.";
      return verified ? result : { ...result, ok: false, error: verifierReport.slice(0, 600) };
    };

    const maxTeam = this.deps.maxTeam ?? 8;
    const runPlan = async (input: unknown): Promise<AgentRunResult[]> => {
      if (planStarted) throw new Error("This run already has a worker plan.");
      if (verificationAttempted) throw new Error("Declare the worker plan before verifying changes.");
      const plan = understandPlan(input, Math.min(maxTeam, maxTotal - total - 1));
      planStarted = true;
      run.plan = plan.map(({ id, title, dependencies, writeScope, tokenBudget }) => ({
        id, title, dependencies, writeScope, tokenBudget,
      }));
      this.emit({ type: "swarm.run", run });
      const writers = plan.filter((step) => step.writeScope.length);
      if (writers.length && this.worktrees.isGitRepo()) {
        originalBranch = this.worktrees.projectBranch();
        integration = await this.worktrees.createAsync(id("integration"), { signal: runAbort.signal });
        run.integration = { id: integration.id, path: integration.path, branch: integration.branch,
          base: integration.base, targetBranch: originalBranch, state: "assembling" };
        this.emit({ type: "swarm.run", run });
      } else if (writers.length > 1) {
        throw new Error("Multiple planned writers require a Git checkout for isolated integration.");
      }
      planInProgress = true;

      const steps = new Map(plan.map((step) => [step.id, step]));
      const running = new Map<string, Promise<AgentRunResult>>();
      const launch = (step: PlannedWorker): Promise<AgentRunResult> => {
        const earlier = running.get(step.id);
        if (earlier) return earlier;
        const promise = (async () => {
          const dependencies = await Promise.all(step.dependencies.map((id) => launch(steps.get(id)!)));
          const failed = dependencies.findIndex((result) => !result.ok);
          if (failed >= 0 || runAbort.signal.aborted) {
            const error = failed >= 0 ? `Dependency ${step.dependencies[failed]} did not complete.` : "Aborted by user";
            return { ok: false, error, summary: error, filesTouched: [], tokensIn: 0, tokensOut: 0 };
          }
          const context = dependencies.map((result, index) => `${step.dependencies[index]}: ${result.summary.slice(0, 1200)}`).join("\n");
          const spec: AgentSpec = {
            role: step.writeScope.length ? "general" : "Explore", label: step.title,
            prompt: `Task: ${task}\n\nStep: ${step.task}`
              + (context ? "\n\nCompleted dependencies:\n" + context : "")
              + (step.writeScope.length ? "\n\nWrite scope: " + step.writeScope.join(", ") : "\n\nRead-only step."),
            writeScope: step.writeScope, focusFiles: step.focusFiles, isolation: integration ? "worktree" : undefined,
            tools: step.writeScope.length ? undefined : ["Read", "Glob", "Grep", "RepoMap", "FindSymbol"], tokenBudget: step.tokenBudget,
          };
          return spawnWorker(spec, step, integration);
        })();
        running.set(step.id, promise);
        return promise;
      };
      try {
        const output = await Promise.all(plan.map(launch));
        integrationFailed ||= output.some((result) => !result.ok);
        if (integrationFailed && run.integration?.state === "assembling") run.integration.state = "unverified";
        return output;
      } finally { planInProgress = false; }
    };
    const api: SandboxApi = {
      spawnAgent: (spec) => spawnWorker(spec, undefined, integration),
      runTeam: (specs) => {
        const accepted = specs.slice(0, maxTeam);
        if (specs.length > accepted.length) {
          this.emit({
            type: "preview.console", sessionId, level: "warn",
            text: `runTeam capped at ${maxTeam} workers (requested ${specs.length}).`,
          });
        }
        return Promise.all(accepted.map((s) => spawnWorker(s, undefined, integration)));
      },
      verifyDiff,
      runPlan,
      sendMessage: (from, to, text) => { mailboxHub.send(from, to, text); },
      drainMessages: (agentId) => mailboxHub.drain(agentId),
      log: (...args) => {
        this.emit({ type: "preview.console", sessionId, level: "log", text: args.map(String).join(" ").slice(0, 2000) });
      },
      args: { task, dirs: opts.args?.dirs ?? dirs, files: opts.args?.files ?? files, ...opts.args },
    };

    let scriptError: string | undefined;
    try {
      const sandbox = createSandbox(api);
      const source = `(async () => {\n${script}\n})()`;
      const execution = vm.runInContext(source, sandbox, { timeout: 10_000, filename: `${run.scriptName}.ts` });
      const scriptResult = await withTimeout(Promise.resolve(execution), opts.timeoutMs ?? 30 * 60_000, "Ultracode script");
      scriptReturn = scriptResult;
      if (planInProgress) throw new Error("The workflow returned before its plan completed. Await runPlan.");
      const answerOnlyResult = Boolean(scriptResult && typeof scriptResult === "object" && (scriptResult as { answerOnly?: unknown }).answerOnly === true);
      answerOnly = answerOnlyResult;
      if ((integration || opts.requireVerification !== false) && !verified && !verificationAttempted && !answerOnlyResult && !this.cancelled.has(run.id) && !runAbort.signal.aborted) {
        await verifyDiff({ focus: task });
      }
      if (!integration && !verified && blockingFindings && (opts.repairVerification ?? !opts.script) && !runAbort.signal.aborted) {
        const repaired = await spawnWorker({
          role: "Repair", label: "fix review findings", writeScope: ["**/*"], maxTurns: 12,
          prompt: "Fix only confirmed blockers within the requested scope. Run the relevant checks again. If blocked, report the evidence.\n\nTask: "
            + task.slice(0, 4000) + "\n\nReview:\n" + blockingFindings,
        });
        if (repaired.ok) {
          repairReport = repaired.summary;
          await verifyDiff({ focus: task });
        }
      }
      if (verified && integration && run.integration && verifiedIntegrationCommit && !runAbort.signal.aborted) {
        const snapshot = this.worktrees.readIntegration(integration);
        if (!snapshot.clean || snapshot.commit !== verifiedIntegrationCommit) {
          verified = false;
          run.integration.state = "unverified";
          run.integration.detail = "The integration checkout changed after verification.";
        } else {
          const applied = this.worktrees.applyIntegration(integration, originalBranch, verifiedIntegrationCommit);
          run.integration.state = applied.merged ? "applied" : "ready";
          run.integration.detail = applied.detail;
        }
      }
      const needsReview = Boolean(integration) || (!answerOnly && opts.requireVerification !== false);
      run.state = this.cancelled.has(run.id) || (needsReview && !verified) ? "failed" : "done";
      if (needsReview && !verified) run.error = "The changes did not pass review.";
      if (this.cancelled.has(run.id)) run.error = "Aborted by user";
    } catch (err) {
      const stopped = this.cancelled.has(run.id);
      if (!stopped) scriptError = err instanceof Error ? err.message : String(err);
      run.error = stopped ? "Aborted by user" : scriptError;
      run.state = "failed";
      if (run.integration?.state === "assembling") run.integration.state = "unverified";
      if (!stopped) this.emit({ type: "error", sessionId, message: `Ultracode orchestrator failed: ${scriptError}` });
    } finally {
      run.endedAt = now();
      if (this.cancelled.has(run.id) && run.state === "running") {
        run.state = "failed";
        run.error = run.error ?? "Aborted by user";
      }
      // A timeout or an early script return must not leave workers running.
      runAbort.abort();
      Object.assign(run, settleUnfinishedWorkers(run));
      this.runAborts.delete(run.id);
      this.cancelled.delete(run.id);
      this.emit({ type: "swarm.run", run });
    }

    const summary = this.summarize(run, task, results, verified, verifierReport, scriptError, answerOnly, scriptReturn, Boolean(opts.script && opts.name !== "ship" && opts.name !== "review"));
    const reviewNote = !verified && verifierReport && !scriptError ? "\n\n## Outstanding review\n" + verifierReport : "";
    const repairNote = repairReport ? "\n\n## Fixes after review\n" + repairReport : "";
    const integrationNote = run.integration ? `\n\nIntegration branch: ${run.integration.branch} · ${run.integration.state}`
      + (run.integration.detail ? "\n" + run.integration.detail : "") : "";
    return {
      run, summary: summary + repairNote + reviewNote + integrationNote, verified, verifierReport, checks: latestChecks(),
      filesTouched: [...new Set(results.flatMap((result) => result.filesTouched))],
    };
  }

  private summarize(
    run: SwarmRunInfo,
    task: string,
    results: AgentRunResult[],
    verified: boolean,
    verifierReport: string | undefined,
    scriptError: string | undefined,
    answerOnly: boolean,
    scriptReturn: unknown,
    customScript: boolean,
  ): string {
    if (run.error === "Aborted by user") return "Stopped by user.";
    const scriptSummary = scriptReturn && typeof scriptReturn === "object"
      && typeof (scriptReturn as { summary?: unknown }).summary === "string"
      ? (scriptReturn as { summary: string }).summary
      : undefined;
    const failed = run.workers.filter((w) => w.state === "failed" || w.state === "cancelled");

    // A discussion/idea run is just the answer — no fleet internals.
    if (answerOnly && scriptSummary) return scriptSummary;

    // The default/generated script reports in the user's terms. The worker
    // list stays in the Swarm tab; only failures are worth surfacing here.
    if (!customScript && scriptSummary && !scriptError) {
      const review = verified && !/adversarial verification|verdict/i.test(scriptSummary)
        ? `\n\n## Adversarial verification\n${verifierReport ?? "(no report)"}`
        : "";
      const failNote = failed.length
        ? `\n\n${failed.length} subagent${failed.length === 1 ? "" : "s"} did not finish: `
          + failed.slice(0, 4).map((w) => `${w.label}${w.error ? ` — ${w.error.slice(0, 180)}` : ""}`).join("; ")
        : "";
      return scriptSummary + review + failNote;
    }
    if (!customScript && scriptError) {
      const failNote = failed.length
        ? failed.slice(0, 4).map((w) => `- ${w.label}${w.error ? ` — ${w.error.slice(0, 200)}` : ""}`).join("\n")
        : "";
      return `## Ultracode stopped\n${scriptError}\n\n${run.stats.done ?? 0} done · ${run.stats.failed ?? 0} failed`
        + (failNote ? `\n\n${failNote}` : "");
    }

    const lines = [
      `## Ultracode run ${run.id}`,
      `Task: ${task.slice(0, 500)}`,
      `Workers: ${run.workers.length} (done ${run.stats.done ?? 0}, failed ${run.stats.failed ?? 0}, concurrency ${run.stats.maxConcurrent})`,
      ``,
      ...run.workers.slice(0, 40).map((w) =>
        `- ${w.state === "done" ? "✓" : w.state === "failed" ? "✗" : "…"} ${w.role} · ${w.label}${w.currentFile ? ` · ${w.currentFile}` : ""}${w.error ? ` — ${w.error.slice(0, 200)}` : ""}`,
      ),
      run.workers.length > 40 ? `- … ${run.workers.length - 40} more workers` : "",
      ``,
      answerOnly ? "" : verified ? `## Adversarial verification\n${verifierReport ?? "(no report)"}` : `## Adversarial verification\nNOT COMPLETED`,
    ].filter(Boolean);

    if (scriptError) lines.push(``, `## Orchestrator error\n${scriptError}`);

    if (scriptSummary) {
      lines.push(``, scriptSummary);
    } else if (!scriptError) {
      const implementation = results.filter((r) => r.ok && r.summary && !r.summary.startsWith("Worker failed")).slice(-2);
      if (implementation.length) {
        lines.push(``, `## Latest worker report`, implementation.map((r) => r.summary.slice(0, 4000)).join("\n\n"));
      }
    }
    return lines.join("\n");
  }
}

function createSandbox(api: SandboxApi): vm.Context {
  const sandbox = {
    spawnAgent: api.spawnAgent,
    runTeam: api.runTeam,
    runPlan: api.runPlan,
    verifyDiff: api.verifyDiff,
    sendMessage: api.sendMessage,
    drainMessages: api.drainMessages,
    log: api.log,
    args: api.args,
    Promise, JSON, Math, Date, Array, Object, String, Number, Boolean, Error,
    setTimeout: undefined, setInterval: undefined,
    console: { log: api.log, error: api.log, warn: api.log },
    fetch: undefined,
    process: undefined,
    require: undefined,
  };
  const context = vm.createContext(sandbox);
  return context;
}

function listTopDirs(cwd: string): string[] {
  try {
    return readdirSync(cwd)
      .filter((n) => !n.startsWith(".") && n !== "node_modules" && n !== "dist")
      .filter((n) => { try { return statSync(`${cwd}/${n}`).isDirectory(); } catch { return false; } })
      .slice(0, 12);
  } catch { return []; }
}

function listRootFiles(cwd: string): string[] {
  try {
    return readdirSync(cwd).filter((n) => {
      try { return statSync(`${cwd}/${n}`).isFile(); } catch { return false; }
    }).slice(0, 50);
  } catch { return []; }
}
