import type { ToolResult } from "@chorux/core";
import type { findSymbolResult, mapRepository } from "./repo-map";
import type { globFiles, grepFiles, searchWorkspacePaths } from "./files";

// The compiled sidecar embeds the worker as a second Bun entry point.
declare const CHORUX_COMPILED_SIDECAR: boolean | undefined;
const workerEntry = typeof CHORUX_COMPILED_SIDECAR !== "undefined" && CHORUX_COMPILED_SIDECAR
  ? new URL("./packages/tools/src/file-search-worker.js", import.meta.url)
  : new URL("./file-search-worker.ts", import.meta.url);

type Inputs = {
  glob: Parameters<typeof globFiles>[0];
  grep: Parameters<typeof grepFiles>[0];
  paths: Parameters<typeof searchWorkspacePaths>[0];
  map: Parameters<typeof mapRepository>[0];
  symbols: Parameters<typeof findSymbolResult>[0];
};

let worker: Worker | undefined;
let pending: Promise<unknown> = Promise.resolve();

export function invalidateSearchIndex(cwd: string): void {
  worker?.postMessage({ invalidate: cwd });
}

export function searchFiles<K extends keyof Inputs>(kind: K, input: Inputs[K], cwd: string, signal: AbortSignal): Promise<ToolResult> {
  const cancelled = { content: "Search cancelled", isError: true };
  if (signal.aborted) return Promise.resolve(cancelled);
  const result = pending.then(() => {
    if (signal.aborted) return cancelled;
    const search = worker ??= new Worker(workerEntry, { name: "Chorux file search" });
    return new Promise<ToolResult>((resolve) => {
      function finish(result: ToolResult, replaceWorker = false) {
        signal.removeEventListener("abort", abort);
        search.removeEventListener("message", response);
        search.removeEventListener("error", failed);
        if (replaceWorker) { search.terminate(); worker = undefined; }
        resolve(result);
      }
      const abort = () => finish(cancelled, true);
      const response = (event: MessageEvent<ToolResult>) => finish(event.data);
      const failed = (event: ErrorEvent) => finish({ content: event.message || "File search worker failed", isError: true }, true);
      signal.addEventListener("abort", abort, { once: true });
      search.addEventListener("message", response, { once: true });
      search.addEventListener("error", failed, { once: true });
      search.postMessage({ kind, input, cwd });
    });
  }).catch((error: unknown) => ({ content: String(error), isError: true }));
  pending = result;
  return new Promise((resolve) => {
    const abandoned = () => resolve(cancelled);
    signal.addEventListener("abort", abandoned, { once: true });
    void result.then((output) => {
      signal.removeEventListener("abort", abandoned);
      resolve(output);
    });
  });
}
