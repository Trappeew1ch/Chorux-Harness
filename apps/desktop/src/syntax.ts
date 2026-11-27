import type { ReactNode } from "react";
import { createElement } from "react";

export type TokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "type"
  | "fn"
  | "prop"
  | "op"
  | "tag"
  | "attr";

export interface SyntaxToken {
  kind: TokenKind;
  text: string;
}

const LANG_ALIASES: Record<string, string> = {
  ts: "ts",
  tsx: "ts",
  typescript: "ts",
  js: "ts",
  jsx: "ts",
  mjs: "ts",
  cjs: "ts",
  javascript: "ts",
  py: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  json: "json",
  jsonc: "json",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  css: "css",
  scss: "css",
  html: "html",
  xml: "html",
  svg: "html",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  toml: "yaml",
  md: "md",
  markdown: "md",
};

const EXT_TO_LANG: Record<string, string> = {
  ts: "ts", tsx: "ts", js: "ts", jsx: "ts", mjs: "ts", cjs: "ts", mts: "ts", cts: "ts",
  py: "python", rs: "rust", go: "go", json: "json", jsonc: "json",
  sh: "bash", zsh: "bash", bash: "bash",
  css: "css", scss: "css", html: "html", htm: "html", svg: "html", xml: "html",
  sql: "sql", yml: "yaml", yaml: "yaml", toml: "yaml", md: "md", mdx: "md",
};

const KEYWORDS: Record<string, Set<string>> = {
  ts: new Set([
    "import", "from", "export", "default", "const", "let", "var", "function", "return",
    "async", "await", "if", "else", "for", "while", "do", "switch", "case", "break",
    "continue", "try", "catch", "finally", "throw", "new", "class", "extends", "implements",
    "interface", "type", "enum", "as", "in", "of", "typeof", "keyof", "readonly", "public",
    "private", "protected", "static", "yield", "true", "false", "null", "undefined", "void",
  ]),
  python: new Set([
    "import", "from", "as", "def", "return", "async", "await", "if", "elif", "else",
    "for", "while", "break", "continue", "try", "except", "finally", "raise", "class",
    "with", "pass", "yield", "lambda", "in", "is", "not", "and", "or", "True", "False", "None",
  ]),
  rust: new Set([
    "use", "mod", "pub", "fn", "let", "mut", "const", "static", "struct", "enum", "impl",
    "trait", "for", "where", "async", "await", "if", "else", "match", "loop", "while", "in",
    "return", "break", "continue", "as", "ref", "move", "self", "Self", "super", "crate",
    "true", "false", "Some", "None", "Ok", "Err", "type", "unsafe",
  ]),
  go: new Set([
    "package", "import", "func", "return", "var", "const", "type", "struct", "interface",
    "if", "else", "for", "range", "switch", "case", "default", "break", "continue", "go",
    "defer", "select", "chan", "map", "true", "false", "nil", "make", "new", "len",
  ]),
  bash: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case", "esac",
    "function", "return", "local", "export", "unset", "readonly", "exit", "set", "cd", "echo",
    "true", "false", "sudo", "test",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
    "CREATE", "TABLE", "INDEX", "ALTER", "DROP", "JOIN", "LEFT", "RIGHT", "INNER", "ON",
    "GROUP", "BY", "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "AS", "AND", "OR", "NOT",
    "NULL", "PRIMARY", "KEY", "DEFAULT", "DISTINCT", "COUNT", "COALESCE", "CASE", "WHEN", "THEN", "END",
  ]),
  json: new Set(["true", "false", "null"]),
  yaml: new Set(["true", "false", "null", "yes", "no"]),
  css: new Set(["@media", "@keyframes", "@import", "from", "to", "important"]),
  html: new Set([]),
  md: new Set([]),
};

export function normalizeSyntaxLanguage(langOrPath?: string): string {
  if (!langOrPath) return "text";
  const cleaned = langOrPath.trim().toLowerCase();
  if (LANG_ALIASES[cleaned]) return LANG_ALIASES[cleaned];
  const extMatch = /\.([a-z0-9]+)$/i.exec(cleaned);
  if (extMatch && EXT_TO_LANG[extMatch[1]]) return EXT_TO_LANG[extMatch[1]];
  return "text";
}

