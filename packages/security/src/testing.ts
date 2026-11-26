import {
  KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE,
  type KeychainCommandRequest,
  type KeychainCommandResult,
  type KeychainCommandRunner,
} from "./keychain";

export interface FakeKeychainCall {
  args: readonly string[];
  input: string;
  timeoutMs: number;
}

type Operation = "add" | "find" | "delete" | "unknown";

function tokenize(line: string): string[] {
  const words: string[] = [];
  let word = "";
  let active = false;
  let quote: "'" | '"' | null = null;

  const push = (): void => {
    if (active) words.push(word);
    word = "";
    active = false;
  };

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      active = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && i + 1 < line.length) word += line[++i];
      else word += char;
      active = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      active = true;
    } else if (char === "\\" && i + 1 < line.length) {
      word += line[++i];
      active = true;
    } else if (/\s/u.test(char)) {
      push();
    } else {
      word += char;
      active = true;
    }
  }
  if (quote !== null) throw new Error("Unterminated quote");
  push();
  return words;
}

function option(words: readonly string[], name: string): string | undefined {
  const index = words.indexOf(name);
  return index >= 0 ? words[index + 1] : undefined;
}

function operation(words: readonly string[]): Operation {
  if (words[0] === "add-generic-password") return "add";
  if (words[0] === "find-generic-password") return "find";
  if (words[0] === "delete-generic-password") return "delete";
  return "unknown";
}

/** In-memory security CLI fake. It never invokes /usr/bin/security or a login keychain. */
export class FakeKeychainRunner implements KeychainCommandRunner {
  readonly calls: FakeKeychainCall[] = [];
  private readonly items = new Map<string, Buffer>();
  private readonly failures = new Map<Operation, number>();

  constructor(initial: Readonly<Record<string, string>> = {}, private readonly service = "com.chorux.secrets") {}

  seed(account: string, value: string, service = this.service): void {
    this.items.set(`${service}\u0000${account}`, Buffer.from(value, "utf8"));
  }

  failNext(op: Operation, exitCode = 1): void {
    this.failures.set(op, exitCode);
  }

  clearCalls(): void {
    this.calls.length = 0;
  }

  async run(request: KeychainCommandRequest): Promise<KeychainCommandResult> {
    this.calls.push({ args: [...request.args], input: request.input, timeoutMs: request.timeoutMs });
    const empty = (exitCode: number): KeychainCommandResult => ({ stdout: new Uint8Array(), stderr: new Uint8Array(), exitCode });
    if (request.args.length !== 1 || request.args[0] !== "-i") return empty(2);

    let words: string[];
    try {
      words = tokenize(request.input.replace(/\n$/u, ""));
    } catch {
      return empty(2);
    }
    const op = operation(words);
    const forcedExit = this.failures.get(op);
    if (forcedExit !== undefined) {
      this.failures.delete(op);
      return empty(forcedExit);
    }

    const service = option(words, "-s");
    const account = option(words, "-a");
    if (!service || !account) return empty(2);
    const key = `${service}\u0000${account}`;

    if (op === "add") {
      const hex = option(words, "-X");
      if (hex === undefined || !/^(?:[0-9a-f]{2})*$/iu.test(hex)) return empty(2);
      if (this.items.has(key) && !words.includes("-U")) return empty(KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE);
      this.items.set(key, Buffer.from(hex, "hex"));
      return empty(0);
    }

    if (op === "find") {
      const value = this.items.get(key);
      if (!value) return empty(KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE);
      if (words.includes("-w") || words.includes("-g")) {
        return { stdout: Buffer.concat([value, Buffer.from("\n")]), stderr: new Uint8Array(), exitCode: 0 };
      }
      return { stdout: Buffer.from("generic password item\n"), stderr: new Uint8Array(), exitCode: 0 };
    }

    if (op === "delete") {
      if (!this.items.delete(key)) return empty(KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE);
      return empty(0);
    }

    return empty(1);
  }
}
