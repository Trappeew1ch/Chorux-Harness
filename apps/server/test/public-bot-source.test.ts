import { describe, expect, test } from "bun:test";
import {
  assertPublicHostname,
  fetchPublicBotSource,
  isPrivateAddress,
  parsePublicTarget,
  type PinnedRequest,
  type PinnedResponse,
} from "../src/public-bot-source";

const PUBLIC_V4 = "93.184.216.34";
const PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946";

function boring(): { calls: PinnedRequest[]; fetchOnce: (req: PinnedRequest) => Promise<PinnedResponse> } {
  const calls: PinnedRequest[] = [];
  return {
    calls,
    fetchOnce: async (req) => {
      calls.push(req);
      return { status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("hello world") };
    },
  };
}

/** resolve() seam that maps every hostname to a fixed public address. */
const publicDns = (hostname: string) => {
  if (!hostname) throw new Error("missing hostname");
  return Promise.resolve([{ address: PUBLIC_V4, family: 4 }]);
};

describe("parsePublicTarget", () => {
  test("accepts http/https and defaults a missing scheme to https", () => {
    expect(parsePublicTarget("https://example.com/a?b=1").toString()).toBe("https://example.com/a?b=1");
    expect(parsePublicTarget("http://example.com").protocol).toBe("http:");
    expect(parsePublicTarget("example.com/docs").toString()).toBe("https://example.com/docs");
  });

  test("rejects non-web schemes, credentials and empty input", () => {
    expect(() => parsePublicTarget("file:///etc/passwd")).toThrow("http or https");
    expect(() => parsePublicTarget("ftp://example.com/x")).toThrow("http or https");
    expect(() => parsePublicTarget("javascript:alert(1)")).toThrow();
    expect(() => parsePublicTarget("data:text/html,hi")).toThrow("http or https");
    expect(() => parsePublicTarget("mailto:a@example.com")).toThrow("http or https");
    expect(parsePublicTarget("//example.com/x").toString()).toBe("https://example.com/x");
    expect(() => parsePublicTarget("https://user:pass@example.com/")).toThrow("credentials");
    expect(() => parsePublicTarget("https://user@example.com/")).toThrow("credentials");
    expect(() => parsePublicTarget("   ")).toThrow("empty");
    expect(() => parsePublicTarget(42 as unknown as string)).toThrow("string");
    expect(() => parsePublicTarget("https://example.com/" + "a".repeat(2100))).toThrow("too long");
  });
});

