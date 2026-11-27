import { Link } from "react-router-dom";
import { Github } from "lucide-react";
import { Mark } from "./Mark";
import { SITE } from "../data/site";
import { useI18n } from "../i18n/I18n";

export function Footer() {
  const { t, href } = useI18n();

  return (
    <footer className="footer">
      <div className="wrap">
        <div className="footer-grid">
          <div className="footer-brand">
            <Link to={href("/")} className="brand" style={{ marginRight: 0 }}>
              <Mark size={19} />
              <span className="brand-name">{SITE.name}</span>
            </Link>
            <p>{t.footer.blurb}</p>
            <p style={{ fontFamily: "var(--mono)", fontSize: 10, letterSpacing: "0.06em", color: "var(--dim)" }}>
              v{SITE.version} · {t.common.beta}
            </p>
          </div>

          <div className="footer-col">
            <h4>{t.footer.product}</h4>
            <Link to={href("/docs")}>{t.footer.docs}</Link>
            <Link to={href("/providers")}>{t.footer.providers}</Link>
            <Link to={href("/ultracode")}>{t.footer.ultracode}</Link>
            <Link to={href("/changelog")}>{t.footer.changelog}</Link>
            <Link to={href("/docs/install")}>{t.footer.download}</Link>
          </div>

          <div className="footer-col">
            <h4>{t.footer.project}</h4>
            <Link to={href("/roadmap")}>{t.footer.roadmap}</Link>
            <Link to={href("/about")}>{t.footer.lineage}</Link>
            <Link to={href("/docs/security")}>{t.footer.security}</Link>
            <Link to={href("/docs/gaps")}>{t.footer.gaps}</Link>
          </div>

          <div className="footer-col">
            <h4>{t.footer.elsewhere}</h4>
            <a href={SITE.repoUrl} target="_blank" rel="noreferrer noopener">
              <Github size={12} strokeWidth={1.7} style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }} />
              {t.footer.github}
            </a>
            <a href={SITE.issuesUrl}>GitHub Issues</a>
            <Link to={href("/docs/faq")}>{t.footer.faq}</Link>
          </div>
        </div>

        <div className="footer-bot">
          <span>{t.footer.copyright}</span>
          <span className="right">
            <span style={{ fontFamily: "var(--mono)", fontSize: 10 }}>{t.footer.loopback}</span>
            <Link to={href("/docs/privacy")} style={{ color: "var(--dim)" }}>
              {t.footer.privacy}
            </Link>
          </span>
        </div>
      </div>
    </footer>
  );
}
