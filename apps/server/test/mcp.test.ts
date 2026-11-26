import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpRegistry } from "../src/mcp";

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe("MCP server integration", () => {
  test("loads a stdio server into the lazy registry and calls its tool", async () => {
    dir = mkdtempSync(join(tmpdir(), "chorux-mcp-integration-"));
    const script = join(dir, "fixture.ts");
    writeFileSync(script, `
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  const req = JSON.parse(line);
  if (req.id === undefined) continue;
  let result;
  if (req.method === "initialize") result = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1.0.0" } };
  else if (req.method === "tools/list") result = { tools: [{ name: "echo", description: "Echo input", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] };
  else if (req.method === "tools/call") result = { content: [{ type: "text", text: req.params.arguments.text }] };
  else if (req.method === "ping") result = {};
  else { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "not found" } }) + "\\n"); continue; }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
}
`);
    chmodSync(script, 0o700);
    mkdirSync(join(dir, ".chorux"), { recursive: true });
    writeFileSync(join(dir, ".chorux", "mcp.json"), JSON.stringify({
      servers: [{ name: "fixture", transport: "stdio", command: process.execPath, args: [script] }],
    }));
    const registry = await loadMcpRegistry(dir);
    expect(registry).toBeTruthy();
    expect(registry!.stubs().map((stub) => stub.name)).toContain("mcp__fixture__echo");
    const result = await registry!.call("mcp__fixture__echo", { text: "hello" });
    expect(result.content).toBe("hello");
    await registry!.close();
  }, 15_000);
});
