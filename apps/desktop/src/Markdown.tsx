import { memo } from "react";
import { useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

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

function inline(text: string, keyPrefix: string, onLink?: (href: string) => void): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*\s*(?:https?:\/\/)[^*\s]+\s*\*\*|(?:https?:\/\/)[^\s<>\)\]\"]+|\*\*[^*]+\*\*|`[^`\n]+`|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let i = 0;
  while ((match = re.exec(text))) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${i++}`;
    if (token.startsWith("**")) {
      const inner = token.slice(2, -2).trim();
      out.push(/^https?:\/\//.test(inner)
        ? <a key={key} {...linkProps(inner, onLink)}><strong>{inner}</strong></a>
        : <strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("http://") || token.startsWith("https://")) {
      const clean = token.replace(/[.,;:!]+$/, "");
      out.push(<a key={key} {...linkProps(clean, onLink)}>{clean}</a>);
    } else if (token.startsWith("`")) out.push(<code key={key}>{token.slice(1, -1)}</code>);
    else {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      out.push(link ? <a key={key} {...linkProps(link[2], onLink)}>{link[1]}</a> : token);
    }
    last = match.index + token.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span>{lang || "code"}</span>
        <button
          className="codeblock-copy"
          onClick={async () => {
            try { await navigator.clipboard.writeText(code); setCopied(true); setTimeout(() => setCopied(false), 1400); } catch { /* ignore */ }
          }}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre><code>{code}</code></pre>
    </div>
  );
}

export const Markdown = memo(function Markdown({ text, onLink }: { text: string; onLink?: (href: string) => void }) {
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
      i++;
      blocks.push(<CodeBlock key={`c${key++}`} code={code.join("\n")} lang={lang} />);
      continue;
    }
    if (!line.trim()) { i++; continue; }

    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = Math.min(6, heading[1].length + 2);
      const Tag = (`h${level}`) as "h3" | "h4" | "h5" | "h6";
      blocks.push(<Tag key={`h${key++}`}>{inline(heading[2], `h${key}`, onLink)}</Tag>);
      i++;
      continue;
    }

    if (/^[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i])) items.push(lines[i++].replace(/^[-*]\s+/, ""));
      blocks.push(
        <ul key={`u${key++}`}>
          {items.map((it, n) => <li key={n}>{inline(it, `u${key}-${n}`, onLink)}</li>)}
        </ul>,
      );
      continue;
    }

    if (/^\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i])) items.push(lines[i++].replace(/^\d+\.\s+/, ""));
      blocks.push(
        <ol key={`o${key++}`}>
          {items.map((it, n) => <li key={n}>{inline(it, `o${key}-${n}`, onLink)}</li>)}
        </ol>,
      );
      continue;
    }

    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^>\s?/, ""));
      blocks.push(<blockquote key={`q${key++}`}>{inline(quote.join(" "), `q${key}`, onLink)}</blockquote>);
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
            <thead><tr>{header.map((h, n) => <th key={n}>{inline(h, `th${key}-${n}`, onLink)}</th>)}</tr></thead>
            <tbody>
              {rows.map((row, r) => (
                <tr key={r}>{row.map((c, n) => <td key={n}>{inline(c, `td${key}-${r}-${n}`, onLink)}</td>)}</tr>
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
    if (para.length) blocks.push(<p key={`p${key++}`}>{inline(para.join("\n"), `p${key}`, onLink)}</p>);
  }

  return <div className="md">{blocks}</div>;
});
