import { timingSafeEqual } from "node:crypto";
import { writeFile } from "node:fs/promises";

const token = process.env.CHORUX_RUNNER_TOKEN;
const readyFile = process.env.CHORUX_CI_READY_FILE;
if (!token || !/^[a-f0-9]{64}$/.test(token) || !readyFile) throw new Error("Start this process through the CI runner.");

delete process.env.CHORUX_RUNNER_TOKEN;
delete process.env.CHORUX_CI_READY_FILE;
process.env.CHORUX_EPHEMERAL_RUNNER = "1";

const expected = Buffer.from(token);
const { default: config } = await import("../apps/server/src/index");
const server = Bun.serve({
  ...config,
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const header = request.headers.get("x-chorux-runner") ?? "";
    const provided = Buffer.from(header);
    if (provided.length !== expected.length || !timingSafeEqual(expected, provided)) {
      return Response.json({ error: "Runner authentication required." }, { status: 401 });
    }
    return config.fetch(request);
  },
});

await writeFile(readyFile, JSON.stringify({ port: server.port }), { flag: "wx", mode: 0o600 });
