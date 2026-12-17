import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ArrowUpRight, CheckCircle2, Chrome, Globe2, Link2 } from "lucide-react";
import { zipSync } from "fflate";
import { api } from "./api";

export interface ImportedTabInfo {
  site: string;
  url: string;
  title?: string;
  cookieCount: number;
}

async function downloadExtension() {
  const sources = await Promise.all(["manifest.json", "background.js", "popup.html", "popup.css", "popup.js", "icon-16.png", "icon-32.png", "icon-48.png", "icon-128.png"].map(async (name) => {
    const response = await fetch(`/chrome-tab/${name}`);
    if (!response.ok) throw new Error("Chrome extension files are unavailable.");
    return [name, new Uint8Array(await response.arrayBuffer())] as const;
  }));
  const zip = zipSync(Object.fromEntries(sources));
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([new Uint8Array(zip)], { type: "application/zip" }));
  link.download = "chorux-social-tab.zip";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
}

function hostFromUrl(rawUrl?: string): string {
  if (!rawUrl) return "";
  try { return new URL(rawUrl).hostname.replace(/^www\./, ""); }
  catch { return ""; }
}

export function SocialTabOffer({ site, onSetup, onShare }: { site: string; onSetup: () => void; onShare: () => void }) {
  return (
    <aside className="social-tab-offer" aria-label={`Connect ${site} in Chrome`}>
      <img src="/chrome-tab/icon-128.png" width={34} height={34} alt="" />
      <div>
        <strong>Connect your signed-in {site} tab</strong>
        <p>Hand off {site} from Chrome into this bot&apos;s Live Browser so it can read, post, and work autonomously.</p>
        <div className="social-tab-offer-actions">
          <button type="button" className="primary-mini" onClick={onShare}>Connect tab <ArrowUpRight size={13} /></button>
          <button type="button" className="ghost-mini" onClick={onSetup}>Install / Update extension</button>
        </div>
      </div>
    </aside>
  );
}

