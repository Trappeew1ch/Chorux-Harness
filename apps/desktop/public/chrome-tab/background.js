let shared;
let lastImported;

const FRIENDLY_SITES = new Map([
  ["instagram.com", "Instagram"],
  ["threads.com", "Threads"],
  ["threads.net", "Threads"],
  ["x.com", "X"],
  ["twitter.com", "X"],
  ["reddit.com", "Reddit"],
  ["linkedin.com", "LinkedIn"],
  ["github.com", "GitHub"],
  ["web.telegram.org", "Telegram"],
]);

const DOMAIN_ALIASES = new Map([
  ["threads.com", ["threads.com", "threads.net"]],
  ["threads.net", ["threads.net", "threads.com"]],
  ["x.com", ["x.com", "twitter.com"]],
  ["twitter.com", ["twitter.com", "x.com"]],
]);

const TWO_PART_TLDS = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk",
  "com.au", "net.au", "org.au",
  "com.br", "com.ua", "co.jp", "ne.jp", "or.jp",
  "com.tr", "com.mx", "com.ar", "co.nz", "co.za", "co.in", "co.kr",
]);

function isSupportedTabUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.username || url.password) return undefined;
    if (url.protocol === "https:") return url;
    if (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1")) return url;
    return undefined;
  } catch {
    return undefined;
  }
}

