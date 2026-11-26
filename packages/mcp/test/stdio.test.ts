import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { createStdioMcpClient } from "../src/client";
import { McpTimeoutError } from "../src/errors";

const fixture = fileURLToPath(new URL("./fixtures/stdio-server.ts", import.meta.url));

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe("stdio transport", () => {
  test("initializes, lists/calls tools, captures stderr, and passes arguments literally", async () => {
    let stderrSeen!: (value: string) => void;
    const stderrReady = new Promise<string>((resolve) => { stderrSeen = resolve; });
    const literal = "$(printf injected); * | > file";
    const client = createStdioMcpClient({
      command: process.execPath,
      args: [fixture, literal, "space argument"],
      env: { MCP_FIXTURE_ENV: "present" },
      onStderr: (chunk) => { if (chunk.includes("fixture stderr")) stderrSeen(chunk); },
    });
    let pid: number | undefined;
    try {
      await client.initialize();
      pid = (client as unknown as { transport: { pid?: number } }).transport.pid;
      expect(await stderrReady).toContain("mcp fixture stderr");
      expect(client.getStderr()).toContain("mcp fixture stderr");
      expect((await client.listAllTools())[0].name).toBe("echo");
      const result = await client.callTool("echo", { value: "hello" });
      expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual({
        args: [literal, "space argument"],
        input: { value: "hello" },
      });
    } finally {
      await client.close();
    }
    expect(pid).toBeGreaterThan(0);
    expect(isAlive(pid!)).toBe(false);
  });

  test("escalates to SIGKILL when a child ignores SIGTERM", async () => {
    const client = createStdioMcpClient({
      command: process.execPath,
      args: [fixture, "--ignore-term"],
      shutdownGraceMs: 20,
    });
    await client.initialize();
    const pid = (client as unknown as { transport: { pid?: number } }).transport.pid;
    await client.close();
    expect(isAlive(pid!)).toBe(false);
  });

  test("cancels a slow request and cleans up the process", async () => {
    const client = createStdioMcpClient({ command: process.execPath, args: [fixture] });
    await client.initialize();
    const pid = (client as unknown as { transport: { pid?: number } }).transport.pid;
    await expect(client.request("slow", undefined, { timeoutMs: 20 })).rejects.toBeInstanceOf(McpTimeoutError);
    await client.close();
    expect(isAlive(pid!)).toBe(false);
  }, 10_000);

  test("surfaces spawn failures", async () => {
    const client = createStdioMcpClient({ command: "/definitely/not/a/real/mcp-executable" });
    await expect(client.initialize()).rejects.toThrow("Failed to start MCP server");
    await client.close();
  });
});
