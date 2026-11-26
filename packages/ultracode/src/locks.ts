import { sleep } from "@chorux/core";

/**
 * Disjoint write-scope locking. Read-only workers never lock. Two writers with
 * overlapping globs are serialized instead of racing on the same files.
 */
export interface ActiveScope {
  id: string;
  scopes: string[];
}

function prefixOf(glob: string): string {
  const clean = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  const wildcard = clean.search(/[*?[\]{]/);
  const head = wildcard === -1 ? clean : clean.slice(0, wildcard);
  const slash = head.lastIndexOf("/");
  return slash === -1 ? "" : head.slice(0, slash);
}

export function scopesOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === "**/*" || b === "**/*" || a === "**" || b === "**") return true;
  const pa = prefixOf(a);
  const pb = prefixOf(b);
  if (!pa || !pb) return true;
  return pa === pb || pa.startsWith(pb + "/") || pb.startsWith(pa + "/");
}

export class ScopeLocks {
  private active: ActiveScope[] = [];
  private waiters: Array<() => void> = [];

  private conflicts(id: string, scopes: string[]): boolean {
    return this.active.some((other) =>
      other.id !== id && other.scopes.some((s) => scopes.some((n) => scopesOverlap(s, n))),
    );
  }

  async acquire(id: string, scopes: string[]): Promise<() => void> {
    const clean = scopes.filter(Boolean);
    if (!clean.length) return () => {};
    while (this.conflicts(id, clean)) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    const entry: ActiveScope = { id, scopes: clean };
    this.active.push(entry);
    return () => {
      this.active = this.active.filter((a) => a !== entry);
      const pending = this.waiters;
      this.waiters = [];
      for (const w of pending) w();
    };
  }

  snapshot(): ActiveScope[] { return [...this.active]; }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer!); }
}

export { sleep };
