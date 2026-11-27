import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReadTool } from "../src/files";

test("Read returns SVG files as text rather than broken raster image attachments", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chorux-read-svg-"));
  try {
    const svgPath = join(dir, "logo.svg");
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="5"/></svg>');
    const res = await ReadTool.execute(
      { file_path: svgPath },
      { cwd: dir, fileState: { recordRead: async () => {} } } as any,
    );
    expect(res.attachments).toBeUndefined();
    expect(res.content).toContain("<svg");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
