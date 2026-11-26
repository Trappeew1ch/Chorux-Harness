import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunSummary } from "@chorux/core";
import { defaultSettings, createProvider, modelProfile } from "@chorux/llm";
import { Storage } from "@chorux/storage";
import { QueryEngine } from "../src/engine";

test("a compact local model receives fewer tools and repairs one malformed batch before dispatch", async () => {
  const requests: Array<{ max_tokens: number; tools: Array<{ function: { name: string } }>; messages: Array<{ content: string }> }> = [];
  const chunk = (choice: unknown) => "data: " + JSON.stringify({ choices: [choice] }) + "\n\n";
  const call = (index: number, id: string, args: string) => ({ index, id, function: { name: "Write", arguments: args } });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      requests.push(await request.json() as (typeof requests)[number]);
      const cases = [
        { finish_reason: "tool_calls", delta: { tool_calls: [
          call(0, "first", '{"file_path":"uncommitted.txt","content":"dispatched too early"}'),
          call(1, "broken", '{"file_path":'),
        ] } },
        { finish_reason: "tool_calls", delta: { tool_calls: [
          call(0, "second", '{"file_path":"repaired.txt","content":"repaired"}'),
        ] } },
        { finish_reason: "stop", delta: { content: "The repair is ready." } },
      ];
      return new Response(chunk(cases[Math.min(requests.length - 1, 2)]), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const cwd = mkdtempSync(join(tmpdir(), "chorux-local-model-"));
  const storage = new Storage(":memory:");
  const profile = modelProfile({ protocol: "openai", model: "local-fixture", localRuntime: true, baseUrl: server.url.href });
  const provider = createProvider({ provider: "openai", model: profile.model, apiKey: "local", baseUrl: server.url.href, profile });
  const engine = new QueryEngine({ storage, provider });
  try {
    const session = storage.createSession({ cwd, title: "Local test", effort: "standard" });
    expect(profile).toMatchObject({ toolProfile: "compact", contextWindow: 16_384, maxOutput: 4096 });
    expect(defaultSettings({ CHORUX_PROVIDER: "ollama" }).providers[0].presetId).toBe("ollama");
    await engine.run(session.id, "Create the report.", { maxTurns: 3, suppressSuggestions: true });
    expect(requests).toHaveLength(3);
    expect(requests[0].max_tokens).toBe(4096);
    const names = requests[0].tools.map(({ function: tool }) => tool.name);
    expect(names).not.toContain("Task");
    expect(names).toContain("Edit");
    expect(names).toContain("ToolSearch");
    expect(JSON.stringify(requests[1].messages)).toContain("previous tool batch was discarded");
    expect(JSON.stringify(requests[2].messages)).not.toContain("previous tool batch was discarded");
    expect(existsSync(join(cwd, "uncommitted.txt"))).toBe(false);
    expect(existsSync(join(cwd, "repaired.txt"))).toBe(true);
    expect(storage.getKV<RunSummary | null>("run-summary:" + session.id, null)?.toolRepairCount).toBe(1);
  } finally {
    engine.dispose();
    storage.close();
    server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
});
