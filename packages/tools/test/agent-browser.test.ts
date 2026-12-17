import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "@chorux/storage";
import {
  BackgroundProcesses,
  BrowserTool,
  closeBrowsers,
  FileStateTracker,
  getSessionBrowserState,
  getSessionBrowserThumb,
  PermissionGate,
  PersistentShell,
  screenshotBrowser,
  type ToolContext,
} from "../src";
import { claimBrowserRun, releaseBrowserRun, hasThreadsSession, BROWSER_SESSION_COOKIE_TTL_SECONDS, capSnapshotText, collectPersistentCookieUpgrades, detectEgoLiteCdp, MAX_DEFAULT_SNAPSHOT_CHARS, MAX_TABS_PER_SPACE, normalizeImportedCookie } from "../src/browser";

const hasChrome = Boolean(await screenshotBrowser());

describe("agent-browser CDP engine", () => {
  test.skipIf(!hasChrome)("handles AX snapshots, @eN refs, hints, contenteditable, occlusion, stale refs, delta diffs, tabs, slots, upload, vision annotations, and thumbnails", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/social") {
          return new Response(`<!doctype html>
<html>
<head><title>Social Multi-Post Fixture</title></head>
<body style="font-family:sans-serif; padding:24px;">
  <h1>Social Composer</h1>
  <div id="composer" contenteditable="true" role="textbox" aria-label="Write a thread"
       style="width:400px; min-height:48px; border:1px solid #999; padding:8px;"></div>
  <button id="publish-btn" onclick="
    const txt = document.getElementById('composer').innerText.trim();
    if (!txt) return;
    const art = document.createElement('article');
    art.innerHTML = '<h2>Post by @you</h2><p>' + txt + '</p><button aria-label=\\'Like\\'>Like</button>';
    document.getElementById('feed').prepend(art);
    document.getElementById('composer').innerText = '';
    document.getElementById('status').textContent = 'Published!';
  ">Publish</button>
  <input id="media-file" type="file" />
  <span id="status"></span>
  <section id="feed">
    <article>
      <h2>Post by @alice</h2>
      <p>First post</p>
      <button aria-label="Like">Like</button>
    </article>
    <article>
      <h2>Post by @bob</h2>
      <p>Second post</p>
      <button aria-label="Like">Like</button>
    </article>
  </section>
  <a id="next-link" href="/page2">Next Page</a>
  <div id="blocker" style="display:none; position:fixed; inset:0; background:rgba(0,0,0,0.6); z-index:99;">Consent Wall</div>
  <div style="width:650px;height:80px"><button onclick="this.textContent='Opened'">Новая публикация</button></div>
  <button id="show-blocker" onclick="document.getElementById('blocker').style.display='block'">Open Modal</button>
</body>
</html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (url.pathname === "/page2") {
          return new Response(`<!doctype html><html><head><title>Page Two</title></head><body><h1>Second Screen</h1><button id="p2-btn">Finish</button></body></html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (url.pathname === "/tab-two") {
          return new Response(`<!doctype html><html><head><title>X Network</title></head><body><h1>X Feed</h1><button id="repost">Repost</button></body></html>`, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const dataDir = mkdtempSync(join(tmpdir(), "chorux-ab-data-"));
    const cwd = mkdtempSync(join(tmpdir(), "chorux-ab-work-"));
    const profileBase = join(dataDir, "bot-profile");
    const sampleUpload = join(cwd, "photo.txt");
    writeFileSync(sampleUpload, "sample-media-bytes");

    const db = new Storage(":memory:");
    const sess = db.createSession({ cwd, title: "agent-browser test" });
    const events: unknown[] = [];
    const baseCtx: ToolContext = {
      sessionId: sess.id,
      cwd,
      storage: db,
      emit: (e) => events.push(e),
      signal: AbortSignal.timeout(45_000),
      permissions: new PermissionGate("yolo"),
      planMode: { active: false },
      fileState: new FileStateTracker(db, sess.id),
      shell: new PersistentShell(cwd),
      background: new BackgroundProcesses(tmpdir()),
      tmpDir: tmpdir(),
      attachmentsDir: dataDir,
      defaultBrowserProfileDir: profileBase,
      browserVisionCapable: true,
    };

    try {
      const socialUrl = `http://127.0.0.1:${server.port}/social`;
      const opened = await BrowserTool.execute({ action: "open", url: socialUrl, label: "threads" }, baseCtx);
      const openData = JSON.parse(opened.content) as { snapshot: string; refCount: number; tabs: Array<{ tabId: string; label?: string }> };
      expect(openData.refCount).toBeGreaterThanOrEqual(5);
      // Duplicate Like buttons get distinct hints naming their parent article headings
      expect(openData.snapshot).toContain("in:Post by @alice");
      expect(openData.snapshot).toContain("in:Post by @bob");
      expect(openData.tabs[0].label).toBe("threads");

      // Snapshot delta on unchanged page returns unchanged
      const snap1 = await BrowserTool.execute({ action: "snapshot", compact: true }, baseCtx);
      const snap1Json = JSON.parse(snap1.content) as { mode: string; refs?: unknown };
      expect(snap1Json.mode).toBe("full");

      const snapDeltaUnchanged = await BrowserTool.execute({ action: "snapshot", compact: true, delta: true }, baseCtx);
      const deltaUnchangedJson = JSON.parse(snapDeltaUnchanged.content) as { mode: string; snapshot: string };
      expect(deltaUnchangedJson.mode).toBe("unchanged");

      // Locate contenteditable composer via snapshot @eN ref and publish multi-line post
      const composerMatch = openData.snapshot.match(/textbox "Write a thread" \[[^\]]*ref=(e\d+)/);
      const publishMatch = openData.snapshot.match(/button "Publish" \[[^\]]*ref=(e\d+)/);
      expect(composerMatch).toBeTruthy();
      expect(publishMatch).toBeTruthy();

      await BrowserTool.execute({ action: "fill", ref: `@${composerMatch![1]}`, text: "Line one post\nLine two post" }, baseCtx);
      await BrowserTool.execute({ action: "click", ref: `@${publishMatch![1]}` }, baseCtx);

      // Snapshot delta shows new published article cleanly!
      const snapDeltaChanged = await BrowserTool.execute({ action: "snapshot", compact: true, delta: true }, baseCtx);
      const deltaChangedJson = JSON.parse(snapDeltaChanged.content) as { mode: string; additions: number; snapshot: string };
      expect(deltaChangedJson.mode).toBe("delta");
      expect(deltaChangedJson.additions).toBeGreaterThan(0);
      expect(deltaChangedJson.snapshot).toContain("Post by @you");

      // File upload into <input type="file">
      await BrowserTool.execute({ action: "upload", selector: "#media-file", paths: ["photo.txt"] }, baseCtx);
      const fileCount = await BrowserTool.execute({ action: "eval", expression: "document.getElementById('media-file').files.length" }, baseCtx);
      expect(JSON.parse(fileCount.content).result).toBe(1);

      // Multi-tab workflow: open second tab labeled "x" and switch back & forth
      const tab2Url = `http://127.0.0.1:${server.port}/tab-two`;
      const tab2 = await BrowserTool.execute({ action: "tab_new", url: tab2Url, label: "x" }, baseCtx);
      const tab2Json = JSON.parse(tab2.content) as { created: { tabId: string; label: string }; tabs: Array<{ label?: string }> };
      expect(tab2Json.created.label).toBe("x");
      expect(tab2Json.tabs.length).toBe(2);

      // Isolated secondary browser slot in parallel
      const slot2 = await BrowserTool.execute({ action: "open", url: socialUrl, browser: "account-2" }, baseCtx);
      const slot2Json = JSON.parse(slot2.content) as { tabs: unknown[] };
      expect(slot2Json.tabs.length).toBe(3);

      // Switch back to first slot "threads" tab & verify occlusion detection
      await BrowserTool.execute({ action: "tab_switch", tab: "threads" }, baseCtx);
      await BrowserTool.execute({ action: "find", by: "text", value: "Новая публикация", act: "click" }, baseCtx);
      const modalButton = await BrowserTool.execute({ action: "eval", expression: "document.body.innerText.includes('Opened')" }, baseCtx);
      expect(JSON.parse(modalButton.content).result).toBe(true);
      await BrowserTool.execute({ action: "find", by: "role", value: "button", name: "Open Modal", act: "click" }, baseCtx);
      await expect(BrowserTool.execute({ action: "click", selector: "#next-link" }, baseCtx)).rejects.toThrow(/covered by <div#blocker>/);

      // Dismiss blocker, then verify vision annotated screenshot + text-only note + thumbnail
      await BrowserTool.execute({ action: "eval", expression: "document.getElementById('blocker').style.display='none'" }, baseCtx);
      const annoShot = await BrowserTool.execute({ action: "screenshot", annotate: true }, baseCtx);
      expect(annoShot.content).toContain("Annotated elements:");
      expect(annoShot.attachments?.[0]?.kind).toBe("image");
      expect(readFileSync(annoShot.attachments![0].path).subarray(0, 4).toString("hex")).toBe("89504e47");
      const leftover = await BrowserTool.execute({ action: "eval", expression: "Boolean(document.getElementById('__chorux_agent_annotations__'))" }, baseCtx);
      expect(JSON.parse(leftover.content).result).toBe(false);

      const noVisionShot = await BrowserTool.execute({ action: "screenshot" }, { ...baseCtx, browserVisionCapable: false });
      expect(noVisionShot.content).toContain("no image vision");

      // Request user attention + verify thumbnail cache & state
      const reqRes = await BrowserTool.execute({ action: "request_user", reason: "Complete 2FA on Threads" }, baseCtx);
      expect(JSON.parse(reqRes.content).status).toBe("waiting_for_user");
      const liveState = getSessionBrowserState(sess.id);
      expect(liveState?.open).toBe(true);
      expect(liveState?.attentionReason).toBe("Complete 2FA on Threads");
      const thumb = getSessionBrowserThumb(sess.id);
      expect(thumb?.data.length).toBeGreaterThan(200);

      // Navigate to page 2 -> stale ref from page 1 must throw stale-document error
      await BrowserTool.execute({ action: "open", url: `http://127.0.0.1:${server.port}/page2` }, baseCtx);
      await expect(BrowserTool.execute({ action: "click", ref: `@${publishMatch![1]}` }, baseCtx)).rejects.toThrow(/no longer loaded|Unknown ref/i);

      await BrowserTool.execute({ action: "eval", expression: "document.cookie='fixture=retained; Max-Age=600; Path=/'" }, baseCtx);
      await BrowserTool.execute({ action: "close" }, baseCtx);
      await BrowserTool.execute({ action: "open", url: socialUrl }, baseCtx);
      const retained = await BrowserTool.execute({ action: "eval", expression: "document.cookie.includes('fixture=retained')" }, baseCtx);
      expect(JSON.parse(retained.content).result).toBe(true);
      await BrowserTool.execute({ action: "close" }, baseCtx);
      expect(getSessionBrowserState(sess.id)).toBeUndefined();
    } finally {
      closeBrowsers(sess.id);
      server.stop(true);
      db.close();
      baseCtx.shell.dispose();
      baseCtx.background.disposeAll();
      rmSync(dataDir, { force: true, recursive: true });
      rmSync(cwd, { force: true, recursive: true });
    }
  }, 60_000);

  test("collectPersistentCookieUpgrades extends session cookies by 30 days while leaving persistent cookies untouched", () => {
    const nowMs = 1_700_000_000_000;
    const upgrades = collectPersistentCookieUpgrades([
      { name: "sid", value: "abc", domain: ".example.com", path: "/", session: true, httpOnly: true, secure: true },
      { name: "pref", value: "dark", domain: ".example.com", path: "/", session: false, expires: 1_750_000_000 },
    ], nowMs);
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0].name).toBe("sid");
    expect(upgrades[0].expires).toBe(Math.floor(nowMs / 1000) + BROWSER_SESSION_COOKIE_TTL_SECONDS);
  });

  test("normalizeImportedCookie maps sameSite, handles hostOnly/__Host-, and extends session cookies", () => {
    const nowMs = 1_700_000_000_000;
    const expectedExpiry = Math.floor(nowMs / 1000) + BROWSER_SESSION_COOKIE_TTL_SECONDS;

    const regular = normalizeImportedCookie({
      name: "sessionid",
      value: "secret",
      domain: ".threads.com",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "no_restriction",
      session: true,
    }, nowMs);
    expect(regular).toEqual({
      name: "sessionid",
      value: "secret",
      domain: ".threads.com",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "None",
      expires: expectedExpiry,
    });

    const hostPrefix = normalizeImportedCookie({
      name: "__Host-csrf",
      value: "tok",
      domain: ".x.com",
      path: "/ignored",
      secure: true,
      sameSite: "lax",
      expirationDate: 1_800_000_000,
    }, nowMs);
    expect(hostPrefix).toEqual({
      name: "__Host-csrf",
      value: "tok",
      url: "https://x.com/",
      path: "/",
      secure: true,
      httpOnly: false,
      sameSite: "Lax",
      expires: 1_800_000_000,
    });

    expect(normalizeImportedCookie({
      name: "__Host-bad",
      value: "x",
      domain: "x.com",
      secure: false,
    }, nowMs)).toBeUndefined();
  });

  test("capSnapshotText enforces 6,000-char default cap unless full=true", () => {
    expect(MAX_TABS_PER_SPACE).toBe(8);
    expect(MAX_DEFAULT_SNAPSHOT_CHARS).toBe(6_000);
    const short = "button \"OK\" [ref=e1]";
    expect(capSnapshotText(short, false, 1)).toBe(short);
    const long = "a".repeat(8_000);
    const capped = capSnapshotText(long, false, 42);
    expect(capped.length).toBeLessThan(6_200);
    expect(capped).toContain("snapshot capped at 6000 chars (42 total refs)");
    expect(capSnapshotText(long, true, 42)).toBe(long);
  });

  test("detectEgoLiteCdp reports builtin fallback cleanly when Ego-Lite is absent", async () => {
    const status = await detectEgoLiteCdp();
    expect(status.builtin).toBe(true);
    expect(typeof status.egoLiteInstalled).toBe("boolean");
    expect(typeof status.egoLiteRunning).toBe("boolean");
  });

  test.skipIf(!hasChrome)("supports Space batch automation, space_list/space_close, and 8-tab Space auto-eviction", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        return new Response(`<!doctype html><html><head><title>Page ${url.pathname}</title></head><body>
          <h1>Batch Space ${url.pathname}</h1>
          <input id="note" type="text" aria-label="Note" />
          <button id="go" onclick="document.getElementById('out').textContent = document.getElementById('note').value">Submit</button>
          <div id="out"></div>
        </body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
      },
    });
    const dataDir = mkdtempSync(join(tmpdir(), "chorux-ab-batch-"));
    const cwd = mkdtempSync(join(tmpdir(), "chorux-ab-batch-cwd-"));
    const db = new Storage(":memory:");
    const sess = db.createSession({ cwd, title: "batch space test" });
    const ctx: ToolContext = {
      sessionId: sess.id,
      cwd,
      storage: db,
      emit: () => undefined,
      signal: AbortSignal.timeout(45_000),
      permissions: new PermissionGate("yolo"),
      planMode: { active: false },
      fileState: new FileStateTracker(db, sess.id),
      shell: new PersistentShell(cwd),
      background: new BackgroundProcesses(tmpdir()),
      tmpDir: tmpdir(),
      attachmentsDir: dataDir,
      defaultBrowserProfileDir: join(dataDir, "profile"),
      browserVisionCapable: false,
    };
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const batchRes = await BrowserTool.execute({
        action: "batch",
        space: "social-1",
        stepDelayMs: 20,
        steps: [
          { action: "open", url: `${base}/one` },
          { action: "fill", selector: "#note", text: "Hello Space Batch" },
          { action: "click", selector: "#go" },
          { action: "wait_for", text: "Hello Space Batch", timeoutMs: 2000 },
          { action: "read", selector: "#out" },
        ],
      }, ctx);
      expect(batchRes.isError).toBeUndefined();
      const parsed = JSON.parse(batchRes.content) as { completedSteps: number; results: string[]; snapshot?: string };
      expect(parsed.completedSteps).toBe(5);
      expect(parsed.results.some((r) => r.includes("Hello Space Batch"))).toBe(true);
      expect(parsed.snapshot).toBeTruthy();

      const worker = { ...ctx, sessionId: "mission-worker", browserSessionId: sess.id };
      try {
        const shared = await BrowserTool.execute({ action: "read", selector: "#out" }, worker);
        expect(shared.content).toContain("Hello Space Batch");
        expect(() => claimBrowserRun(sess.id, "other-worker")).toThrow("busy");
        await BrowserTool.execute({ action: "request_user", reason: "Confirm fixture" }, worker);
        expect(getSessionBrowserState(sess.id)?.attentionReason).toBe("Confirm fixture");
        expect(getSessionBrowserState(worker.sessionId)?.open).toBeFalsy();
      } finally { releaseBrowserRun(worker.sessionId); }
      const spaces = await BrowserTool.execute({ action: "space_list" }, ctx);
      const spacesJson = JSON.parse(spaces.content) as { spaces: Array<{ space: string; tabCount: number }>; maxTabsPerSpace: number };
      expect(spacesJson.maxTabsPerSpace).toBe(8);
      expect(spacesJson.spaces.some((s) => s.space === "social-1")).toBe(true);

      // Opening 9 tabs in the same Space auto-evicts oldest inactive tab instead of throwing.
      for (let i = 2; i <= 10; i++) {
        await BrowserTool.execute({ action: "tab_new", space: "social-1", url: `${base}/t${i}` }, ctx);
      }
      const afterTabs = JSON.parse((await BrowserTool.execute({ action: "tab_list", space: "social-1" }, ctx)).content) as { tabs: unknown[] };
      expect(afterTabs.tabs.length).toBeLessThanOrEqual(8);

      const closed = JSON.parse((await BrowserTool.execute({ action: "space_close", space: "social-1" }, ctx)).content) as { closed: string; spaces: unknown[] };
      expect(closed.closed).toBe("social-1");
      expect(closed.spaces).toHaveLength(0);
    } finally {
      closeBrowsers(sess.id);
      server.stop(true);
      db.close();
      ctx.shell.dispose();
      ctx.background.disposeAll();
      rmSync(dataDir, { force: true, recursive: true });
      rmSync(cwd, { force: true, recursive: true });
    }
  }, 60_000);
});

test("Threads imports require a non-expired session for the right domain", () => {
  const valid = { name: "sessionid", value: "fixture", domain: ".threads.com" };
  expect(hasThreadsSession([valid])).toBe(true);
  expect(hasThreadsSession([{ ...valid, name: "csrftoken" }])).toBe(false);
  expect(hasThreadsSession([{ ...valid, domain: ".instagram.com" }])).toBe(false);
  expect(hasThreadsSession([{ ...valid, expirationDate: 1 }])).toBe(false);
});
