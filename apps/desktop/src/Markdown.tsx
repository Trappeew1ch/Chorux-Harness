import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Check, Copy, Hash, ImageOff } from "lucide-react";
import { ArtifactLink, isArtifactPath, splitNamedFiles } from "./ArtifactLink";
import { attachmentUrl, fileRawUrl } from "./api";
import { normalizeSyntaxLanguage, renderHighlightedLine } from "./syntax";
import { GenerativeBlock, GenerativeBlockFallback, parseGenerativeBlock, type FormSubmission } from "./GenerativeBlocks";
import { classNames, copyText } from "./util";

export interface MarkdownProps {
  text: string;
  onLink?: (href: string) => void;
  onOpenFile?: (path: string, mediaType?: string) => void;
  onOpenLink?: (href: string) => void;
  onFormSubmit?: (submission: FormSubmission) => void | Promise<void>;
  linkFiles?: boolean;
  sessionId?: string;
}

function linkProps(href: string, onLink?: (href: string) => void) {
  return {
    href,
    rel: "noreferrer" as const,
    onClick: (e: React.MouseEvent) => {
      e.preventDefault();
      if (onLink) onLink(href);
      else window.open(href, "_blank", "noopener");
    },
  };
}

function isGitHubLink(href: string): boolean {
  try {
    const { protocol, hostname } = new URL(href);
    return (protocol === "https:" || protocol === "http:")
      && (hostname === "github.com" || hostname === "www.github.com" || hostname === "gist.github.com");
  } catch {
    return false;
  }
}

function InlineMarkdownImage({
  alt,
  rawPath,
  localPath,
  src,
  sessionId,
  onOpen,
}: {
  alt: string;
  rawPath: string;
  localPath: string;
  src: string;
  sessionId?: string;
  onOpen?: (path: string) => void;
}) {
  const [imgSrc, setImgSrc] = useState(src);
  const [fallbackTried, setFallbackTried] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setImgSrc(src);
    setFallbackTried(false);
    setFailed(false);
  }, [src, sessionId]);

  if (failed) {
    return (
      <button
        type="button"
        className="md-inline-missing"
        title={`Media unavailable: ${alt}`}
        onClick={() => onOpen?.(rawPath)}
      >
        <ImageOff size={12} />
        <span>{alt}</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className="md-inline-image"
      title={alt}
      onClick={() => onOpen?.(rawPath)}
    >
      <img
        src={imgSrc}
        alt={alt}
        loading="lazy"
        onError={() => {
          if (!fallbackTried && !/^https?:\/\//i.test(localPath)) {
            setFallbackTried(true);
            setImgSrc(fileRawUrl(localPath, sessionId));
          } else {
            setFailed(true);
          }
        }}
      />
    </button>
  );
}