function registrableDomain(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (TWO_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

function friendlySite(hostname) {
  const host = hostname.toLowerCase();
  if (FRIENDLY_SITES.has(host)) return FRIENDLY_SITES.get(host);
  const root = registrableDomain(host);
  if (FRIENDLY_SITES.has(root)) return FRIENDLY_SITES.get(root);
  return host.replace(/^www\./, "");
}

function cookieDomainsFor(hostname) {
  const host = hostname.toLowerCase();
  const root = registrableDomain(host);
  const domains = new Set([host, root]);
  for (const key of [host, root]) {
    const aliases = DOMAIN_ALIASES.get(key);
    if (aliases) {
      for (const alias of aliases) domains.add(alias);
    }
  }
  return [...domains];
}

async function collectCookies(tabUrl) {
  const url = new URL(tabUrl);
  const byKey = new Map();
  const addAll = (items) => {
    for (const c of items || []) {
      const key = `${c.domain}|${c.path}|${c.name}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          secure: Boolean(c.secure),
          httpOnly: Boolean(c.httpOnly),
          sameSite: c.sameSite,
          ...(typeof c.expirationDate === "number" ? { expirationDate: c.expirationDate } : {}),
          session: Boolean(c.session),
          hostOnly: Boolean(c.hostOnly),
        });
      }
    }
  };

  const urlCookies = await chrome.cookies.getAll({ url: url.href }).catch(() => []);
  addAll(urlCookies);
  for (const domain of cookieDomainsFor(url.hostname)) {
    const domainCookies = await chrome.cookies.getAll({ domain }).catch(() => []);
    addAll(domainCookies);
  }
  return [...byKey.values()];
}

function readLocalStorageScript(expectedOrigin) {
  if (location.origin !== expectedOrigin) return {};
  const entries = {};
  let totalBytes = 0;
  const maxBytes = 128 * 1024;
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key) continue;
      const value = window.localStorage.getItem(key);
      if (typeof value !== "string" || value.length > 16_384) continue;
      const size = key.length + value.length + 8;
      if (totalBytes + size > maxBytes) break;
      entries[key] = value;
      totalBytes += size;
    }
  } catch {
    return {};
  }
  return entries;
}

async function collectLocalStorage(tabId, expectedOrigin) {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      func: readLocalStorageScript,
      args: [expectedOrigin],
    });
    return result?.result && typeof result.result === "object" ? result.result : {};
  } catch {
    return {};
  }
}

function readPage(expectedOrigin) {
  if (location.origin !== expectedOrigin) return "";
  const main = document.querySelector('main, [role="main"]') ?? document.body;
  if (!main) return "";
  const blocked = 'form, input, textarea, select, [contenteditable], [role="textbox"], [aria-hidden="true"], [hidden], script, style, noscript';
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  const fragments = [];
  let length = 0;
  let visited = 0;
  while (walker.nextNode() && visited++ < 10_000 && length < 12_000) {
    const parent = walker.currentNode.parentElement;
    if (!parent || parent.closest(blocked) || !parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const value = walker.currentNode.textContent.replace(/\s+/g, " ").trim();
    if (!value) continue;
    fragments.push(value.slice(0, 12_000 - length));
    length += value.length + 1;
  }
  return fragments.join("\n").slice(0, 12_000);
}

function disconnect() {
  const previous = shared;
  shared = undefined;
  try { previous?.socket.close(); } catch { /* noop */ }
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (shared?.tabId === tabId) disconnect();
});

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (shared?.tabId !== tabId || !change.url) return;
  const next = isSupportedTabUrl(change.url);
  if (!next || next.origin !== shared.origin) disconnect();
  else {
    shared.url = next.href;
    shared.site = friendlySite(next.hostname);
  }
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.url !== chrome.runtime.getURL("popup.html")) return;
  if (message.type === "status") {
    const recentImport = lastImported && Date.now() - lastImported.at < 30_000 ? lastImported : undefined;
    respond({
      state: shared?.paired ? "paired" : shared?.waiting ? "waiting" : recentImport ? "imported" : undefined,
      site: shared?.site ?? recentImport?.site,
      cookieCount: shared?.cookieCount ?? recentImport?.cookieCount,
      imported: recentImport,
    });
    return;
  }
  if (message.type === "disconnect") {
    lastImported = undefined;
    disconnect();
    respond({ ok: true });
    return;
  }
  if (message.type !== "connect") return;

  void (async () => {
    if (!Number.isInteger(message.tabId)) return respond({ error: "Open a signed-in website tab in Chrome first." });
    const tab = await chrome.tabs.get(message.tabId);
    const target = isSupportedTabUrl(tab?.url ?? "");
    if (tab?.id === undefined || !target) {
      respond({ error: "Open an https:// tab in Chrome to hand it off." });
      return;
    }

    const site = friendlySite(target.hostname);
    const title = (tab.title || site).slice(0, 140);
    const cookies = await collectCookies(target.href);

    disconnect();
    lastImported = undefined;
    const socket = new WebSocket("ws://127.0.0.1:4317/api/browser/social-tab");
    const state = {
      tabId: tab.id,
      origin: target.origin,
      url: target.href,
      title,
      site,
      cookieCount: cookies.length,
      socket,
      paired: false,
      waiting: false,
    };
    shared = state;
    const connectTimeout = setTimeout(() => socket.close(), 5_000);
    let ping;
    socket.onopen = () => socket.send(JSON.stringify({
      type: "offer",
      site,
      url: target.href,
      title,
      cookieCount: cookies.length,
    }));
    socket.onclose = () => {
      clearTimeout(connectTimeout);
      clearInterval(ping);
      if (shared === state) shared = undefined;
      if (!state.waiting) {
        respond({ error: "Could not connect. Make sure Chorux is running and try again." });
      }
    };
    socket.onmessage = async ({ data }) => {
      const request = JSON.parse(data);
      if (request.type === "waiting" && !state.waiting) {
        state.waiting = true;
        clearTimeout(connectTimeout);
        ping = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) socket.send('{"type":"ping"}');
        }, 15_000);
        respond({ state: "waiting", site, cookieCount: cookies.length });
        return;
      }
      if (request.type === "handoff" && typeof request.id === "string") {
        const freshCookies = await collectCookies(state.url);
        const localStorage = await collectLocalStorage(state.tabId, state.origin);
        if (shared === state && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            type: "session",
            id: request.id,
            site: state.site,
            url: state.url,
            title: state.title,
            cookies: freshCookies,
            localStorage,
          }));
        }
        return;
      }
      if (request.type === "imported") {
        lastImported = {
          site: request.site || state.site,
          cookieCount: typeof request.cookieCount === "number" ? request.cookieCount : state.cookieCount,
          at: Date.now(),
        };
        if (shared === state) shared = undefined;
        clearInterval(ping);
        try { socket.close(1000, "Session imported"); } catch { /* noop */ }
        return;
      }
      if (request.type === "paired") {
        state.paired = true;
        return;
      }
      if (request.type !== "snapshot" || typeof request.id !== "string" || !state.paired) return;
      let page;
      try {
        const [result] = await chrome.scripting.executeScript({
          target: { tabId: state.tabId },
          func: readPage,
          args: [state.origin],
        });
        if (result?.result) page = { site: state.site, text: result.result };
      } catch { /* Tab or temporary Chrome permission is gone. */ }
      if (shared === state && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "snapshot", id: request.id, page }));
      }
    };
  })().catch(() => respond({ error: "Chrome could not hand off this tab." }));
  return true;
});
