import { describe, expect, test } from "bun:test";
import { connectorBrandStyle, resolveConnectorBrandKey } from "./BrandIcons";

describe("Connector brand icon resolution", () => {
  test("maps built-in and custom website connectors to LobeHub / brand SVG keys", () => {
    expect(resolveConnectorBrandKey({ id: "github", kind: "github", label: "GitHub" })).toBe("github");
    expect(resolveConnectorBrandKey({ id: "apple-mail", kind: "apple-mail", label: "Apple Mail" })).toBe("apple-mail");
    expect(resolveConnectorBrandKey({ id: "gmail", kind: "gmail", label: "Gmail Web", domains: ["mail.google.com"] })).toBe("gmail");
    expect(resolveConnectorBrandKey({ id: "x", kind: "x", label: "X (Twitter)", domains: ["x.com"] })).toBe("x");
    expect(resolveConnectorBrandKey({ id: "linkedin", kind: "linkedin", label: "LinkedIn" })).toBe("linkedin");
    expect(resolveConnectorBrandKey({ id: "reddit", kind: "reddit", label: "Reddit" })).toBe("reddit");
    expect(resolveConnectorBrandKey({ id: "telegram", kind: "telegram", label: "Telegram" })).toBe("telegram");
    expect(resolveConnectorBrandKey({ id: "custom-1", kind: "web", label: "Threads", loginUrl: "https://www.threads.com/login" })).toBe("threads");
    expect(resolveConnectorBrandKey({ id: "custom-2", kind: "web", label: "My Workspace", domains: ["notion.so"] })).toBe("notion");
    expect(resolveConnectorBrandKey({ id: "custom-3", kind: "web", label: "Photo Feed", loginUrl: "https://instagram.com" })).toBe("instagram");
    expect(resolveConnectorBrandKey({ id: "custom-4", kind: "web", label: "Intranet", loginUrl: "https://internal.corp" })).toBe("web");

    expect(connectorBrandStyle({ id: "threads", kind: "web", label: "Threads" })).toBeDefined();
    expect(connectorBrandStyle({ id: "custom", kind: "web", label: "Intranet" })).toBeUndefined();
  });
});
