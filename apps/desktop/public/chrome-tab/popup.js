const statusEl = document.querySelector("#status");
const shareBtn = document.querySelector("#share");
const shareLabel = document.querySelector("#share-label");
const disconnectBtn = document.querySelector("#disconnect");
const platformEl = document.querySelector("#platform");
const hostEl = document.querySelector("#host");
const titleEl = document.querySelector("#page-title");
const headingEl = document.querySelector("#heading");
const statePill = document.querySelector("#state-pill");
const stateLabel = document.querySelector("#state-label");
const faviconEl = document.querySelector("#favicon");
const faviconFallback = document.querySelector("#favicon-fallback");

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

let activeTab;
let activeSite;
let activeHost = "";

function parseSupportedUrl(rawUrl) {
  try {
    const url = new URL(rawUrl || "about:blank");
    if (url.username || url.password) return undefined;
    const ok = url.protocol === "https:" || (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1"));
    if (!ok) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function detectSite(url) {
  if (!url) return undefined;
  const host = url.hostname.toLowerCase();
  for (const [key, label] of FRIENDLY_SITES) {
    if (host === key || host.endsWith(`.${key}`)) return label;
  }
  return host.replace(/^www\./, "");
}

function setFavicon(favIconUrl) {
  const parsed = (() => {
    try {
      const u = new URL(favIconUrl || "");
      return (u.protocol === "https:" || u.protocol === "http:") ? u.href : undefined;
    } catch {
      return undefined;
    }
  })();
  if (!parsed) {
    faviconEl.hidden = true;
    faviconFallback.hidden = false;
    return;
  }
  faviconEl.onload = () => {
    faviconEl.hidden = false;
    faviconFallback.hidden = true;
  };
  faviconEl.onerror = () => {
    faviconEl.hidden = true;
    faviconFallback.hidden = false;
  };
  faviconEl.src = parsed;
}

function showState(state, error, info = {}) {
  const waiting = state === "waiting";
  const paired = state === "paired";
  const imported = state === "imported";
  const siteLabel = info.site ?? activeSite;

  platformEl.textContent = siteLabel || "Unsupported tab";
  hostEl.textContent = activeHost && activeHost !== siteLabel ? activeHost : "";

  shareBtn.hidden = waiting || paired;
  shareBtn.disabled = !activeSite;
  shareLabel.textContent = imported ? "Hand off again" : "Hand off tab to Chorux";
  disconnectBtn.hidden = !(waiting || paired);

  if (error) {
    statePill.dataset.state = "error";
    stateLabel.textContent = "Error";
  } else if (imported) {
    statePill.dataset.state = "imported";
    stateLabel.textContent = "Transferred";
  } else if (paired) {
    statePill.dataset.state = "connected";
    stateLabel.textContent = "Connected";
  } else if (waiting) {
    statePill.dataset.state = "waiting";
    stateLabel.textContent = "Waiting";
  } else {
    statePill.dataset.state = "idle";
    stateLabel.textContent = activeSite ? "Ready" : "Idle";
  }

  headingEl.textContent = imported
    ? "Session transferred"
    : paired
      ? "Tab connected"
      : waiting
        ? "Confirm in Chorux"
        : "Hand off signed-in tab";

  statusEl.toggleAttribute("data-error", Boolean(error));
  if (error) {
    statusEl.textContent = error;
    return;
  }
  if (imported) {
    const countNote = typeof info.cookieCount === "number" ? ` (${info.cookieCount} cookies)` : "";
    statusEl.textContent = `Your bot's Live Browser is now signed in to ${siteLabel || "this site"}${countNote}.`;
    return;
  }
  if (paired) {
    statusEl.textContent = "Send your next message in the bot chat.";
    return;
  }
  if (waiting) {
    statusEl.textContent = "Open your bot chat in Chorux and click Connect to browser.";
    return;
  }
  statusEl.textContent = activeSite
    ? "Transfers this tab's session cookies into your bot's Live Browser."
    : "Open any signed-in https:// website in Chrome to get started.";
}

async function start() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab?.id;
  const parsed = parseSupportedUrl(tab?.url);
  activeSite = detectSite(parsed);
  activeHost = parsed ? parsed.hostname.replace(/^www\./, "") : "";
  titleEl.textContent = tab?.title?.trim() || (activeSite ? activeHost : "Open any signed-in website");
  setFavicon(tab?.favIconUrl);
  const state = await chrome.runtime.sendMessage({ type: "status" });
  showState(state?.state, undefined, { site: state?.site, cookieCount: state?.cookieCount });
}

shareBtn.addEventListener("click", async () => {
  shareBtn.disabled = true;
  shareLabel.textContent = "Connecting…";
  try {
    const result = await chrome.runtime.sendMessage({ type: "connect", tabId: activeTab });
    showState(result?.state, result?.error, { site: result?.site, cookieCount: result?.cookieCount });
  } catch {
    showState(undefined, "Could not connect. Open Chorux and try again.");
  }
});

disconnectBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "disconnect" });
  showState();
  statusEl.textContent = "Handoff cancelled.";
});

void start().catch(() => showState(undefined, "Could not open this tab."));
