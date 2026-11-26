export {};

const args = process.argv.slice(2);
const ignoreTerm = args.includes("--ignore-term");

console.error("mcp fixture stderr");
if (ignoreTerm) process.on("SIGTERM", () => {});

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffer = "";

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  let newline: number;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (!("id" in message)) continue;

    if (message.method === "initialize") {
      send({ jsonrpc: "2.0", id: message.id, result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "stdio-fixture", version: "1.0.0" },
      } });
    } else if (message.method === "tools/list") {
      send({ jsonrpc: "2.0", id: message.id, result: { tools: [{
        name: "echo",
        description: "Echo values",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
          additionalProperties: false,
        },
      }] } });
    } else if (message.method === "tools/call") {
      send({ jsonrpc: "2.0", id: message.id, result: {
        content: [{ type: "text", text: JSON.stringify({ args, input: message.params.arguments }) }],
      } });
    } else if (message.method === "slow") {
      setTimeout(() => send({ jsonrpc: "2.0", id: message.id, result: { content: [] } }), 10_000);
    } else {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Unknown method" } });
    }
  }
}

function send(message: unknown): void {
  Bun.stdout.write(`${JSON.stringify(message)}\n`);
}
