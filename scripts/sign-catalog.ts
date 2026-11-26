import { readFileSync } from "node:fs";
import { readCatalogFile, signCatalog } from "../apps/server/src/catalog-signatures";

const [kind, revision, keyId, input, key] = process.argv.slice(2);
if ((kind !== "plugins" && kind !== "skillpacks") || !revision || !keyId || !input || !key) {
  console.error("Usage: bun scripts/sign-catalog.ts plugins|skillpacks REVISION KEY_ID INPUT_JSON PRIVATE_KEY_PEM");
  process.exit(1);
}
try {
  const catalog = signCatalog(kind, { revision: Number(revision), keyId }, readCatalogFile(input), readFileSync(key, "utf8"));
  console.log(JSON.stringify(catalog, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not sign the catalog.");
  process.exitCode = 1;
}
