import type { ReactNode } from "react";
import { useMemo } from "react";
import { Link, Navigate, useParams } from "react-router-dom";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { DOCS, DOC_GROUPS, type DocBlock } from "../data/docs";
import { DOCS_RU } from "../data/docs.ru";
import { DOCS_ZH } from "../data/docs.zh";
import { useI18n } from "../i18n/I18n";
import { ReleaseDownloads } from "../components/ReleaseDownloads";

const GROUP_TITLES = {
  en: { Start: "Start", Engine: "Engine", Workflows: "Workflows", Reference: "Reference" },
  ru: { Start: "Начало", Engine: "Движок", Workflows: "Сценарии", Reference: "Справочник" },
  zh: { Start: "入门", Engine: "运行框架", Workflows: "工作流程", Reference: "参考" },
};

export const DOCS_BY_LANGUAGE = { en: DOCS, ru: DOCS_RU, zh: DOCS_ZH };

/** Renders **bold**, `code` and [text](url) inside a plain string. */
function Rich({ text }: { text: string }) {
  const { href: localHref } = useI18n();
  const parts = useMemo(() => {
    const out: ReactNode[] = [];
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      if (m.index > last) out.push(text.slice(last, m.index));
      const token = m[0];
      if (token.startsWith("**")) {
        out.push(<b key={m.index}>{token.slice(2, -2)}</b>);
      } else if (token.startsWith("`")) {
        out.push(<code key={m.index}>{token.slice(1, -1)}</code>);
      } else {
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
        if (link) {
          const href = link[2];
          out.push(
            href.startsWith("/") ? (
              <Link key={m.index} to={localHref(href)} className="doc-link">
                {link[1]}
              </Link>
            ) : (
              <a key={m.index} href={href} target="_blank" rel="noreferrer noopener" className="doc-link">
                {link[1]}
              </a>
            ),
          );
        }
      }
      last = m.index + token.length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }, [text, localHref]);

  return <>{parts}</>;
}

function Block({ block }: { block: DocBlock }) {
  switch (block.t) {
    case "h2":
      return (
        <h2 id={block.id}>
          {block.text}
        </h2>
      );
    case "h3":
      return <h3>{block.text}</h3>;
    case "p":
      return (
        <p>
          <Rich text={block.text} />
        </p>
      );
    case "ul":
      return (
        <ul>
          {block.items.map((item, i) => (
            <li key={i}>
              <Rich text={item} />
            </li>
          ))}
        </ul>
      );
    case "ol":
      return (
        <ol>
          {block.items.map((item, i) => (
            <li key={i}>
              <Rich text={item} />
            </li>
          ))}
        </ol>
      );
    case "code":
      return (
        <pre>
          <code>
            {block.lines.map((line, i) => (
              <div key={i}>{line || "\u00a0"}</div>
            ))}
          </code>
        </pre>
      );
    case "note":
      return (
        <div className="note">
          <span className="lbl">{block.label}</span>
          <p>
            <Rich text={block.text} />
          </p>
        </div>
      );
    case "table":
      return (
        <table>
          <thead>
            <tr>
              {block.head.map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>
                    <Rich text={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    default:
      return null;
  }
}

export function Docs() {
  const { slug } = useParams();
  const { lang, t, href } = useI18n();
  const pages = DOCS_BY_LANGUAGE[lang];
  const active = slug ?? pages[0].slug;
  const page = pages.find((item) => item.slug === active);

  if (!page) return <Navigate to={href("/docs/quickstart")} replace />;

  const index = pages.findIndex((d) => d.slug === active);
  const prev = index > 0 ? pages[index - 1] : null;
  const next = index < pages.length - 1 ? pages[index + 1] : null;
  const toc = page.blocks.filter((b): b is Extract<DocBlock, { t: "h2" }> => b.t === "h2");

  return (
    <div className="wrap-wide">
      <div className="docs">
        <aside className="docs-nav">
          {DOC_GROUPS.map((group) => (
            <div className="docs-group" key={group}>
              <h4>{GROUP_TITLES[lang][group]}</h4>
              {pages.filter((d) => d.group === group).map((d) => (
                <Link
                  key={d.slug}
                  to={href(`/docs/${d.slug}`)}
                  className={`docs-link${d.slug === active ? " active" : ""}`}
                >
                  {d.title}
                </Link>
              ))}
            </div>
          ))}
        </aside>

        <article className="docs-body">
          <h1>{page.title}</h1>
          <p className="intro">{page.description}</p>
          {page.slug === "install" && <ReleaseDownloads />}
          {page.blocks.map((block, i) => (
            <Block key={i} block={block} />
          ))}

          <nav className="docs-pager">
            {prev ? (
              <Link to={href(`/docs/${prev.slug}`)}>
                <small>
                  <ArrowLeft size={9} style={{ display: "inline", verticalAlign: "middle" }} /> {t.common.previous}
                </small>
                <span>{prev.title}</span>
              </Link>
            ) : (
              <span />
            )}
            {next ? (
              <Link to={href(`/docs/${next.slug}`)} style={{ textAlign: "right" }}>
                <small>
                  {t.common.next} <ArrowRight size={9} style={{ display: "inline", verticalAlign: "middle" }} />
                </small>
                <span>{next.title}</span>
              </Link>
            ) : (
              <span />
            )}
          </nav>
        </article>

        <aside className="docs-toc">
          <h4>{t.common.onThisPage}</h4>
          {toc.map((h) => (
            <a key={h.id} href={`#${h.id}`}>
              {h.text}
            </a>
          ))}
        </aside>
      </div>
    </div>
  );
}