export function SocialTabShare({ isolated, botId, botName = "Bot", installOnOpen, onClose, onReady, onImported }: {
  isolated?: boolean;
  botId: string;
  botName?: string;
  installOnOpen?: boolean;
  onClose: () => void;
  onReady: () => void;
  onImported?: (info: ImportedTabInfo) => void;
}) {
  const [scope, setScope] = useState<"" | "read" | "act">("");
  const dialog = useRef<HTMLDialogElement>(null);
  const startedInstall = useRef(false);
  const macDesktop = isTauri() && /Mac/.test(navigator.platform);
  const [offers, setOffers] = useState<Awaited<ReturnType<typeof api.socialTabStatus>>["offers"]>([]);
  const [imported, setImported] = useState<NonNullable<Awaited<ReturnType<typeof api.socialTabStatus>>["imported"]>>([]);
  const [connected, setConnected] = useState(false);
  const [busyOfferId, setBusyOfferId] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [folder, setFolder] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  useEffect(() => {
    if (!installOnOpen || !macDesktop || startedInstall.current) return;
    startedInstall.current = true;
    void install();
  }, [installOnOpen, macDesktop]);

  useEffect(() => {
    let active = true;
    const check = () => void api.socialTabStatus(botId)
      .then((res) => {
        if (!active) return;
        setConnected(res.connected);
        setOffers(res.offers);
        setImported(res.imported ?? []);
      })
      .catch(() => undefined);
    check();
    const timer = window.setInterval(check, 1_200);
    return () => { active = false; window.clearInterval(timer); };
  }, [botId]);

  async function install() {
    setInstalling(true);
    setError("");
    try {
      if (macDesktop) setFolder(await invoke<string>("install_chrome_social_tab"));
      else await downloadExtension();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setInstalling(false); }
  }

  async function accept(offerId: string, shareUrl?: string) {
    setBusyOfferId(offerId);
    setError("");
    try {
      const res = await api.acceptSocialTab(botId, offerId, scope || undefined, shareUrl);
      if (res.mode === "browser_import" && res.imported) {
        onImported?.(res.imported);
        return;
      }
      onReady();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect this tab.");
    } finally { setBusyOfferId(null); }
  }

  const busy = busyOfferId !== null;
  const hasOffers = offers.length > 0;

  const setupSection = (
    <section className="social-tab-install">
      <button type="button" className="ghost-mini" onClick={() => void install()} disabled={installing}>
        <Chrome size={14} /> {installing ? "Opening Chrome…" : macDesktop ? "Install / Update in Chrome" : "Download Chrome extension"}
      </button>
      {macDesktop && <p>In Chrome Extensions, turn on Developer mode and click Load unpacked. Press <kbd>⌘⇧G</kbd>, paste the folder path, then confirm.</p>}
      {!macDesktop && <p>Unzip the extension. In <code>chrome://extensions</code>, turn on Developer mode, click Load unpacked and select that folder.</p>}
      {folder && <p className="social-tab-install-status" role="status">Folder path copied. <code>{folder}</code></p>}
      <p>Already installed? Click <strong>Reload</strong> on the Chorux Social Tab extension card in <code>chrome://extensions</code>.</p>
    </section>
  );

  return (
    <dialog
      ref={dialog}
      className="social-tab-dialog"
      aria-labelledby="social-tab-heading"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
    >
      <header className="social-tab-dialog-head">
        <img src="/chrome-tab/icon-128.png" width={40} height={40} alt="" />
        <div>
          <h2 id="social-tab-heading">Connect a signed-in Chrome tab</h2>
          <p>Hand off any logged-in tab into {botName}&apos;s Live Browser.</p>
        </div>
      </header>

      {!isolated && (offers.some(o => o.mode !== "snapshot") || imported.some(i => i.canShare)) && (
            <label className="bot-conn-enable">Account access
              <select disabled={busy} value={scope} onChange={e => setScope(e.target.value as typeof scope)}>
                <option value="">Only {botName}</option>
                <option value="read">All current and future team bots · Read</option>
                <option value="act">All current and future team bots · Read &amp; Act</option>
              </select>
            </label>
          )}
      {hasOffers && (
        <section className="social-tab-offers" aria-label="Chrome tabs ready to connect">
          {offers.map((offer) => {
            const host = hostFromUrl(offer.url);
            const isLegacy = offer.mode === "snapshot";
            const isLoading = busyOfferId === offer.id;
            return (
              <div key={offer.id} className="social-tab-offer-card">
                <div className="social-tab-offer-meta">
                  <div className="social-tab-offer-badges">
                    <span className="social-tab-site-pill">
                      <Globe2 size={11} /> {offer.site}
                    </span>
                    {typeof offer.cookieCount === "number" && (
                      <span className="social-tab-cookie-pill">
                        {offer.cookieCount} {offer.cookieCount === 1 ? "cookie" : "cookies"}
                      </span>
                    )}
                    {isLegacy && (
                      <span className="social-tab-cookie-pill">Legacy read-only · Reload extension to upgrade</span>
                    )}
                  </div>
                  {offer.title && <strong className="social-tab-offer-title">{offer.title}</strong>}
                  {host && <span className="social-tab-offer-host">{host}</span>}
                </div>
                <button
                  type="button"
                  className="primary-mini"
                  onClick={() => void accept(offer.id)}
                  disabled={busy}
                >
                  {isLoading ? "Importing session…" : isLegacy ? `Use ${offer.site} tab` : scope ? "Connect to team" : `Connect to ${botName}'s Browser`}
                </button>
              </div>
            );
          })}
        </section>
      )}

      {imported.length > 0 && (
        <section className="social-tab-connected-list" aria-label="Connected in Live Browser">
          <span className="social-tab-connected-label">Connected in Live Browser</span>
          <div className="social-tab-connected-pills">
            {imported.map((item) => (
              <span key={item.host} className="social-tab-connected-pill" title={item.url}>
                <CheckCircle2 size={11} /> {item.site} · {item.cookieCount}
                {scope && item.canShare && <button type="button" className="ghost-mini" disabled={busy}
                  onClick={() => void accept("", item.url)}>Share with team</button>}
              </span>
            ))}
          </div>
        </section>
      )}

      {hasOffers && !installOnOpen ? (
        <details className="social-tab-setup-details">
          <summary>Extension setup &amp; update</summary>
          {setupSection}
        </details>
      ) : (
        <>
          {setupSection}
          <p className="social-tab-next">
            <Link2 size={14} /> Open any signed-in site in Chrome, click <strong>Hand off tab to Chorux</strong> in the extension, then connect it here.
          </p>
        </>
      )}

      <p className="social-tab-privacy">Session cookies transfer locally on 127.0.0.1 into the selected Live Browser profile. Manage team access in Accounts. Isolated bots are excluded.</p>
      {error && <p className="social-tab-error" role="alert">{error}</p>}

      <div className="social-tab-actions">
        <button type="button" className="ghost-mini" onClick={onClose} disabled={busy}>
          {hasOffers ? "Close" : "Cancel"}
        </button>
        {connected && !hasOffers && (
          <button type="button" className="primary-mini" onClick={onReady}>Use connected tab</button>
        )}
      </div>

      {!connected && !hasOffers && (
        <p className="social-tab-waiting" role="status">Waiting for Chrome extension…</p>
      )}
    </dialog>
  );
}
