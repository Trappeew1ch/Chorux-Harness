import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Sparkles, X } from "lucide-react";
import { useI18n } from "../i18n/I18n";

const DISMISS_KEY = "chorux:release-banner-dismissed:0.6.1";

const COPY = {
  en: {
    badge: "v0.6.1",
    text: "Patch update — visible reports fix in Summary/Dot, plus Dot orchestrator, Live Voice, Notch Island & Glide v5.",
    cta: "What’s new",
    dismiss: "Dismiss release announcement",
    to: "/changelog#v0.6.1",
  },
  ru: {
    badge: "v0.6.1",
    text: "Обновление — фикс отображения отчётов в Summary и Dot, плюс Live-голос, Dynamic Island и Glide v5.",
    cta: "Что нового",
    dismiss: "Скрыть уведомление о релизе",
    to: "/changelog#v0.6.1",
  },
  zh: {
    badge: "v0.6.1",
    text: "更新 — 修复 Summary 与 Dot 报告显示问题，包含统一实时语音、灵动岛与 Glide v5。",
    cta: "查看更新",
    dismiss: "关闭版本公告",
    to: "/changelog",
  },
} as const;

export function ReleaseBanner() {
  const { lang, href } = useI18n();
  const [visible, setVisible] = useState(true);
  const c = COPY[lang];

  useEffect(() => {
    try {
      if (localStorage.getItem(DISMISS_KEY) === "1") setVisible(false);
    } catch {
      // Storage is optional in private browsing.
    }
  }, []);

  if (!visible) return null;

  function dismiss() {
    setVisible(false);
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      // Ignore storage errors.
    }
  }

  return (
    <div className="release-banner" role="region" aria-label={c.badge}>
      <div className="wrap release-banner-inner">
        <Link className="release-banner-link" to={href(c.to)}>
          <span className="release-banner-badge">
            <Sparkles size={11} aria-hidden="true" />
            {c.badge}
          </span>
          <span className="release-banner-text">{c.text}</span>
          <span className="release-banner-cta">
            {c.cta} <ArrowRight size={13} aria-hidden="true" />
          </span>
        </Link>
        <button type="button" className="release-banner-close" onClick={dismiss} aria-label={c.dismiss}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
