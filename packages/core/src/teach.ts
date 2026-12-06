import { looksLikeSecret } from "./memory";

/* ------------------------------------------------------------------ */
/* Teach mode: record a human run, compile it into a reusable skill     */
/* ------------------------------------------------------------------ */

export type RecordedStepKind = "navigate" | "click" | "type" | "key" | "tab" | "history";

export interface RecordedAction {
  seq: number;
  kind: RecordedStepKind;
  timestamp: number;
  url?: string;
  selector?: string;
  label?: string;
  refText?: string;
  text?: string;
  masked?: boolean;
  key?: string;
  action?: string;
}

export interface TeachRecording {
  id: string;
  sessionId: string;
  title: string;
  startUrl?: string;
  startedAt: number;
  stoppedAt?: number;
  steps: RecordedAction[];
}

export interface CompiledSkill {
  slug: string;
  name: string;
  description: string;
  skillMd: string;
  stepCount: number;
}

const CREDENTIAL_FIELD = /(?:^|[^a-z])(?:password|passwd|pwd|passcode|secret|otp|one[-_\s]?time[-_\s]?(?:code|password)|totp|mfa|cvv|cvc|credit[-_\s]?card|card[-_\s]?number|ssn)(?:[^a-z]|$)/i;

/** Lowercase ASCII kebab-case slug, capped at 48 characters. */
export function slugifySkillName(title: string): string {
  const slug = (title ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "taught-task";
}

function indicatesCredential(...values: Array<string | undefined>): boolean {
  return values.some((value) => typeof value === "string" && value.length > 0 && CREDENTIAL_FIELD.test(value));
}

/**
 * Make a single recorded step safe to persist: drop the raw input type, mask
 * password/OTP fields, and never keep a credential-shaped value.
 */
export function sanitizeRecordedStep(
  step: Omit<RecordedAction, "seq"> & { inputType?: string },
): Omit<RecordedAction, "seq"> {
  const { inputType, ...rest } = step;
  const sensitive =
    inputType?.toLowerCase() === "password" ||
    indicatesCredential(rest.selector, rest.label, rest.refText) ||
    (typeof rest.text === "string" && looksLikeSecret(rest.text));

  if (!sensitive) return rest;

  const sanitized: Omit<RecordedAction, "seq"> = { ...rest, masked: true };
  if (rest.text !== undefined || rest.kind === "type") sanitized.text = "<credential>";
  return sanitized;
}

function sameTarget(a: RecordedAction, b: RecordedAction): boolean {
  const targetA = a.selector ?? a.label ?? a.refText ?? "";
  const targetB = b.selector ?? b.label ?? b.refText ?? "";
  return targetA.length > 0 && targetA === targetB;
}

/** Merge noisy consecutive typing, dedupe navigations, and renumber steps. */
export function collapseRecordedSteps(steps: RecordedAction[]): RecordedAction[] {
  const out: RecordedAction[] = [];

  for (const raw of steps) {
    if (!raw || typeof raw !== "object") continue;
    const step = sanitizeRecordedStep(raw) as RecordedAction;
    const previous = out[out.length - 1];

    if (step.kind === "type" && previous && previous.kind === "type" && sameTarget(previous, step)) {
      const merged: RecordedAction = {
        ...previous,
        text: step.text ?? previous.text,
        timestamp: step.timestamp,
        selector: step.selector ?? previous.selector,
        label: step.label ?? previous.label,
        refText: step.refText ?? previous.refText,
      };
      if (step.masked || previous.masked) merged.masked = true;
      out[out.length - 1] = merged as RecordedAction;
      continue;
    }

    if (step.kind === "navigate" && previous && previous.kind === "navigate" && previous.url === step.url) {
      continue;
    }

    out.push({ ...step });
  }

  return out.map((step, index) => ({ ...step, seq: index + 1 }));
}

function describeStep(step: RecordedAction): string {
  const target = step.label ?? step.refText ?? step.selector ?? "";
  switch (step.kind) {
    case "navigate":
      return `Navigate to \`${step.url ?? "the current page"}\`.`;
    case "click":
      return target ? `Click ${target}.` : "Click the target element.";
    case "type":
      if (step.masked) {
        return target
          ? `Fill the credential for ${target} with \`fill_credential\` (value stays in the vault).`
          : "Fill the credential with `fill_credential` (value stays in the vault).";
      }
      return target
        ? `Type \`${step.text ?? ""}\` into ${target}.`
        : `Type \`${step.text ?? ""}\` into the focused field.`;
    case "key":
      return `Press \`${step.key ?? "Enter"}\`.`;
    case "tab":
      return `Browser tab: ${step.action ?? "switch"}${step.url ? ` (${step.url})` : ""}.`;
    case "history":
      return `Browser history: ${step.action ?? "reload"}.`;
    default:
      return `Step: ${step.kind}.`;
  }
}

function deriveDescription(name: string, steps: RecordedAction[], startUrl?: string): string {
  const kinds = new Set(steps.map((step) => step.kind));
  const parts = [`Replay the recorded "${name}" browser task`];
  if (startUrl) parts.push(`starting at ${startUrl}`);
  parts.push(`${steps.length} step${steps.length === 1 ? "" : "s"}`);
  if (kinds.has("type")) parts.push("including form input");
  if (steps.some((step) => step.masked)) parts.push("with credentials filled from the vault");
  return `${parts.join(", ")}.`;
}

/**
 * Turn a recording into a ready-to-save `SKILL.md`: YAML frontmatter plus
 * numbered browser instructions the agent can follow on the next run.
 */
export function compileRecordingToSkill(
  recording: TeachRecording,
  opts?: { name?: string; description?: string },
): CompiledSkill {
  const steps = collapseRecordedSteps(recording.steps ?? []);
  const name = (opts?.name ?? recording.title ?? "").trim() || "Taught task";
  const slug = slugifySkillName(name);
  const description = (opts?.description ?? "").trim() || deriveDescription(name, steps, recording.startUrl);
  const hasMasked = steps.some((step) => step.masked);

  const lines: string[] = [
    "---",
    `name: ${slug}`,
    `description: ${description.replace(/\s+/g, " ")}`,
    "---",
    "",
    `# ${name}`,
    "",
    description,
    "",
    "## Steps",
    "",
  ];

  if (recording.startUrl) {
    lines.push(`Start on \`${recording.startUrl}\`.`);
    lines.push("");
  }

  if (steps.length === 0) {
    lines.push("_No browser steps were recorded._");
  } else {
    for (const step of steps) lines.push(`${step.seq}. ${describeStep(step)}`);
  }

  if (hasMasked) {
    lines.push("");
    lines.push("## Credentials");
    lines.push("");
    lines.push(
      "This task touches credential fields. Never type secrets directly: call the vault `fill_credential` tool for those fields so the value never enters the transcript.",
    );
  }

  lines.push("");

  return {
    slug,
    name,
    description,
    skillMd: `${lines.join("\n")}\n`,
    stepCount: steps.length,
  };
}
