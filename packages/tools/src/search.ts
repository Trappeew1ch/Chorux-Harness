import { spawn } from "node:child_process";
import { z } from "zod";
import { killProcessGroup, registerProcessGroupCleanup } from "@chorux/core";
import type { ToolDefinition } from "./index";

/* ------------------------------------------------------------------ */
/* WebSearch — ultra-fast parallel multi-engine HTTP search (<1.8s)    */
/* ------------------------------------------------------------------ */

const SearchInput = z.object({
  query: z.string(),
  max_results: z.number().int().min(1).max(15).optional().default(8),
});

interface SearchHit { title: string; url: string; snippet: string; source?: string }

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
}

function decodeDdg(href: string): string {
  const m = href.match(/[?&]uddg=([^&]+)/);
  if (m) { try { return decodeURIComponent(m[1]); } catch { return href; } }
  if (href.startsWith("//")) return "https:" + href;
  return href;
}

function decodeBing(href: string): string {
  const clean = href.replace(/&amp;/g, "&");
  const m = clean.match(/[?&]u=([^&]+)/);
  if (m) {
    let raw = m[1];
    if (raw.startsWith("a1")) raw = raw.slice(2);
    try {
      const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch { /* fall back to original href */ }
  }
  return clean;
}

async function searchBing(query: string, limit: number): Promise<SearchHit[]> {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&ensearch=1&count=${Math.min(15, limit + 4)}`;
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml", "accept-language": "en-US,en;q=0.9,ru;q=0.8" },
    signal: AbortSignal.timeout(4_500),
  });
  if (!res.ok) return [];
  const html = await res.text();
  const blocks = html.split(/<li[^>]+class="[^"]*\bb_algo\b[^"]*"/).slice(1);
  const hits: SearchHit[] = [];
  for (const block of blocks) {
    const link = block.match(/<h2[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!link) continue;
    const resolved = decodeBing(link[1]);
    if (!/^https?:\/\//i.test(resolved)) continue;
    const cap = block.match(/<div[^>]+class="[^"]*b_caption[^"]*"[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i)
      ?? block.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
    hits.push({
      title: stripTags(link[2]).trim(),
      url: resolved,
      snippet: stripTags(cap?.[1] ?? "").trim().slice(0, 420),
      source: "web",
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

async function searchDdg(query: string, limit: number): Promise<SearchHit[]> {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "text/html" },
    signal: AbortSignal.timeout(3_500),
  });
  if (!res.ok || res.status === 202) return [];
  const html = await res.text();
  const hits: SearchHit[] = [];
  const blocks = html.split(/class="[^"]*result__body[^"]*"/).slice(1);
  for (const block of blocks) {
    const title = block.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!title) continue;
    const snippet = block.match(/<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/);
    hits.push({
      url: decodeDdg(title[1]),
      title: stripTags(title[2]).trim(),
      snippet: stripTags(snippet?.[1] ?? "").trim().slice(0, 400),
      source: "web",
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

async function searchGithubRepos(query: string, limit: number): Promise<SearchHit[]> {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&per_page=${Math.min(6, limit)}`;
  const res = await fetch(url, {
    headers: { "user-agent": "Chorux-Agent", accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(3_500),
  });
  if (!res.ok) return [];
  const data = await res.json() as { items?: Array<{ full_name: string; html_url: string; description?: string; stargazers_count?: number }> };
  return (data.items ?? []).map((repo) => ({
    title: `${repo.full_name} (★${(repo.stargazers_count ?? 0).toLocaleString()})`,
    url: repo.html_url,
    snippet: (repo.description ?? "").slice(0, 300),
    source: "github",
  }));
}

async function searchNpm(query: string, limit: number): Promise<SearchHit[]> {
  const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=${Math.min(4, limit)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(3_000) });
  if (!res.ok) return [];
  const data = await res.json() as { objects?: Array<{ package: { name: string; description?: string; links?: { npm?: string; repository?: string } } }> };
  return (data.objects ?? []).map((obj) => ({
    title: `${obj.package.name} (npm)`,
    url: obj.package.links?.repository || obj.package.links?.npm || `https://www.npmjs.com/package/${obj.package.name}`,
    snippet: (obj.package.description ?? "").slice(0, 260),
    source: "npm",
  }));
}

async function searchHackerNews(query: string, limit: number): Promise<SearchHit[]> {
  const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&hitsPerPage=${Math.min(4, limit)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(2_500) });
  if (!res.ok) return [];
  const data = await res.json() as { hits?: Array<{ title?: string; url?: string; objectID: string; points?: number }> };
  return (data.hits ?? []).filter((h) => h.title).map((h) => ({
    title: `${h.title} (${h.points ?? 0} pts on HN)`,
    url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`,
    snippet: "Hacker News discussion",
    source: "hn",
  }));
}

async function searchWikipedia(query: string, limit: number): Promise<SearchHit[]> {
  const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${Math.min(3, limit)}&format=json`;
  const res = await fetch(url, { headers: { "user-agent": "Chorux-Agent/1.0" }, signal: AbortSignal.timeout(2_500) });
  if (!res.ok) return [];
  const data = await res.json() as { query?: { search?: Array<{ title: string; snippet: string }> } };
  return (data.query?.search ?? []).map((item) => ({
    title: `${item.title} — Wikipedia`,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, "_"))}`,
    snippet: stripTags(item.snippet).slice(0, 320),
    source: "wikipedia",
  }));
}

function mergeInterleaved(groups: SearchHit[][], limit: number): SearchHit[] {
  const seen = new Set<string>();
  const out: SearchHit[] = [];
  const maxLen = Math.max(0, ...groups.map((g) => g.length));
  // Interleave top hits across engines (first 2 per group each round) so GitHub/HN aren't buried under generic hits.
  for (let idx = 0; idx < maxLen; idx++) {
    for (const group of groups) {
      const hit = group[idx];
      if (!hit) continue;
      const normalized = hit.url.replace(/\/+$/, "").toLowerCase();
      if (!normalized || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(hit);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

async function gatherFast(tasks: Array<Promise<SearchHit[]>>, softWaitMs = 1_600): Promise<SearchHit[][]> {
  const results: SearchHit[][] = tasks.map(() => []);
  let remaining = tasks.length;
  let anyHits = false;
  return new Promise((resolve) => {
    let softTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (softTimer) clearTimeout(softTimer);
      clearTimeout(hardTimer);
      resolve(results);
    };
    const hardTimer = setTimeout(finish, 4_500);
    tasks.forEach((p, index) => {
      p.then((hits) => {
        results[index] = hits;
        if (hits.length > 0 && !anyHits) {
          anyHits = true;
          softTimer = setTimeout(finish, softWaitMs);
        }
      }).catch(() => undefined).finally(() => {
        remaining--;
        if (remaining === 0) finish();
      });
    });
  });
}

export const WebSearchTool: ToolDefinition<typeof SearchInput> = {
  name: "WebSearch",
  description: "Fast parallel web search across multiple live engines (web, GitHub, npm, Hacker News, docs). Returns titles, canonical URLs, and snippets with zero browser overhead.",
  schema: SearchInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input) {
    const limit = input.max_results ?? 8;
    const groups = await gatherFast([
      searchBing(input.query, limit),
      searchGithubRepos(input.query, Math.min(4, limit)),
      searchDdg(input.query, limit),
      searchNpm(input.query, 3),
      searchHackerNews(input.query, 3),
      searchWikipedia(input.query, 2),
    ]);
    const hits = mergeInterleaved(groups, limit);
    if (!hits.length) {
      return { content: `No web search hits matched "${input.query}". Try broadening keywords or use WebFetch directly on a known URL.` };
    }
    return {
      content: hits.map((h, i) => `${i + 1}. ${h.title}\n   ${h.url}${h.snippet ? `\n   ${h.snippet}` : ""}`).join("\n\n"),
      metadata: { results: hits },
    };
  },
};

/* ------------------------------------------------------------------ */
/* WebFetch — fast direct HTTP + GitHub/curl fallbacks                 */
/* ------------------------------------------------------------------ */

const FETCH_TTL = 15 * 60_000;
const fetchCache = new Map<string, { at: number; text: string }>();

const FetchInput = z.object({
  url: z.string(),
  format: z.enum(["markdown", "text", "html"]).optional().default("markdown"),
});

function resolveHref(href: string, baseUrl: string): string {
  try { return new URL(href, baseUrl).toString(); } catch { return href; }
}

function htmlToMarkdown(html: string, baseUrl: string): string {
  let s = html;
  s = s.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n, t) => `\n${"#".repeat(Number(n))} ${stripTags(t).trim()}\n`);
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, t) => `\n- ${stripTags(t).trim()}`);
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|section|article|tr|table|ul|ol)>/gi, "\n");
  s = s.replace(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, t) => {
    const label = stripTags(t).trim();
    const resolved = resolveHref(href, baseUrl);
    return label ? `[${label}](${resolved})` : resolved;
  });
  s = s.replace(/<img[^>]+alt="([^"]*)"[^>]*>/gi, "![$1]");
  s = stripTags(s);
  return s.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

async function fetchGithubFallback(url: string): Promise<string | null> {
  const m = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)\/?$/i);
  if (!m) return null;
  const [, owner, repo] = m;
  const [infoRes, readmeRes] = await Promise.allSettled([
    fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: { "user-agent": "Chorux-Agent", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(8_000) }),
    fetch(`https://api.github.com/repos/${owner}/${repo}/readme`, { headers: { "user-agent": "Chorux-Agent", accept: "application/vnd.github.raw+json" }, signal: AbortSignal.timeout(8_000) }),
  ]);
  const info = infoRes.status === "fulfilled" && infoRes.value.ok
    ? await infoRes.value.json() as { full_name?: string; description?: string; stargazers_count?: number; topics?: string[] }
    : null;
  const readme = readmeRes.status === "fulfilled" && readmeRes.value.ok ? await readmeRes.value.text() : "";
  if (!info && !readme) return null;
  return [
    info ? `# ${info.full_name ?? `${owner}/${repo}`} (★${info.stargazers_count ?? 0})\n${info.description ?? ""}${info.topics?.length ? `\nTopics: ${info.topics.join(", ")}` : ""}` : "",
    readme ? `\n## README\n${readme}` : "",
  ].filter(Boolean).join("\n");
}

async function curlFallback(url: string, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  return await new Promise((resolve) => {
    const child = spawn("curl", ["-sL", "--max-time", "10", "-A", UA, url], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const unregisterCleanup = registerProcessGroupCleanup(child.pid);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      unregisterCleanup();
      resolve(value);
    };
    const killTree = (sig: NodeJS.Signals) => {
      killProcessGroup(child.pid, sig, 400);
      try { child.kill(sig); } catch { /* ignore */ }
    };
    const onAbort = () => {
      killTree("SIGTERM");
      finish(null);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      if (totalBytes >= 2 * 1024 * 1024) return;
      const room = 2 * 1024 * 1024 - totalBytes;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      totalBytes += slice.length;
      chunks.push(slice);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => killTree("SIGKILL"), 15_000);
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 ? Buffer.concat(chunks).toString("utf8") || null : null));
  });
}

