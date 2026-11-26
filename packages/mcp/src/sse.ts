export interface SseEvent {
  event?: string;
  data: string;
}

/** Incremental SSE decoder with a byte cap. Cancels the body when iteration stops. */
export async function* sseEvents(
  response: Response,
  options: { signal?: AbortSignal; maxBytes?: number } = {},
): AsyncGenerator<SseEvent> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
  let buffer = "";
  let bytes = 0;
  let finished = false;

  const emitBlocks = function* (final: boolean): Generator<SseEvent> {
    let match: RegExpExecArray | null;
    while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const event = parseBlock(block);
      if (event) yield event;
    }
    if (final && buffer.trim()) {
      const event = parseBlock(buffer);
      if (event) yield event;
      buffer = "";
    }
  };

  try {
    while (true) {
      if (options.signal?.aborted) throw options.signal.reason ?? new DOMException("Aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        buffer += decoder.decode();
        yield* emitBlocks(true);
        return;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error(`MCP SSE response exceeded ${maxBytes} bytes`);
      buffer += decoder.decode(value, { stream: true });
      yield* emitBlocks(false);
    }
  } finally {
    if (!finished) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseBlock(block: string): SseEvent | undefined {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trimStart() || undefined;
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return undefined;
  return { event, data: data.join("\n") };
}
