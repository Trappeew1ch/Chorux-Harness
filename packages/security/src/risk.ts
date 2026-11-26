export type ShellRiskCategory =
  | "read-only"
  | "write"
  | "destructive"
  | "network"
  | "privileged"
  | "shell-syntax"
  | "unknown";

export type ShellRiskLevel = "read-only" | "reversible-write" | "destructive-exec";

export interface ShellRiskAssessment {
  level: ShellRiskLevel;
  categories: readonly ShellRiskCategory[];
  reasons: readonly string[];
  /** A hint for the existing approval gate; it never grants execution permission. */
  requiresApprovalHint: boolean;
  authorizesExecution: false;
}

interface ShellScan {
  tokens: string[];
  hasOperator: boolean;
  hasRedirection: boolean;
  hasExpansion: boolean;
  hasGlob: boolean;
  malformed: boolean;
}

const SAFE_PROGRAMS = new Set([
  "ls", "pwd", "cat", "head", "tail", "grep", "wc", "stat",
  "readlink", "realpath", "uname", "whoami", "id", "date", "basename",
  "dirname", "echo", "printf", "true", "false",
]);
const PRIVILEGED_PROGRAMS = new Set(["sudo", "doas", "su", "pkexec"]);
const DESTRUCTIVE_PROGRAMS = new Set([
  "rm", "rmdir", "dd", "mkfs", "shutdown", "reboot", "halt", "poweroff",
  "chmod", "chown", "kill", "killall", "truncate",
]);
const WRITE_PROGRAMS = new Set(["touch", "mkdir", "cp", "mv", "ln", "install", "tee", "patch", "apply_patch"]);
const NETWORK_PROGRAMS = new Set(["curl", "wget", "nc", "ncat", "netcat", "socat", "ssh", "scp", "sftp", "ftp", "telnet"]);
const INTERPRETERS = new Set(["sh", "bash", "zsh", "fish", "node", "bun", "deno", "python", "python3", "ruby", "perl", "awk"]);

function scan(command: string): ShellScan {
  const scan: ShellScan = {
    tokens: [], hasOperator: false, hasRedirection: false,
    hasExpansion: false, hasGlob: false, malformed: false,
  };
  let token = "";
  let active = false;
  let quote: "'" | '"' | null = null;
  const push = (): void => {
    if (active) scan.tokens.push(token);
    token = "";
    active = false;
  };

  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (char === "\u0000" || char === "\n" || char === "\r" || (char.charCodeAt(0) < 0x20 && char !== "\t")) {
      scan.malformed = true;
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      else token += char;
      active = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "$" || char === "`") scan.hasExpansion = true;
      else if (char === "\\") scan.hasExpansion = true;
      token += char;
      active = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      active = true;
    } else if (/\s/u.test(char)) {
      push();
    } else if (";&|<>".includes(char)) {
      push();
      scan.tokens.push(char);
      scan.hasOperator = true;
      if (char === ">" || char === "<") scan.hasRedirection = true;
    } else if ("(){}".includes(char)) {
      push();
      scan.tokens.push(char);
      scan.hasOperator = true;
    } else {
      if (char === "$" || char === "`" || char === "\\") scan.hasExpansion = true;
      if ("*?[]~!#".includes(char)) scan.hasGlob = true;
      token += char;
      active = true;
    }
  }
  if (quote !== null) scan.malformed = true;
  push();
  return scan;
}

function programName(token: string | undefined): string {
  if (!token) return "";
  return token.split("/").pop() ?? token;
}

function isReadOnly(program: string, tokens: readonly string[]): boolean {
  if (program === "date") return !tokens.some((token) => token === "-s" || token === "--set");
  if (SAFE_PROGRAMS.has(program)) return true;
  if (INTERPRETERS.has(program)) {
    return tokens.length === 2 && (tokens[1] === "--version" || tokens[1] === "-V");
  }
  return false;
}

const REASONS: Record<ShellRiskCategory, string> = {
  "read-only": "Command matches a small read-only allow-list.",
  write: "Command may modify files or process state.",
  destructive: "Command may delete data or execute arbitrary operations.",
  network: "Command may access the network.",
  privileged: "Command requests elevated privileges.",
  "shell-syntax": "Shell composition or redirection requires conservative handling.",
  unknown: "Command is not recognized as safely read-only.",
};