function inline(
  text: string,
  keyPrefix: string,
  onLink?: (href: string) => void,
  linkFiles = false,
  onOpenFile?: (path: string, mediaType?: string) => void,
  sessionId?: string,
): ReactNode[] {
  const openFile = onOpenFile ?? onLink;
  const fileLink = (path: string, key: string, label?: string) => (
    <ArtifactLink key={key} path={path} label={label ?? path} onOpen={openFile!} />
  );
  const renderLink = (href: string, key: string, label?: ReactNode) => {
    if (isGitHubLink(href)) {
      return (
        <a key={key} className="md-github-link" href={href} target="_blank" rel="noreferrer" title={href}
          onClick={(event) => {
            if (!isTauri()) return;
            event.preventDefault();
            void invoke("open_github_link", { href }).catch(console.error);
          }}
        >
          <span className="md-github-icon" aria-hidden="true" />
          {label ?? href}
        </a>
      );
    }
    if (linkFiles && openFile && isArtifactPath(href)) {
      return fileLink(href, key, typeof label === "string" ? label : undefined);
    }
    return <a key={key} {...linkProps(href, onLink)}>{label ?? href}</a>;
  };
  const linkedText = (value: string, key: string) =>
    linkFiles && openFile
      ? splitNamedFiles(value).map((part, index) => (part.path ? fileLink(part.path, `${key}-${index}`) : part.text))
      : value;
  const out: ReactNode[] = [];
  const re = /(!\[[^\]]*\]\((?:<[^>\n]+>|[^)\s]+)\)|\*\*[^*]+\*\*|<https?:\/\/[^\s<>]+>|https?:\/\/[^\s<>)\]"]+|`[^`\n]+`|\[[^\]]+\]\((?:<[^>\n]+>|[^)\s]+)\))/gi;
  let last = 0;
  let match: RegExpExecArray | null;
  let i = 0;
  while ((match = re.exec(text))) {
    if (match.index > last) out.push(linkedText(text.slice(last, match.index), `${keyPrefix}-text-${i}`));
    const token = match[0];
    const key = `${keyPrefix}-${i++}`;
    if (token.startsWith("![")) {
      const imgMatch = token.match(/^!\[([^\]]*)\]\((?:<([^>]+)>|([^)]+))\)$/);
      const rawPath = imgMatch && (imgMatch[2] ?? imgMatch[3]);
      if (rawPath && imgMatch) {
        const alt = imgMatch[1] || rawPath.split("/").at(-1) || "Image";
        const localPath = rawPath.startsWith("file://") ? decodeURIComponent(rawPath.replace(/^file:\/\//i, "")) : rawPath;
        const src = /^https?:\/\//i.test(localPath) ? localPath : attachmentUrl(localPath);
        out.push(
          <InlineMarkdownImage
            key={key}
            alt={alt}
            rawPath={rawPath}
            localPath={localPath}
            src={src}
            sessionId={sessionId}
            onOpen={openFile}
          />,
        );
      } else {
        out.push(token);
      }
    } else if (token.startsWith("**")) {
      const inner = token.slice(2, -2).trim();
      out.push(
        /^https?:\/\/[^\s<>]+$/i.test(inner)
          ? renderLink(inner, key, <strong>{inner}</strong>)
          : <strong key={key}>{inline(token.slice(2, -2), key, onLink, linkFiles, onOpenFile, sessionId)}</strong>,
      );
    } else if (/^<?https?:\/\//i.test(token)) {
      const wrapped = token.startsWith("<");
      const href = wrapped ? token.slice(1, -1) : token.replace(/[.,;:!?]+$/, "");
      out.push(renderLink(href, key));
      if (!wrapped && href.length < token.length) out.push(token.slice(href.length));
    } else if (token.startsWith("`")) {
      const literal = token.slice(1, -1);
      out.push(linkFiles && openFile && isArtifactPath(literal) ? fileLink(literal, key) : <code key={key}>{literal}</code>);
    } else {
      const link = token.match(/^\[([^\]]+)\]\((?:<([^>]+)>|([^)]+))\)$/);
      const path = link && (link[2] ?? link[3]);
      out.push(path && link ? renderLink(path, key, link[1]) : token);
    }
    last = match.index + token.length;
  }
  if (last < text.length) out.push(linkedText(text.slice(last), `${keyPrefix}-tail`));
  return out;
}

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  const [showLines, setShowLines] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const normalized = normalizeSyntaxLanguage(lang);
  const badge = normalized !== "text"
    ? normalized
    : (lang?.trim().toLowerCase() || "text");
  const lines = useMemo(() => code.split("\n"), [code]);
  const highlighted = useMemo(
    () => lines.map((line) => renderHighlightedLine(line, lang || normalized)),
    [lines, lang, normalized],
  );

  async function handleCopy() {
    const ok = await copyText(code);
    if (!ok) return;
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      setCopied(false);
      copyTimer.current = null;
    }, 1500);
  }

  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span className="codeblock-lang">{badge}</span>
        <div className="codeblock-actions">
          <button
            type="button"
            className={classNames("codeblock-btn", "codeblock-lines-btn", showLines && "active")}
            aria-pressed={showLines}
            title={showLines ? "Hide line numbers" : "Show line numbers"}
            onClick={() => setShowLines((v) => !v)}
          >
            <Hash size={11} /> Lines
          </button>
          <button
            type="button"
            className={classNames("codeblock-copy", copied && "copied")}
            onClick={() => void handleCopy()}
            title="Copy code"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
      <pre className={classNames(showLines && "has-lines")}>
        <code>
          {showLines ? (
            <span className="codeblock-lines">
              {highlighted.map((nodes, idx) => (
                <span key={idx} className="codeblock-line">
                  <span className="codeblock-ln" aria-hidden="true">{idx + 1}</span>
                  <span className="codeblock-code">{nodes || " "}{idx < highlighted.length - 1 ? "\n" : ""}</span>
                </span>
              ))}
            </span>
          ) : (
            highlighted.map((nodes, idx) => (
              <span key={idx} className="codeblock-line-inline">
                {nodes}
                {idx < highlighted.length - 1 ? "\n" : ""}
              </span>
            ))
          )}
        </code>
      </pre>
    </div>
  );
}