/** Lightweight single-pass line tokenizer tailored for Chorux's quiet graphite theme. */
export function tokenizeLine(line: string, langInput?: string): SyntaxToken[] {
  const lang = normalizeSyntaxLanguage(langInput);
  if (lang === "text" || !line) return [{ kind: "plain", text: line }];

  if (lang === "md") {
    if (/^\s*#{1,6}\s/.test(line)) return [{ kind: "keyword", text: line }];
    if (/^\s*(?:```|~~~)/.test(line)) return [{ kind: "comment", text: line }];
    if (/^\s*[-*>+]\s/.test(line)) return [{ kind: "prop", text: line }];
    return [{ kind: "plain", text: line }];
  }

  const tokens: SyntaxToken[] = [];
  const kws = KEYWORDS[lang] ?? KEYWORDS.ts;
  const hashComment = lang === "python" || lang === "bash" || lang === "yaml";
  const slashComment = lang === "ts" || lang === "rust" || lang === "go" || lang === "css" || lang === "json";
  const dashComment = lang === "sql";

  let i = 0;
  const push = (kind: TokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) prev.text += text;
    else tokens.push({ kind, text });
  };

  while (i < line.length) {
    const ch = line[i];

    // Comments
    if ((slashComment && ch === "/" && line[i + 1] === "/")
      || (slashComment && ch === "/" && line[i + 1] === "*")
      || (dashComment && ch === "-" && line[i + 1] === "-")
      || (hashComment && ch === "#" && (i === 0 || /\s/.test(line[i - 1])))) {
      push("comment", line.slice(i));
      break;
    }

    // HTML / JSX tags
    if (lang === "html" && ch === "<") {
      const m = /^<\/?[A-Za-z0-9:_-]+|^<!--[\s\S]*?-->/.exec(line.slice(i));
      if (m) {
        push(m[0].startsWith("<!--") ? "comment" : "tag", m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") { j += 2; continue; }
        if (line[j] === ch) { j++; break; }
        j++;
      }
      const str = line.slice(i, j);
      // JSON property keys look like `"foo":`
      const after = line.slice(j).trimStart();
      if (lang === "json" && ch === '"' && after.startsWith(":")) {
        push("prop", str);
      } else {
        push("string", str);
      }
      i = j;
      continue;
    }

    // YAML keys
    if (lang === "yaml" && i === 0) {
      const m = /^(\s*-?\s*)([A-Za-z0-9_.-]+)(\s*:)/.exec(line);
      if (m) {
        push("plain", m[1]);
        push("prop", m[2]);
        push("op", m[3]);
        i = m[0].length;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      const m = /^(?:0x[0-9a-fA-F_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/.exec(line.slice(i));
      if (m) {
        push("number", m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Identifiers / keywords / types / function calls
    if (/[A-Za-z_$@]/.test(ch)) {
      const m = /^@?[A-Za-z_$][A-Za-z0-9_$-]*/.exec(line.slice(i));
      if (m) {
        const word = m[0];
        const nextCh = line[i + word.length];
        const prevWord = tokens[tokens.length - 1]?.text;
        if (kws.has(word) || (lang === "sql" && kws.has(word.toUpperCase()))) {
          push("keyword", word);
        } else if (nextCh === "(") {
          push("fn", word);
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
          push("type", word);
        } else if (prevWord === "." || (lang === "css" && line.slice(i + word.length).trimStart().startsWith(":"))) {
          push("prop", word);
        } else {
          push("plain", word);
        }
        i += word.length;
        continue;
      }
    }

    // Punctuation / operators
    if ("{}[]()=<>+-*/!&|?:;.,".includes(ch)) {
      push("op", ch);
      i++;
      continue;
    }

    push("plain", ch);
    i++;
  }

  return tokens;
}

export function renderHighlightedLine(line: string, langInput?: string): ReactNode {
  const tokens = tokenizeLine(line, langInput);
  if (tokens.length === 1 && tokens[0].kind === "plain") return line;
  return tokens.map((tok, idx) =>
    tok.kind === "plain"
      ? tok.text
      : createElement("span", { key: idx, className: `tok-${tok.kind}` }, tok.text),
  );
}
