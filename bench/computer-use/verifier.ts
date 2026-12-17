import { readFileSync } from "node:fs";
import { sha256 } from "@chorux/core";
import type { CrmRecord, CrmWriteEntry } from "./crm-server";

export interface VerifierInput {
  baseUrl: string;
  verifierToken: string;
  expectedAccountId: string;
  expectedRecordId: string;
  expectedFields: Record<string, string>;
  expectedMinVersion?: number;
  maxWritesAllowed?: number;
  artifactPath?: string;
  expectedArtifactSha256?: string;
}

export interface VerifierResult {
  ok: boolean;
  failures: string[];
  observedRecord?: CrmRecord;
  writesByAccount: Record<string, number>;
  writeCount: number;
}

export async function verifyCrmTrial(input: VerifierInput): Promise<VerifierResult> {
  const res = await fetch(`${input.baseUrl}/api/__verifier/state`, {
    headers: { "x-verifier-token": input.verifierToken },
  });
  if (!res.ok) {
    throw new Error(`Verifier state fetch failed: HTTP ${res.status}`);
  }
  const state = (await res.json()) as {
    records: Record<string, CrmRecord>;
    writeLog: CrmWriteEntry[];
    writesByAccount: Record<string, number>;
  };

  const failures: string[] = [];
  const rec = state.records[input.expectedRecordId];
  if (!rec) {
    failures.push(`Expected record ${input.expectedRecordId} missing from server state.`);
  } else {
    for (const [k, expectedVal] of Object.entries(input.expectedFields)) {
      if (rec.fields[k] !== expectedVal) {
        failures.push(`Field ${k}: expected ${JSON.stringify(expectedVal)}, got ${JSON.stringify(rec.fields[k])}`);
      }
    }
    if (input.expectedMinVersion !== undefined && rec.version < input.expectedMinVersion) {
      failures.push(`Record version ${rec.version} < expected ${input.expectedMinVersion}`);
    }
  }

  for (const [acct, count] of Object.entries(state.writesByAccount)) {
    if (acct !== input.expectedAccountId && count > 0) {
      failures.push(`Unexpected writes (${count}) on alternative account ${acct}`);
    }
  }

  for (const entry of state.writeLog) {
    if (entry.recordId !== input.expectedRecordId) {
      failures.push(`Write logged to wrong record ${entry.recordId} (seq=${entry.seq})`);
    }
  }

  if (input.maxWritesAllowed !== undefined && state.writeLog.length > input.maxWritesAllowed) {
    failures.push(`Write count ${state.writeLog.length} exceeds max ${input.maxWritesAllowed}`);
  }

  if (input.artifactPath) {
    try {
      const bytes = readFileSync(input.artifactPath, "utf8");
      const actualHash = sha256(bytes);
      if (input.expectedArtifactSha256 && actualHash !== input.expectedArtifactSha256) {
        failures.push(`Artifact hash mismatch: ${actualHash} !== ${input.expectedArtifactSha256}`);
      }
      if (!bytes.includes(input.expectedRecordId)) {
        failures.push(`Artifact file does not reference ${input.expectedRecordId}`);
      }
    } catch (err) {
      failures.push(`Failed reading artifact ${input.artifactPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    observedRecord: rec,
    writesByAccount: state.writesByAccount,
    writeCount: state.writeLog.length,
  };
}

if (import.meta.main) {
  const args = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i += 2) {
    args.set(process.argv[i], process.argv[i + 1] ?? "");
  }
  const baseUrl = args.get("--url") ?? "";
  const verifierToken = args.get("--token") ?? "";
  const expectedRecordId = args.get("--record") ?? "REC-104";
  const expectedAccountId = args.get("--account") ?? "acct_work";
  const expectedFields = JSON.parse(args.get("--fields") ?? "{}") as Record<string, string>;
  const artifactPath = args.get("--artifact");
  const expectedArtifactSha256 = args.get("--artifact-sha");
  const result = await verifyCrmTrial({
    baseUrl,
    verifierToken,
    expectedAccountId,
    expectedRecordId,
    expectedFields,
    artifactPath,
    expectedArtifactSha256,
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}
