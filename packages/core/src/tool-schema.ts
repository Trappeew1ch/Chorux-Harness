type JsonRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeDescriptions(parts: string[]): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  if (!out.length) return undefined;
  const joined = out.join(" / ");
  return joined.length > 400 ? `${joined.slice(0, 397)}...` : joined;
}

function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchemaNode);
  if (!isPlainRecord(node)) return node;

  const out: JsonRecord = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$schema") continue;
    if (key === "type" && Array.isArray(value)) {
      const nonNull = value.filter((item): item is string => typeof item === "string" && item !== "null");
      if (nonNull.length === 1) {
        out.type = nonNull[0];
        continue;
      }
      if (nonNull.length > 1 && !("anyOf" in node)) {
        out.anyOf = nonNull.map((t) => ({ type: t }));
        continue;
      }
    }
    if (key === "properties" && isPlainRecord(value)) {
      const cleanProps: JsonRecord = {};
      for (const [propKey, propSchema] of Object.entries(value)) {
        cleanProps[propKey] = sanitizeSchemaNode(propSchema);
      }
      out.properties = cleanProps;
      continue;
    }
    if (key === "items") {
      out.items = sanitizeSchemaNode(value);
      continue;
    }
    if ((key === "oneOf" || key === "anyOf" || key === "allOf") && Array.isArray(value)) {
      out[key] = value.map(sanitizeSchemaNode);
      continue;
    }
    out[key] = sanitizeSchemaNode(value);
  }

  if (out.type === "object" && !isPlainRecord(out.properties)) {
    out.properties = {};
  }
  return out;
}

function mergePropertySchemas(schemas: JsonRecord[]): JsonRecord {
  const sanitized = schemas.map((item) => sanitizeSchemaNode(item)).filter(isPlainRecord);
  const concrete = sanitized.filter((item) => Object.keys(item).length > 0);
  const pool = concrete.length ? concrete : sanitized;
  if (!pool.length) return {};

  const enumValues: unknown[] = [];
  let onlyConstOrEnum = true;
  for (const item of pool) {
    if ("const" in item) {
      enumValues.push(item.const);
    } else if (Array.isArray(item.enum)) {
      enumValues.push(...item.enum);
    } else {
      onlyConstOrEnum = false;
      break;
    }
  }

  const descriptions = mergeDescriptions(
    pool.map((item) => (typeof item.description === "string" ? item.description : "")),
  );
  const types = [...new Set(pool.map((item) => (typeof item.type === "string" ? item.type : "")).filter(Boolean))];

  if (onlyConstOrEnum && enumValues.length) {
    const deduped: unknown[] = [];
    for (const val of enumValues) {
      if (!deduped.some((existing) => Object.is(existing, val))) deduped.push(val);
    }
    const inferredType = types.length === 1
      ? types[0]
      : deduped.every((v) => typeof v === "string")
        ? "string"
        : deduped.every((v) => typeof v === "number")
          ? "number"
          : deduped.every((v) => typeof v === "boolean")
            ? "boolean"
            : undefined;
    return {
      ...(inferredType ? { type: inferredType } : {}),
      enum: deduped,
      ...(descriptions ? { description: descriptions } : {}),
    };
  }

  // Pick the richest concrete definition when the property appears in multiple branches.
  const base = { ...pool[0] };
  if (types.length === 1 && !base.type) base.type = types[0];
  if (descriptions) base.description = descriptions;
  return base;
}

/**
 * Normalize any tool input JSON schema so providers like OpenAI, Kimi/Moonshot,
 * Groq, and OpenAI-compatible gateways always receive `{ type: "object", properties: ... }`
 * at the top level (flattening Zod discriminatedUnion `oneOf`/`anyOf` roots cleanly).
 */
export function normalizeObjectToolSchema(raw: unknown): JsonRecord {
  const cleaned = sanitizeSchemaNode(isPlainRecord(raw) ? raw : {});
  const root = isPlainRecord(cleaned) ? cleaned : {};

  if (root.type === "object" && !Array.isArray(root.oneOf) && !Array.isArray(root.anyOf)) {
    return {
      ...root,
      type: "object",
      properties: isPlainRecord(root.properties) ? root.properties : {},
    };
  }

  const branches = [
    ...(Array.isArray(root.oneOf) ? root.oneOf : []),
    ...(Array.isArray(root.anyOf) ? root.anyOf : []),
  ].filter(isPlainRecord);

  if (!branches.length) {
    return {
      ...root,
      type: "object",
      properties: isPlainRecord(root.properties) ? root.properties : {},
    };
  }

  const propBuckets = new Map<string, JsonRecord[]>();
  const requiredPerBranch: Array<Set<string>> = [];
  const baseProps = isPlainRecord(root.properties) ? root.properties : {};
  for (const [key, val] of Object.entries(baseProps)) {
    if (isPlainRecord(val)) propBuckets.set(key, [val]);
  }

  for (const branch of branches) {
    const props = isPlainRecord(branch.properties) ? branch.properties : {};
    for (const [key, val] of Object.entries(props)) {
      if (!isPlainRecord(val)) continue;
      const list = propBuckets.get(key) ?? [];
      list.push(val);
      propBuckets.set(key, list);
    }
    const req = Array.isArray(branch.required)
      ? branch.required.filter((item): item is string => typeof item === "string")
      : [];
    requiredPerBranch.push(new Set(req));
  }

  const properties: JsonRecord = {};
  for (const [key, schemas] of propBuckets.entries()) {
    properties[key] = mergePropertySchemas(schemas);
  }

  const sharedRequired = requiredPerBranch.length
    ? [...requiredPerBranch[0]].filter((name) => requiredPerBranch.every((set) => set.has(name)))
    : Array.isArray(root.required)
      ? root.required.filter((item): item is string => typeof item === "string")
      : [];

  const out: JsonRecord = {
    ...(typeof root.description === "string" ? { description: root.description } : {}),
    type: "object",
    properties,
    ...(sharedRequired.length ? { required: sharedRequired } : {}),
  };
  return out;
}
