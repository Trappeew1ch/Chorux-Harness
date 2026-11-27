import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserSmoke, readBrowserSmoke, screenshotBrowser } from "../src";

test("browser smoke accepts only credential-free local URLs and bounded selectors", () => {
  const url = "http://127.0.0.1:8010/smoke";
  expect(readBrowserSmoke({ url, selector: "  main h1 " })).toEqual({ url, selector: "main h1" });
  for (const target of ["https://example.test", "file:///etc/hosts", "http://secret@localhost:3000", url + "?token=value", url + "#code"]) {
    expect(readBrowserSmoke({ url: target, selector: "main" })).toBeUndefined();
  }
  expect(readBrowserSmoke({ url, selector: " " })).toBeUndefined();
});

test.skipIf(!await screenshotBrowser())("renders an isolated local page and returns DOM, console and PNG", async () => {
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/favicon.ico") return new Response(null, { status: 204 });
      const script = path === "/error" ? "<script>console.error('fixture issue');</script>" : "";
      return new Response("<!doctype html><title>Local smoke</title><main><h1>Ready</h1></main>" + script,
        { headers: { "content-type": "text/html" } });
    },
  });
  const output = mkdtempSync(join(tmpdir(), "chorux-browser-artifacts-"));
  try {
    const check = (path: string, selector: string) =>
      browserSmoke({ url: new URL(path, server.url).href, selector }, output, AbortSignal.timeout(18_000));
    const passed = await check("/ready", "h1");
    expect(passed.isError).toBe(false);
    expect(JSON.parse(passed.content)).toMatchObject({ status: "passed", visible: true, element: "h1", consoleErrors: [] });
    const png = readFileSync(passed.attachments![0].path);
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const failure = await check("/error", "h1");
    expect(failure.isError).toBe(true);
    expect(JSON.parse(failure.content)).toMatchObject({ status: "failed", visible: true, consoleErrors: ["console.error"] });
    expect(failure.attachments?.[0].kind).toBe("image");
    const absent = await check("/ready", ".not-present");
    expect(absent.isError).toBe(true);
    expect(JSON.parse(absent.content)).toMatchObject({ status: "failed", visible: false });
  } finally {
    server.stop(true);
    rmSync(output, { force: true, recursive: true });
  }
}, 60_000);
