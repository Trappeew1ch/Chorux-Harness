import { afterAll, describe, expect, test } from "bun:test";
import { fetchWithRetry } from "../src/index";

const servers: Array<ReturnType<typeof Bun.serve>> = [];

function serve(handler: () => Response | Promise<Response>): ReturnType<typeof Bun.serve> {
  const server = Bun.serve({ port: 0, fetch: handler });
  servers.push(server);
  return server;
}

afterAll(() => {
  for (const server of servers) server.stop(true);
});

describe("fetchWithRetry", () => {
  test("identifies a refused socket and leaves retry to the user", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    const url = `http://127.0.0.1:${server.port}`;
    await server.stop(true);
    let retries = 0;
    await expect(fetchWithRetry(url, {}, {
      attempts: 3, baseDelayMs: 0, onRetry: () => { retries++; },
    })).rejects.toMatchObject({ code: "connection_refused" });
    expect(retries).toBe(0);
  });

  test("retries 429 responses and returns the successful response", async () => {
    let hits = 0;
    const server = serve(() => {
      hits++;
      if (hits < 3) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
      }
      return Response.json({ ok: true });
    });

    const res = await fetchWithRetry(
      `http://127.0.0.1:${server.port}/`,
      {},
      { attempts: 3, baseDelayMs: 5, maxDelayMs: 10 },
    );

    expect(res.ok).toBe(true);
    expect(await res.json()).toEqual({ ok: true });
    expect(hits).toBe(3);
  });

  test("returns the last retryable response when attempts are exhausted", async () => {
    let hits = 0;
    const server = serve(() => {
      hits++;
      return new Response("unavailable", { status: 503 });
    });

    const res = await fetchWithRetry(
      `http://127.0.0.1:${server.port}/`,
      {},
      { attempts: 2, baseDelayMs: 5, maxDelayMs: 10 },
    );

    expect(res.ok).toBe(false);
    expect(res.status).toBe(503);
    expect(hits).toBe(2);
  });

  test("rejects immediately when the signal is already aborted", async () => {
    let hits = 0;
    const server = serve(() => {
      hits++;
      return Response.json({ ok: true });
    });
    const controller = new AbortController();
    controller.abort();

    let error: any;
    try {
      await fetchWithRetry(`http://127.0.0.1:${server.port}/`, { signal: controller.signal });
    } catch (err) {
      error = err;
    }

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("AbortError");
    expect(error.message.startsWith("Request aborted")).toBe(true);
    expect(hits).toBe(0);
  });
});

test("onRetry reports each backoff before it sleeps", async () => {
  const seen: Array<{ attempt: number; attempts: number; waitMs: number; status?: number }> = [];
  let hits = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      hits++;
      return hits < 3
        ? new Response("busy", { status: 429, headers: { "retry-after": "0" } })
        : new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    },
  });
  try {
    const res = await fetchWithRetry(`http://127.0.0.1:${server.port}/x`, { method: "GET" }, {
      attempts: 3, baseDelayMs: 5, maxDelayMs: 10,
      onRetry: (info) => seen.push({ attempt: info.attempt, attempts: info.attempts, waitMs: info.waitMs, status: info.status }),
    });
    expect(res.ok).toBe(true);
    expect(hits).toBe(3);
    expect(seen.length).toBe(2);
    expect(seen.every((s) => s.status === 429 && s.attempts === 3)).toBe(true);
    expect(seen[0].attempt).toBe(1);
    expect(seen[1].attempt).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("does not truncate a long provider cooldown into a retryable two-minute delay", async () => {
  let retries = 0;
  const server = serve(() => new Response("quota", { status: 429, headers: { "retry-after": "3600" } }));
  const res = await fetchWithRetry(`http://127.0.0.1:${server.port}/`, {}, {
    attempts: 2, onRetry: () => { retries++; throw new Error("unexpected retry"); },
  });
  expect(res.status).toBe(429);
  expect(retries).toBe(0);
});
