export interface ParsedDsmlToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

const DSML_OPEN_CALLS_RE = /<[｜|]+DSML[｜|]+\s*(?:function_)?calls>/gi;
const DSML_CALLS_BLOCK_RE = /<[｜|]+DSML[｜|]+\s*(?:function_)?calls>[\s\S]*?(?:<\/[｜|]+DSML[｜|]+\s*(?:function_)?calls>|$)/gi;
const DSML_INVOKE_RE = /<[｜|]+DSML[｜|]+\s*invoke\s+name=["']([^"']+)["'][^>]*>([\s\S]*?)<\/[｜|]+DSML[｜|]+\s*invoke>/gi;
const DSML_INVOKE_BLOCK_RE = /<[｜|]+DSML[｜|]+\s*invoke\b[^>]*>[\s\S]*?(?:<\/[｜|]+DSML[｜|]+\s*invoke>|$)/gi;
const DSML_PARAM_RE = /<[｜|]+DSML[｜|]+\s*parameter\s+name=["']([^"']+)["'](?:\s+string=["'](true|false)["'])?[^>]*>([\s\S]*?)<\/[｜|]+DSML[｜|]+\s*parameter>/gi;
const DSML_ANY_TAG_RE = /<\/?[｜|]+DSML[｜|]+[^>]*>/gi;
const DSML_OPEN_TAIL_RE = /<[｜|]+DSML[｜|]+[\s\S]*$/i;
const ALT_TOOL_CALL_RE = /<(?:minimax:)?tool_call>[\s\S]*?(?:<\/(?:minimax:)?tool_call>|$)/gi;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function coerceParameterValue(rawValue: string, isStringFlag?: string): unknown {
  const value = decodeXmlEntities(rawValue.trim());
  if (isStringFlag === "true") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  if ((value.startsWith("{") && value.endsWith("}")) || (value.startsWith("[") && value.endsWith("]"))) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * Parse leaked DeepSeek DSML XML tool invocations (`<｜DSML｜ calls>`, `<｜｜DSML｜｜ calls>`, `<|DSML|function_calls>`)
 * into structured tool calls when a model emits them as plain text instead of native JSON tool_calls.
 */
export function parseDsmlToolCalls(text: string): ParsedDsmlToolCall[] {
  DSML_OPEN_CALLS_RE.lastIndex = 0;
  DSML_INVOKE_RE.lastIndex = 0;
  if (!text || (!DSML_OPEN_CALLS_RE.test(text) && !DSML_INVOKE_RE.test(text))) {
    return [];
  }

  const out: ParsedDsmlToolCall[] = [];
  const regions: string[] = [];
  let callsMatch: RegExpExecArray | null;
  DSML_CALLS_BLOCK_RE.lastIndex = 0;
  while ((callsMatch = DSML_CALLS_BLOCK_RE.exec(text)) !== null) {
    regions.push(callsMatch[0] ?? "");
  }
  if (regions.length === 0) regions.push(text);

  let idx = 0;
  for (const region of regions) {
    DSML_INVOKE_RE.lastIndex = 0;
    let invokeMatch: RegExpExecArray | null;
    while ((invokeMatch = DSML_INVOKE_RE.exec(region)) !== null) {
      const name = invokeMatch[1]?.trim();
      const body = invokeMatch[2] ?? "";
      if (!name) continue;
      const input: Record<string, unknown> = {};
      DSML_PARAM_RE.lastIndex = 0;
      let paramMatch: RegExpExecArray | null;
      while ((paramMatch = DSML_PARAM_RE.exec(body)) !== null) {
        const paramName = paramMatch[1]?.trim();
        if (!paramName) continue;
        input[paramName] = coerceParameterValue(paramMatch[3] ?? "", paramMatch[2]);
      }
      out.push({ id: `call_dsml_${++idx}`, name, input });
    }
  }
  return out;
}

/**
 * Remove leaked DSML / pseudo tool-call XML blocks (including partial/unclosed streaming tails
 * and single/double ASCII or fullwidth pipe markers like `<｜DSML｜` / `<｜｜DSML｜｜>`) from assistant text.
 */
export function stripLeakedToolMarkup(raw: string): string {
  if (!raw) return raw;
  if (!/[<](?:[｜|]+DSML|(?:\/)?(?:minimax:)?tool_call)/i.test(raw)) {
    return raw;
  }
  return raw
    .replace(DSML_CALLS_BLOCK_RE, "")
    .replace(DSML_INVOKE_BLOCK_RE, "")
    .replace(ALT_TOOL_CALL_RE, "")
    .replace(DSML_ANY_TAG_RE, "")
    .replace(DSML_OPEN_TAIL_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface MarkupOpener {
  match: RegExp;
  close: RegExp;
}

const STREAM_OPENERS: MarkupOpener[] = [
  {
    match: /<[｜|]+DSML[｜|]+\s*(?:function_)?calls>/i,
    close: /<\/[｜|]+DSML[｜|]+\s*(?:function_)?calls>/i,
  },
  {
    match: /<[｜|]+DSML[｜|]+\s*invoke\b/i,
    close: /<\/[｜|]+DSML[｜|]+\s*invoke>/i,
  },
  {
    match: /<minimax:tool_call>/i,
    close: /<\/minimax:tool_call>/i,
  },
  {
    match: /<tool_call>/i,
    close: /<\/tool_call>/i,
  },
];

const STATIC_TAG_PREFIXES = ["<tool_call>", "<minimax:tool_call>"];
const DSML_PREFIX_TAIL_RE = /<[｜|]+(?:D(?:S(?:M(?:L(?:[｜|]+[^>\n]{0,24})?)?)?)?)?$/i;

function trailingMarkupPrefixLen(text: string): number {
  const lt = text.lastIndexOf("<");
  if (lt === -1) return 0;
  const tail = text.slice(lt);
  if (tail === "<") return 1;
  if (DSML_PREFIX_TAIL_RE.test(tail)) return tail.length;
  const lower = tail.toLowerCase();
  for (const tag of STATIC_TAG_PREFIXES) {
    if (lower.length < tag.length && tag.startsWith(lower)) {
      return tail.length;
    }
  }
  return 0;
}

function findNextMarkupOpener(text: string): { index: number; close: RegExp } | null {
  let best: { index: number; close: RegExp } | null = null;
  for (const opener of STREAM_OPENERS) {
    const m = opener.match.exec(text);
    if (m && (best === null || m.index < best.index)) {
      best = { index: m.index, close: opener.close };
    }
  }
  return best;
}

/**
 * Stateful streaming filter that holds back leaked DSML / pseudo tool-call XML blocks
 * while letting normal prose stream immediately, and collects the suppressed blocks
 * so providers can convert them into structured `tool_call` events at end of stream.
 */
export class StreamMarkupFilter {
  private pending = "";
  private activeBlock: { buf: string; close: RegExp } | null = null;
  private capturedBlocks: string[] = [];

  push(chunk: string): string {
    if (!chunk) return "";
    let input = chunk;
    let out = "";

    while (input.length > 0) {
      if (this.activeBlock) {
        this.activeBlock.buf += input;
        const closeMatch = this.activeBlock.close.exec(this.activeBlock.buf);
        if (!closeMatch) {
          return out;
        }
        const closeEnd = closeMatch.index + closeMatch[0].length;
        this.capturedBlocks.push(this.activeBlock.buf.slice(0, closeEnd));
        input = this.activeBlock.buf.slice(closeEnd);
        this.activeBlock = null;
        continue;
      }

      this.pending += input;
      input = "";

      const opener = findNextMarkupOpener(this.pending);
      if (opener) {
        if (opener.index > 0) {
          out += this.pending.slice(0, opener.index);
        }
        this.activeBlock = { buf: "", close: opener.close };
        input = this.pending.slice(opener.index);
        this.pending = "";
        continue;
      }

      const holdLen = trailingMarkupPrefixLen(this.pending);
      const flushLen = this.pending.length - holdLen;
      if (flushLen > 0) {
        out += this.pending.slice(0, flushLen);
        this.pending = this.pending.slice(flushLen);
      }
    }

    return out;
  }

  finish(): { tailText: string; leakedMarkup: string } {
    if (this.activeBlock) {
      this.capturedBlocks.push(this.activeBlock.buf);
      this.activeBlock = null;
    }
    const tailText = this.pending ? stripLeakedToolMarkup(this.pending) : "";
    this.pending = "";
    return {
      tailText,
      leakedMarkup: this.capturedBlocks.join("\n"),
    };
  }
}
