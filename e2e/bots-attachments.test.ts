import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const PORT = 5150 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;

let dataDir = "";
let workspace = "";
let server: ReturnType<typeof Bun.spawn> | null = null;
let serverLog = "";

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let body: unknown;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${text.slice(0, 600)}`);
  return body as T;
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "chorux-e2e-bot-attach-data-"));
  workspace = mkdtempSync(join(tmpdir(), "chorux-e2e-bot-attach-work-"));
  server = Bun.spawn(["bun", "apps/server/src/index.ts"], {
    cwd: REPO,
    env: {
      ...process.env,
      CHORUX_MOCK: "1",
      CHORUX_PORT: String(PORT),
      CHORUX_DATA_DIR: dataDir,
      CHORUX_CWD: workspace,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const collect = async (stream: ReadableStream<Uint8Array> | undefined) => {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        serverLog += decoder.decode(value, { stream: true });
      }
    } catch { /* killed */ }
  };
  void collect(server.stdout as ReadableStream<Uint8Array>);
  void collect(server.stderr as ReadableStream<Uint8Array>);

  const started = Date.now();
  while (Date.now() - started < 25_000) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not start. Log:\n${serverLog}`);
}, 40_000);

afterAll(async () => {
  server?.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 400));
  try { server?.kill("SIGKILL"); } catch { /* noop */ }
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

describe("Bots: media, documents & folder attachments E2E", () => {
  test("ensures bot session on upload, handles media/docs/binary guard/folder, and runs media-only + crew prompts", async () => {
    const created = await api<{ bot: { id: string; name: string } }>("/api/bots", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "MediaAnalyst", role: "analyst", capabilities: ["web", "files"] }),
    });
    const botId = created.bot.id;

    // 1. Pre-send session resolution works cleanly for brand-new bots
    const ensured = await api<{ sessionId: string }>(`/api/bots/${botId}/session`, { method: "POST" });
    expect(ensured.sessionId).toBeTruthy();

    // 2. Upload mixed media & documents: PNG, PDF, MP3, FLAC, MD, and binary XLSX
    const form = new FormData();
    const names = ["shot.png", "brief.pdf", "voice.mp3", "master.flac", "notes.md", "sheet.xlsx"];
    form.append("paths", JSON.stringify(names));
    form.append("files", new File([PNG_1X1], "shot.png", { type: "image/png" }));
    form.append("files", new File([Buffer.from("%PDF-1.4\n%fake\n")], "brief.pdf", { type: "application/pdf" }));
    form.append("files", new File([Buffer.from("ID3\x03\x00\x00\x00")], "voice.mp3", { type: "audio/mpeg" }));
    form.append("files", new File([Buffer.from("fLaC\x00\x00")], "master.flac", { type: "audio/flac" }));
    form.append("files", new File([Buffer.from("# Launch Checklist\n- Test media upload\n")], "notes.md", { type: "text/markdown" }));
    form.append("files", new File([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x08])], "sheet.xlsx"));

    const uploaded = await api<{ attachments: Array<{ id: string; kind: string; name: string; path?: string; text?: string; meta?: Record<string, unknown> }> }>(
      `/api/sessions/${ensured.sessionId}/upload`,
      { method: "POST", body: form },
    );
    expect(uploaded.attachments.length).toBe(6);
    const byName = new Map(uploaded.attachments.map((item) => [item.name, item]));
    expect(byName.get("shot.png")?.kind).toBe("image");
    expect(byName.get("brief.pdf")?.kind).toBe("pdf");
    expect(byName.get("voice.mp3")?.kind).toBe("audio");
    expect(byName.get("master.flac")?.kind).toBe("audio");
    expect(byName.get("notes.md")?.kind).toBe("text");
    expect(byName.get("notes.md")?.text).toContain("Launch Checklist");
    expect(byName.get("sheet.xlsx")?.meta?.binary).toBe(true);
    expect(byName.get("sheet.xlsx")?.text).toContain("[Attached file sheet.xlsx");

    // 3. Dropped folder upload resolves as folder map attachment
    const folderForm = new FormData();
    folderForm.append("paths", JSON.stringify(["project-drop/README.md", "project-drop/src/main.ts"]));
    folderForm.append("files", new File(["# Drop\n"], "README.md"));
    folderForm.append("files", new File(["export const ready = true;\n"], "main.ts"));
    const folderRes = await api<{ attachments: Array<{ id: string; kind: string; name: string }> }>(
      `/api/sessions/${ensured.sessionId}/upload`,
      { method: "POST", body: folderForm },
    );
    expect(folderRes.attachments).toHaveLength(1);
    expect(folderRes.attachments[0]?.kind).toBe("folder");

    // 4. Verify /api/attachment serves PDF & Audio with proper Content-Type
    const pdfRes = await fetch(`${BASE}/api/attachment?path=${encodeURIComponent(byName.get("brief.pdf")!.path!)}`);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toContain("application/pdf");

    const audioRes = await fetch(`${BASE}/api/attachment?path=${encodeURIComponent(byName.get("voice.mp3")!.path!)}`);
    expect(audioRes.status).toBe(200);
    expect(audioRes.headers.get("content-type")).toContain("audio/mpeg");

    // 5. Media-only send (no message text) succeeds and persists attachment parts in bot session
    const allAttachments = [...uploaded.attachments, ...folderRes.attachments];
    const runRes = await api<{ sessionId: string; status: string }>(`/api/bots/${botId}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ attachments: allAttachments }),
    });
    expect(runRes.sessionId).toBe(ensured.sessionId);

    const detail = await api<{ messages: Array<{ role: string; parts: Array<{ type: string; attachment?: { name: string } }> }> }>(
      `/api/sessions/${ensured.sessionId}`,
    );
    const attachedNames = detail.messages
      .filter((msg) => msg.role === "user")
      .flatMap((msg) => msg.parts.filter((part) => part.type === "attachment").map((part) => part.attachment?.name));
    expect(attachedNames).toContain("shot.png");
    expect(attachedNames).toContain("brief.pdf");
    expect(attachedNames).toContain("voice.mp3");
    expect(attachedNames).toContain("sheet.xlsx");
  });
});