export const WebFetchTool: ToolDefinition<typeof FetchInput> = {
  name: "WebFetch",
  description: "Fetch any web page, JSON API, docs, or GitHub repo directly over HTTP and convert to clean Markdown (15-minute cache). Zero browser required.",
  schema: FetchInput,
  risk: "read-only",
  concurrency: "parallel",
  async execute(input, ctx) {
    let url = input.url.trim();
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    const cached = fetchCache.get(url);
    if (cached && Date.now() - cached.at < FETCH_TTL) {
      return { content: `[cached] ${url}\n\n${cached.text}`, metadata: { cached: true, url } };
    }
    try {
      const gh = input.format === "markdown" ? await fetchGithubFallback(url) : null;
      if (gh) {
        const text = gh.slice(0, 100_000);
        fetchCache.set(url, { at: Date.now(), text });
        return { content: `Fetched ${url} (GitHub API/README, ${text.length} chars)\n\n${text}`, metadata: { url, contentType: "text/markdown" } };
      }

      const res = await fetch(url, {
        headers: {
          "user-agent": UA,
          accept: "text/markdown,text/html,application/json,text/plain,*/*",
          "accept-language": "en-US,en;q=0.9,ru;q=0.8",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(15_000),
      });
      let type = res.headers.get("content-type") ?? "";
      let body = res.ok ? await res.text() : "";
      if (!res.ok) {
        const curld = await curlFallback(url, ctx.signal);
        if (!curld) return { content: `Fetch failed: HTTP ${res.status} ${res.statusText} for ${url}`, isError: true };
        body = curld;
        type = body.trimStart().startsWith("<") ? "text/html" : "text/plain";
      }
      if (body.length > 1_000_000) body = body.slice(0, 1_000_000) + "\n\n[truncated at 1MB]";
      let text: string;
      if (input.format === "html") text = body;
      else if (type.includes("json")) text = body;
      else if (type.includes("html") || body.trimStart().startsWith("<")) {
        text = input.format === "text" ? stripTags(body.replace(/<script[\s\S]*?<\/script>/gi, "")) : htmlToMarkdown(body, url);
      } else text = body;
      text = text.slice(0, 100_000);
      fetchCache.set(url, { at: Date.now(), text });
      return { content: `Fetched ${url} (${type || "unknown"}, ${text.length} chars)\n\n${text}`, metadata: { url, contentType: type } };
    } catch (err) {
      return { content: `Fetch failed for ${url}: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  },
};
