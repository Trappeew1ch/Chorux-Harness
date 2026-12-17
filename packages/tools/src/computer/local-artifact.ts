import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { sha256, type ChoruxEvent } from "@chorux/core";
import type { ComputerJournal } from "@chorux/storage";

export interface LocalArtifactSaveParams {
  artifactId: string;
  version: number;
  baseVersion?: number | null;
  path: string;
  content: string;
  author: string;
  workId?: string;
  sessionId?: string;
  journal?: ComputerJournal;
  emit?: (event: ChoruxEvent) => void;
}

export interface LocalArtifactSaveResult {
  artifactId: string;
  version: number;
  path: string;
  sha256: string;
  verifiedByReadback: boolean;
}

/**
 * Writes a local artifact copy, verifies its bytes via independent readback (artifactHashIs),
 * registers it in ComputerJournal, and emits preview.file so Canvas displays it immediately.
 */
export async function saveVerifiedCanvasArtifact(
  params: LocalArtifactSaveParams,
): Promise<LocalArtifactSaveResult> {
  await mkdir(dirname(params.path), { recursive: true, mode: 0o700 });
  const expectedHash = sha256(params.content);
  await writeFile(params.path, params.content, "utf8");
  const readback = await readFile(params.path, "utf8");
  const actualHash = sha256(readback);
  if (actualHash !== expectedHash) {
    throw new Error(`Artifact hash mismatch after write (${actualHash} !== ${expectedHash}).`);
  }

  params.journal?.saveArtifact({
    id: params.artifactId,
    version: params.version,
    baseVersion: params.baseVersion ?? null,
    digest: actualHash,
    location: params.path,
    author: params.author,
    workId: params.workId,
    sessionId: params.sessionId,
  });

  if (params.emit && params.sessionId) {
    params.emit({
      type: "preview.file",
      sessionId: params.sessionId,
      path: params.path,
    });
  }

  return {
    artifactId: params.artifactId,
    version: params.version,
    path: params.path,
    sha256: actualHash,
    verifiedByReadback: true,
  };
}