export const Markdown = memo(function Markdown({
  text,
  onLink,
  onOpenFile,
  onOpenLink,
  onFormSubmit,
  linkFiles = false,
  sessionId,
}: MarkdownProps) {
  const linkHandler = onLink ?? onOpenLink;
  const enableFileLinks = linkFiles || Boolean(onOpenFile);
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim().startsWith("```")) {
      const lang = line.trim().slice(3).trim();
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) code.push(lines[i++]);
      const closed = i < lines.length && lines[i].trim().startsWith("```");
      i++;
      const joinedCode = code.join("\n");
      if (lang.toLowerCase() === "chorux-ui") {
        const spec = parseGenerativeBlock(joinedCode);
        if (spec) {
          blocks.push(<GenerativeBlock key={`gb${key++}`} spec={spec} onSubmitAction={onFormSubmit} />);
          continue;
        }
        if (!closed) {
          blocks.push(<GenerativeBlockFallback key={`gbf${key++}`} />);
          continue;
        }
      }
      blocks.push(<CodeBlock key={`c${key++}`} code={joinedCode} lang={lang} />);
      continue;
    }
    if (!line.trim()) { i++; continue; }

    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = Math.min(6, heading[1].length + 2);
      const Tag = (`h${level}`) as "h3" | "h4" | "h5" | "h6";
      blocks.push(<Tag key={`h${key++}`}>{inline(heading[2], `h${key}`, linkHandler, enableFileLinks, onOpenFile, sessionId)}</Tag>);
      i++;
      continue;
    }

    if (/^[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^[-*]\s+/, ""));
      blocks.push(
        <ul key={`u${key++}`}>
          {items.map((it, n) => <li key={n}>{inline(it, `u${key}-${n}`, linkHandler, enableFileLinks, onOpenFile, sessionId)}</li>)}
        </ul>,
      );
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) items.push(lines[i++].replace(/^\d+\.\s+/, ""));
      blocks.push(
        <ol key={`o${key++}`}>
          {items.map((it, n) => <li key={n}>{inline(it, `o${key}-${n}`, linkHandler, enableFileLinks, onOpenFile, sessionId)}</li>)}
        </ol>,
      );
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^>\s?/, ""));
      blocks.push(<blockquote key={`q${key++}`}>{inline(quote.join(" "), `q${key}`, linkHandler, enableFileLinks, onOpenFile, sessionId)}</blockquote>);
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      blocks.push(<hr key={`r${key++}`} />);
      i++;
      continue;
    }

    // Markdown tables: | col | col | / |---|---|
    const isRow = (l: string) => /^\|.*\|$/.test(l.trim()) || (/^\|/.test(l.trim()) && /\|$/.test(l.trim()));
    if (isRow(lines[i]) && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
      const cells = (l: string) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const header = cells(lines[i]);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isRow(lines[i])) rows.push(cells(lines[i++]));
      blocks.push(
        <div className="md-table" key={`t${key++}`}>
          <table>
            <thead><tr>{header.map((h, n) => <th key={n}>{inline(h, `th${key}-${n}`, linkHandler, enableFileLinks, onOpenFile, sessionId)}</th>)}</tr></thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>{row.map((c, n) => <td key={n}>{inline(c, `td${key}-${r}-${n}`, linkHandler, enableFileLinks, onOpenFile, sessionId)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|[-*]\s|\d+\.\s|>\s?|```|---+$)/.test(lines[i])) {
      para.push(lines[i++]);
    }
    if (para.length) blocks.push(<p key={`p${key++}`}>{inline(para.join("\n"), `p${key}`, linkHandler, enableFileLinks, onOpenFile, sessionId)}</p>);
  }

  return <div className="md">{blocks}</div>;
});