/**
 * Conservative lexical classification for approval UIs and policy telemetry.
 * This is not a shell parser or an authorization decision. The existing
 * PermissionGate remains authoritative, and the OS sandbox remains the boundary.
 */
export function classifyShellCommand(command: string): ShellRiskAssessment {
  if (typeof command !== "string" || command.length === 0 || command.length > 65_536) {
    return {
      level: "destructive-exec",
      categories: ["unknown"],
      reasons: [REASONS.unknown],
      requiresApprovalHint: true,
      authorizesExecution: false,
    };
  }

  const parsed = scan(command);
  const categories = new Set<ShellRiskCategory>();
  const commands: Array<{ program: string; index: number }> = [];
  let atCommandStart = true;
  for (let index = 0; index < parsed.tokens.length; index++) {
    const token = parsed.tokens[index];
    if (";&|<>(){}".includes(token)) {
      atCommandStart = true;
    } else if (atCommandStart) {
      commands.push({ program: programName(token), index });
      atCommandStart = false;
    }
  }
  const first = commands[0];
  const program = first?.program ?? "";

  if (parsed.malformed || parsed.hasExpansion || parsed.hasOperator || parsed.hasGlob || !first || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(parsed.tokens[first.index])) {
    categories.add("shell-syntax");
    categories.add("unknown");
  }
  if (parsed.hasRedirection) categories.add("write");
  for (const command of commands) {
    let subjectIndex = command.index;
    if (PRIVILEGED_PROGRAMS.has(command.program)) {
      categories.add("privileged");
      const next = parsed.tokens[command.index + 1];
      if (next && !next.startsWith("-")) subjectIndex++;
    }
    const subject = programName(parsed.tokens[subjectIndex]);
    const subcommand = parsed.tokens[subjectIndex + 1];
    const invocation = parsed.tokens.slice(subjectIndex, subjectIndex + 2);
    if (DESTRUCTIVE_PROGRAMS.has(subject) || subject.startsWith("mkfs.")) categories.add("destructive");
    if (WRITE_PROGRAMS.has(subject)) categories.add("write");
    if (NETWORK_PROGRAMS.has(subject)) categories.add("network");
    if (INTERPRETERS.has(subject) && !isReadOnly(subject, invocation)) categories.add("destructive");
    if ((subject === "sed" || subject === "perl") && parsed.tokens.some((token) => token === "-i" || token.startsWith("-i"))) {
      categories.add("write");
    }
    if (subject === "git") {
      if (["clone", "fetch", "pull", "push"].includes(subcommand)) categories.add("network");
      if ((subcommand === "push" && parsed.tokens.includes("--force"))
        || (subcommand === "reset" && parsed.tokens.includes("--hard"))
        || (subcommand === "clean" && parsed.tokens.some((token) => token === "-f" || token.startsWith("-f")))) {
        categories.add("destructive");
      }
    }
    if (["npm", "pnpm", "yarn", "pip", "pip3", "apt", "apt-get", "brew"].includes(subject)) {
      categories.add("write");
      if (["install", "add", "update", "upgrade", "remove", "uninstall"].includes(subcommand)) {
        categories.add("network");
      }
    }
  }

  const riskySyntax = parsed.malformed || parsed.hasExpansion || parsed.hasOperator || parsed.hasGlob;
  const assignment = !first || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(parsed.tokens[first.index]);
  if (!riskySyntax && !assignment && isReadOnly(program, parsed.tokens) && categories.size === 0) {
    categories.add("read-only");
  } else if (categories.size === 0) {
    categories.add("unknown");
  }

  const level: ShellRiskLevel = categories.has("read-only")
    ? "read-only"
    : categories.size === 1 && categories.has("write")
      ? "reversible-write"
      : "destructive-exec";
  const ordered: ShellRiskCategory[] = [
    "privileged", "destructive", "network", "write", "shell-syntax", "unknown", "read-only",
  ].filter((category) => categories.has(category as ShellRiskCategory)) as ShellRiskCategory[];

  return {
    level,
    categories: ordered,
    reasons: ordered.map((category) => REASONS[category]),
    requiresApprovalHint: level !== "read-only",
    authorizesExecution: false,
  };
}

/** Additive integration helper: a classifier hint can tighten, never relax, policy. */
export function combineApprovalRequirements(existingRequiresApproval: boolean, assessment: ShellRiskAssessment): boolean {
  return existingRequiresApproval || assessment.requiresApprovalHint;
}
