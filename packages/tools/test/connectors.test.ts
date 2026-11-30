import { describe, expect, test } from "bun:test";
import { ConnectorTool } from "../src/connectors";
import { createToolRegistry } from "../src/registry";

describe("ConnectorTool", () => {
  test("is registered and assigns read-only, reversible-write, and destructive-exec risks accurately", () => {
    const registry = createToolRegistry();
    expect(registry.get("Connector")).toBeDefined();
    const defs = registry.definitions(["Connector"]);
    expect(defs).toHaveLength(1);
    expect(defs[0].inputSchema).toBeTruthy();

    expect(ConnectorTool.riskFor!({ action: "status" })).toBe("read-only");
    expect(ConnectorTool.riskFor!({ action: "github", op: "notifications" })).toBe("read-only");
    expect(ConnectorTool.riskFor!({ action: "mail", op: "list_unread" })).toBe("read-only");
    expect(ConnectorTool.riskFor!({ action: "mail", op: "create_draft" })).toBe("reversible-write");
    expect(ConnectorTool.riskFor!({ action: "github", op: "comment" })).toBe("destructive-exec");
    expect(ConnectorTool.riskFor!({ action: "telegram", op: "send_message" })).toBe("destructive-exec");
  });
});
