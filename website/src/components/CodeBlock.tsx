import { useState } from "react";
import { Check, Copy, Terminal } from "lucide-react";
import { useI18n } from "../i18n/I18n";

export function CodeBlock({
  title,
  lines,
  copyText,
}: {
  title: string;
  lines: string[];
  copyText?: string;
}) {
  const [copied, setCopied] = useState(false);
  const { t } = useI18n();

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(copyText ?? lines.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard blocked — the text is selectable anyway */
    }
  };

  return (
    <div className="code">
      <div className="code-head">
        <Terminal size={11} strokeWidth={1.7} />
        <span>{title}</span>
        <span className="right">
          <button className="code-copy" onClick={copy} aria-label={t.common.copy}>
            {copied ? <Check size={11} /> : <Copy size={11} />}
            {copied ? t.common.copied : t.common.copy}
          </button>
        </span>
      </div>
      <pre>
        {lines.map((line, i) => (
          <div key={i}>{line}</div>
        ))}
      </pre>
    </div>
  );
}
