import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readSync } from "node:fs";
import { TextDecoder } from "node:util";

const FORMAT = "chorux-catalog-v1";
const KEY_ID = /^[A-Za-z0-9_.-]{1,80}$/;
const MAX_PAYLOAD = 3 * 1024 * 1024;
const MAX_FILE = Math.ceil(MAX_PAYLOAD * 4 / 3) + 4096;

export type CatalogKind = "plugins" | "skillpacks";
export interface CatalogSignature { keyId: string; revision: number }
interface Envelope extends CatalogSignature {
  format: typeof FORMAT;
  kind: CatalogKind;
  payload: string;
  signature: string;
}

function document(input: Buffer): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input)); }
  catch { throw new Error("The catalog must contain valid UTF-8 JSON."); }
}

function signedBytes(kind: CatalogKind, { keyId, revision }: CatalogSignature, payload: Buffer): Buffer {
  if (!KEY_ID.test(keyId) || !Number.isSafeInteger(revision) || revision < 1 || payload.length > MAX_PAYLOAD) {
    throw new Error("Invalid signed catalog header or payload size.");
  }
  return Buffer.concat([Buffer.from(JSON.stringify([FORMAT, kind, keyId, revision]) + "\n", "utf8"), payload]);
}

function canonicalBase64(value: unknown, max: number): Buffer {
  if (typeof value !== "string" || value.length > Math.ceil(max / 3) * 4) throw new Error("Invalid signed catalog data.");
  const bytes = Buffer.from(value, "base64");
  if (!bytes.length || bytes.length > max || bytes.toString("base64") !== value) throw new Error("Invalid signed catalog encoding.");
  return bytes;
}

export function signCatalog(kind: CatalogKind, header: CatalogSignature, bytes: Buffer, pem: string): Envelope {
  document(bytes);
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Use an Ed25519 catalog signing key.");
  const signature = sign(null, signedBytes(kind, header, bytes), key);
  return { format: FORMAT, kind, ...header, payload: bytes.toString("base64"), signature: signature.toString("base64") };
}

export function trustedCatalogKeys(raw = process.env.CHORUX_TRUSTED_CATALOG_KEYS): Map<string, string> {
  if (!raw) return new Map();
  if (raw.length > 64 * 1024) throw new Error("The trusted catalog key list is too large.");
  const keys = document(Buffer.from(raw, "utf8"));
  if (!keys || typeof keys !== "object" || Array.isArray(keys) || Object.keys(keys).length > 32) {
    throw new Error("Configure trusted catalog keys as a JSON object keyed by ID.");
  }
  const trusted = new Map<string, string>();
  for (const [id, key] of Object.entries(keys)) {
    if (!KEY_ID.test(id) || typeof key !== "string" || key.length > 1024 || !key.includes("BEGIN PUBLIC KEY")
        || createPublicKey(key).asymmetricKeyType !== "ed25519") throw new Error(`Invalid Ed25519 public catalog key ${id}.`);
    trusted.set(id, key);
  }
  return trusted;
}

export function readCatalog(
  raw: Buffer, kind: CatalogKind, keys?: ReadonlyMap<string, string>,
): { payload: unknown; signed?: CatalogSignature } {
  if (raw.length > MAX_FILE) throw new Error("The catalog exceeds the maximum file size.");
  const input = document(raw);
  if (!input || typeof input !== "object" || Array.isArray(input) || !("format" in input)) return { payload: input };
  const envelope = input as Partial<Envelope>;
  if (envelope.format !== FORMAT || envelope.kind !== kind || typeof envelope.keyId !== "string"
      || typeof envelope.revision !== "number") throw new Error("The signed catalog has the wrong format or kind.");
  const header = { keyId: envelope.keyId, revision: envelope.revision };
  const payload = canonicalBase64(envelope.payload, MAX_PAYLOAD);
  const signature = canonicalBase64(envelope.signature, 64);
  const bytes = signedBytes(kind, header, payload);
  const pem = (keys ?? trustedCatalogKeys()).get(header.keyId);
  if (!pem) throw new Error(`Catalog signer ${header.keyId} is not trusted by this installation.`);
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519" || signature.length !== 64 || !verify(null, bytes, key, signature)) {
    throw new Error("The catalog signature does not match its contents.");
  }
  return { payload: document(payload), signed: header };
}

export function readCatalogFile(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_FILE) throw new Error("The catalog must be a regular file of at most 4 MiB.");
    const out = Buffer.alloc(Math.min(info.size + 1, MAX_FILE + 1));
    let count = 0;
    while (count < out.length) {
      const received = readSync(fd, out, count, out.length - count, null);
      if (received === 0) break;
      count += received;
    }
    if (count !== info.size) throw new Error("The catalog changed while reading it.");
    return out.subarray(0, count);
  } finally { closeSync(fd); }
}
