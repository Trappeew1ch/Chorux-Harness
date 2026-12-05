import { findSymbolResult, mapRepository } from "./repo-map";
import { globFiles, grepFiles, searchWorkspacePaths, invalidateFileList } from "./files";

type Request =
  | { invalidate: string }
  | { kind: "glob"; input: Parameters<typeof globFiles>[0]; cwd: string }
  | { kind: "grep"; input: Parameters<typeof grepFiles>[0]; cwd: string }
  | { kind: "paths"; input: Parameters<typeof searchWorkspacePaths>[0]; cwd: string }
  | { kind: "map"; input: Parameters<typeof mapRepository>[0]; cwd: string }
  | { kind: "symbols"; input: Parameters<typeof findSymbolResult>[0]; cwd: string };

self.onmessage = ({ data }: MessageEvent<Request>) => {
  if ("invalidate" in data) { invalidateFileList(data.invalidate); return; }
  try {
    self.postMessage(data.kind === "glob" ? globFiles(data.input, data.cwd)
      : data.kind === "grep" ? grepFiles(data.input, data.cwd)
      : data.kind === "map" ? mapRepository(data.input, data.cwd)
      : data.kind === "symbols" ? findSymbolResult(data.input, data.cwd)
      : searchWorkspacePaths(data.input, data.cwd));
  } catch (error) {
    self.postMessage({ content: String(error), isError: true });
  }
};