describe("isPrivateAddress", () => {
  test("flags loopback, private, link-local, CGNAT and reserved ranges", () => {
    for (const address of [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1",
      "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
      "::1", "::", "fe80::1", "fd00::1", "fc00::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:10.0.0.1", "not-an-ip", "",
    ]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
  });

  test("rejects non-global, deprecated and translation-encoded IPv6 ranges", () => {
    for (const address of [
      "fec0::1", "fec0:0:0:ffff::1", "fe80::a00:1", "ff00::1", "100::1", "5f00::1",
      "2001:db8::1", "3fff::1", "64:ff9b::7f00:1", "64:ff9b::808:808",
      "2002:7f00:1::1", "2002:0a00:1::1", "2001:0:53aa:64c:3c2f:2c9c:7f00:1",
      "2001:10::1", "4000::1", "::7f00:1", "aaaa::1",
    ]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
  });

  test("allows ordinary public addresses", () => {
    expect(isPrivateAddress(PUBLIC_V4)).toBe(false);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(isPrivateAddress("1.1.1.1")).toBe(false);
    expect(isPrivateAddress(PUBLIC_V6)).toBe(false);
    expect(isPrivateAddress("2a00:1450:4001:80f::200e")).toBe(false);
    expect(isPrivateAddress("::ffff:8.8.8.8")).toBe(false);
  });
});

describe("assertPublicHostname", () => {
  test("rejects local, reserved and private hosts", () => {
    for (const host of [
      "localhost", "api.localhost", "metadata.google.internal", "printer.local",
      "router.home.arpa", "127.0.0.1", "10.0.0.1", "[::1]", "169.254.169.254", "0.0.0.0",
    ]) {
      expect(() => assertPublicHostname(host)).toThrow();
    }
  });

  test("rejects malformed hostnames and accepts public ones", () => {
    expect(() => assertPublicHostname("bad host")).toThrow();
    expect(() => assertPublicHostname("no-tld")).toThrow();
    expect(() => assertPublicHostname("")).toThrow();
    expect(() => assertPublicHostname("example.com")).not.toThrow();
    expect(() => assertPublicHostname("Example.COM.")).not.toThrow();
    expect(() => assertPublicHostname(PUBLIC_V4)).not.toThrow();
    expect(() => assertPublicHostname(PUBLIC_V6)).not.toThrow();
  });
});

describe("fetchPublicBotSource", () => {
  test("returns text from a vetted public origin, pinned to the resolved address", async () => {
    const seam = boring();
    const result = await fetchPublicBotSource("https://example.com/page", undefined, {
      resolve: publicDns,
      fetchOnce: seam.fetchOnce,
    });
    expect(result).toEqual({ url: "https://example.com/page", text: "hello world" });
    expect(seam.calls).toHaveLength(1);
    expect(seam.calls[0].address).toBe(PUBLIC_V4);
    expect(seam.calls[0].family).toBe(4);
    expect(seam.calls[0].url.hostname).toBe("example.com");
  });

  test("converts HTML to bounded plain text without script bodies", async () => {
    const html = `<html><head><style>p{color:red}</style><script>evil()</script></head>
      <body><h1>Title</h1><p>First &amp; second</p><script>alert(1)</script><p>Third</p></body></html>`;
    const result = await fetchPublicBotSource("https://example.com/", undefined, {
      resolve: publicDns,
      fetchOnce: async () => ({ status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from(html) }),
    });
    expect(result.text).toContain("Title");
    expect(result.text).toContain("First & second");
    expect(result.text).toContain("Third");
    expect(result.text).not.toContain("evil");
    expect(result.text).not.toContain("alert");
    expect(result.text).not.toContain("<p>");
  });

  test("truncates text to maxChars", async () => {
    const result = await fetchPublicBotSource("https://example.com/", undefined, {
      resolve: publicDns,
      maxChars: 5,
      fetchOnce: async () => ({ status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("abcdefghij") }),
    });
    expect(result.text).toBe("abcde");
  });

  test("refuses a hostname that resolves to a private address before connecting", async () => {
    const seam = boring();
    await expect(
      fetchPublicBotSource("https://evil.internal-mirror.com/", undefined, {
        resolve: async () => [{ address: "10.0.0.5", family: 4 }],
        fetchOnce: seam.fetchOnce,
      }),
    ).rejects.toThrow("private or local");
    expect(seam.calls).toHaveLength(0);
  });

  test("refuses private and local literal hosts without any DNS or connection", async () => {
    const seam = boring();
    for (const url of ["http://127.0.0.1/", "http://[::1]/", "http://169.254.169.254/latest/meta-data/", "http://localhost:8080/"]) {
      await expect(
        fetchPublicBotSource(url, undefined, { resolve: publicDns, fetchOnce: seam.fetchOnce }),
      ).rejects.toThrow();
    }
    expect(seam.calls).toHaveLength(0);
  });

  test("re-validates every redirect hop and blocks a hop to a private host", async () => {
    const seam = boring();
    await expect(
      fetchPublicBotSource("https://example.com/start", undefined, {
        resolve: publicDns,
        fetchOnce: async (req) => {
          seam.calls.push(req);
          return { status: 302, headers: { location: "http://127.0.0.1/admin" }, body: Buffer.alloc(0) };
        },
      }),
    ).rejects.toThrow("private or local");
    expect(seam.calls).toHaveLength(1);
  });

  test("follows public redirects and reports the final URL", async () => {
    const seen: string[] = [];
    const result = await fetchPublicBotSource("https://example.com/a", undefined, {
      resolve: publicDns,
      fetchOnce: async (req) => {
        seen.push(req.url.toString());
        if (req.url.pathname === "/a") return { status: 301, headers: { location: "/b" }, body: Buffer.alloc(0) };
        return { status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("final") };
      },
    });
    expect(seen).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(result).toEqual({ url: "https://example.com/b", text: "final" });
  });

  test("rejects credentials and non-http redirect targets", async () => {
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: publicDns,
        fetchOnce: async () => ({ status: 302, headers: { location: "https://u:p@example.com/x" }, body: Buffer.alloc(0) }),
      }),
    ).rejects.toThrow("credentials");

    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: publicDns,
        fetchOnce: async () => ({ status: 302, headers: { location: "file:///etc/passwd" }, body: Buffer.alloc(0) }),
      }),
    ).rejects.toThrow();

    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: publicDns,
        fetchOnce: async () => ({ status: 302, headers: {}, body: Buffer.alloc(0) }),
      }),
    ).rejects.toThrow("Location");
  });

  test("stops after the redirect budget", async () => {
    let hops = 0;
    await expect(
      fetchPublicBotSource("https://example.com/0", undefined, {
        resolve: publicDns,
        maxRedirects: 2,
        fetchOnce: async (req) => {
          hops += 1;
          return { status: 307, headers: { location: `https://example.com/${hops}` }, body: Buffer.alloc(0) };
        },
      }),
    ).rejects.toThrow("Too many redirects");
    expect(hops).toBeLessThanOrEqual(3);
  });

  test("enforces the byte bound from headers and from body length", async () => {
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: publicDns,
        maxBytes: 16,
        fetchOnce: async () => ({
          status: 200,
          headers: { "content-type": "text/plain", "content-length": "1024" },
          body: Buffer.from("tiny"),
        }),
      }),
    ).rejects.toThrow("size limit");

    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: publicDns,
        maxBytes: 4,
        fetchOnce: async () => ({ status: 200, headers: { "content-type": "text/plain" }, body: Buffer.from("too long") }),
      }),
    ).rejects.toThrow("size limit");
  });

  test("rejects non-2xx responses and binary content types", async () => {
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: publicDns,
        fetchOnce: async () => ({ status: 404, headers: { "content-type": "text/plain" }, body: Buffer.from("nope") }),
      }),
    ).rejects.toThrow("status 404");

    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: publicDns,
        fetchOnce: async () => ({ status: 200, headers: { "content-type": "image/png" }, body: Buffer.from([0x89, 0x50]) }),
      }),
    ).rejects.toThrow("Unsupported content type");
  });

  test("fails as an ordinary Error when resolution fails", async () => {
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: async () => [],
        fetchOnce: boring().fetchOnce,
      }),
    ).rejects.toThrow("did not resolve");

    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: async () => {
          throw new Error("Unable to resolve URL host: ENOTFOUND");
        },
        fetchOnce: boring().fetchOnce,
      }),
    ).rejects.toThrow("Unable to resolve URL host");
  });

  test("bounds total time", async () => {
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: publicDns,
        timeoutMs: 25,
        fetchOnce: (req) =>
          new Promise((_, reject) => {
            req.signal.addEventListener("abort", () => reject(new Error("socket hang up")), { once: true });
          }),
      }),
    ).rejects.toThrow("timed out");
  });

  test("bounds a hanging resolver with the same timeout", async () => {
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: () => new Promise(() => {}),
        timeoutMs: 25,
      }),
    ).rejects.toThrow("timed out");
  });

  test("honours an external abort signal", async () => {
    const controller = new AbortController();
    const pending = fetchPublicBotSource("https://example.com/", controller.signal, {
      resolve: publicDns,
      fetchOnce: (req) =>
        new Promise((_, reject) => {
          req.signal.addEventListener("abort", () => reject(new Error("socket hang up")), { once: true });
        }),
    });
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toThrow("aborted");
  });

  test("rejects immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetchPublicBotSource("https://example.com/", controller.signal, { resolve: publicDns, fetchOnce: boring().fetchOnce }),
    ).rejects.toThrow("aborted");
  });

  test("tries every vetted address and fails with an ordinary Error when all are unreachable", async () => {
    const attempted: string[] = [];
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: async () => [
          { address: PUBLIC_V4, family: 4 },
          { address: PUBLIC_V6, family: 6 },
        ],
        fetchOnce: async (req) => {
          attempted.push(req.address);
          throw new Error("connect ECONNREFUSED");
        },
      }),
    ).rejects.toThrow("ECONNREFUSED");
    expect(attempted).toEqual([PUBLIC_V4, PUBLIC_V6]);
  });

  test("rejects when any resolved address is private, even mixed with public ones", async () => {
    const seam = boring();
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: async () => [
          { address: PUBLIC_V4, family: 4 },
          { address: "10.0.0.9", family: 4 },
        ],
        fetchOnce: seam.fetchOnce,
      }),
    ).rejects.toThrow("private or local");
    expect(seam.calls).toHaveLength(0);
  });

  test("bounds how many resolved addresses are attempted", async () => {
    const attempted: string[] = [];
    await expect(
      fetchPublicBotSource("https://example.com/", undefined, {
        resolve: async () =>
          Array.from({ length: 40 }, (_, index) => ({ address: `8.8.${index}.1`, family: 4 })),
        fetchOnce: async (req) => {
          attempted.push(req.address);
          throw new Error("connect ECONNREFUSED");
        },
      }),
    ).rejects.toThrow("ECONNREFUSED");
    expect(attempted.length).toBeLessThanOrEqual(8);
  });
});
