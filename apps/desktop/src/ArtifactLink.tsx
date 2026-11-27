import { ArrowUpRight, FileText, Film, Image, Sheet } from "lucide-react";
import type { ReactNode } from "react";

const filenameExtension = /\.(?:mp4|m4v|mov|webm|avi|mkv|ogv|png|jpe?g|gif|webp|svg|avif|bmp|heic|ico|pdf|docx?|pptx?|odt|rtf|md|markdown|txt|log|csv|tsv|xlsx?|ods|json|yaml|yml|xml|htm[l]?|css|[cm]?js|jsx|tsx?|py|sh|ipynb|zip|tar|gz|wav|m4a|mp3|flac|ogg|aac)$/iu;
const namedFiles = /(?:file:\/\/\/|~\/|\.{1,2}\/|\/)?[\p{L}\p{N}_@~.%+-]+(?:\/[\p{L}\p{N}_@~.%+-]+)*\.[a-z\d]{1,10}/giu;

export function isArtifactPath(value: string): boolean {
  if (!value || /^[-'"]/.test(value) || /[<>|\n\r]/u.test(value) || /^[a-z][a-z0-9+.-]*:/i.test(value) && !/^(https?|file):/i.test(value)) return false;
  if (/^https?:\/\//i.test(value)) {
    try { return filenameExtension.test(new URL(value).pathname); } catch { return false; }
  }
  const path = value.split(/[?#]/, 1)[0];
  return filenameExtension.test(path) || /(?:^\/|^~\/|^\.{1,2}\/|\/[^/]+\.)/.test(path) && /\.[a-z0-9]{1,12}$/i.test(path) && !/\s[-—]\s/.test(path);
}

export function splitNamedFiles(text: string): Array<{ text: string; path?: string }> {
  const segments: Array<{ text: string; path?: string }> = [];
  let last = 0;
  for (const match of text.matchAll(namedFiles)) {
    const path = match[0];
    if (!isArtifactPath(path) || /[:\p{L}\p{N}_/.-]/u.test(text[match.index - 1] ?? "") || /[\p{L}\p{N}_/]/u.test(text[match.index + path.length] ?? "")) continue;
    if (last < match.index) segments.push({ text: text.slice(last, match.index) });
    segments.push({ text: path, path });
    last = match.index + path.length;
  }
  if (last < text.length) segments.push({ text: text.slice(last) });
  return segments;
}

export function ArtifactLink({ path, onOpen, mediaType, label, children }: {
  path: string;
  onOpen: (path: string, mediaType?: string) => void;
  mediaType?: string;
  label?: string;
  children?: ReactNode;
}) {
  const target = path.split(/[?#]/, 1)[0];
  const Icon = mediaType?.startsWith("video/") || /\.(mp4|m4v|mov|webm|avi|mkv|ogv)$/i.test(target) ? Film
    : mediaType?.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|avif|bmp|heic|ico)$/i.test(target) ? Image
    : /\.(csv|tsv|xlsx?|ods)$/i.test(target) ? Sheet : FileText;
  return <a className="artifact-link" href={path} title={`Open in Canvas · ${path}`} onClick={(event) => {
    event.preventDefault();
    onOpen(path, mediaType);
  }}>
    <Icon size={13} aria-hidden="true" />
    <span>{children ?? label ?? target.split("/").at(-1)}</span>
    <ArrowUpRight className="artifact-arrow" size={11} aria-hidden="true" />
  </a>;
}
