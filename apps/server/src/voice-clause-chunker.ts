/**
 * Incremental Russian + English clause chunker for ultra-low-latency streaming TTS.
 * Strips markdown inline, protects abbreviations/decimals/versions, never splits words,
 * and avoids ending a clause on a dangling preposition or conjunction.
 */

const ABBREVIATIONS = new Set([
  "т.е.",
  "т.д.",
  "т.п.",
  "т.к.",
  "т.о.",
  "г.",
  "гг.",
  "руб.",
  "коп.",
  "см.",
  "стр.",
  "рис.",
  "др.",
  "пр.",
  "млн.",
  "млрд.",
  "тыс.",
  "e.g.",
  "i.e.",
  "dr.",
  "mr.",
  "mrs.",
  "ms.",
  "vs.",
  "etc.",
  "no.",
]);

const DANGLING_TAILS = new Set([
  // Russian
  "в", "во", "на", "и", "но", "а", "с", "со", "к", "ко", "по", "о", "об", "обо",
  "у", "из", "изо", "за", "от", "ото", "до", "для", "при", "про", "без", "над",
  "под", "что", "как", "если", "то", "не", "ни", "ли", "или", "либо", "чтобы",
  "потому", "когда", "где", "чем",
  // English
  "the", "a", "an", "to", "of", "in", "on", "at", "for", "with", "and", "or",
  "but", "if", "that", "as", "by", "from", "into", "is", "are",
]);

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)#+\s+/g, "$1")
    .replace(/\s+/g, " ");
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function lastWord(text: string): string {
  const trimmed = text.trim();
  const idx = trimmed.lastIndexOf(" ");
  const token = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return token.replace(/^["'«„(]+|[.,!?;:…"'»“)]+$/g, "").toLowerCase();
}

function endsWithProtectedDot(text: string): boolean {
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(".")) return false;
  const idx = trimmed.lastIndexOf(" ");
  const token = (idx >= 0 ? trimmed.slice(idx + 1) : trimmed).toLowerCase();
  if (ABBREVIATIONS.has(token)) return true;
  // Single-letter initial like "А." or "J."
  if (/^[a-zа-яё]\.$/i.test(token)) return true;
  // Version/decimal fragment like "v2.1." or "3.14"
  if (/^\d+\.\d*\.?$/.test(token) || /^v\d+\.\d*\.?$/.test(token)) return true;
  return false;
}

function isSentenceBoundaryChar(ch: string): boolean {
  return ch === "." || ch === "!" || ch === "?" || ch === "…";
}

function isSoftBoundaryChar(ch: string): boolean {
  return ch === "," || ch === "—" || ch === ":" || ch === ";";
}

export class VoiceClauseChunker {
  private rawBuffer = "";
  private inCodeFence = false;
  private emittedCount = 0;

  push(delta: string): string[] {
    if (!delta) return [];
    const out: string[] = [];

    // Strip fenced code blocks incrementally so we never read raw code aloud.
    let i = 0;
    while (i < delta.length) {
      const fenceIdx = delta.indexOf("```", i);
      if (fenceIdx === -1) {
        if (!this.inCodeFence) {
          this.rawBuffer += delta.slice(i);
        }
        break;
      }
      if (!this.inCodeFence) {
        this.rawBuffer += delta.slice(i, fenceIdx) + " ";
      }
      this.inCodeFence = !this.inCodeFence;
      i = fenceIdx + 3;
    }

    this.extractReady(out);
    return out;
  }

  flush(): string[] {
    const cleaned = this.finalizeText(this.rawBuffer);
    this.rawBuffer = "";
    this.inCodeFence = false;
    if (!cleaned) return [];
    this.emittedCount += 1;
    return [cleaned];
  }

  reset(): void {
    this.rawBuffer = "";
    this.inCodeFence = false;
    this.emittedCount = 0;
  }

  private finalizeText(raw: string): string {
    return stripInlineMarkdown(raw)
      .replace(/^\s*[-*•]\s+/, "")
      .replace(/\s+([.,!?;:…])/g, "$1")
      .trim();
  }

  private extractReady(out: string[]): void {
    while (true) {
      const isFirst = this.emittedCount === 0;
      const minSoftWords = isFirst ? 3 : 6;
      const maxChars = isFirst ? 65 : 130;

      // Normalize markdown conservatively while waiting for closing markers or boundaries.
      const view = this.rawBuffer;
      let splitAt = -1;

      for (let i = 0; i < view.length; i++) {
        const ch = view[i];
        const next = view[i + 1];

        if (isSentenceBoundaryChar(ch)) {
          // Wait one character on '.' to distinguish decimal/ellipsis/abbrev.
          if (ch === "." && i === view.length - 1) continue;
          if (ch === "." && next && !/\s/.test(next) && next !== '"' && next !== "»" && next !== ")") continue;
          if (ch === "." && endsWithProtectedDot(view.slice(0, i + 1))) continue;

          // Include trailing closing quote or repeated punctuation like "!?" or "..."
          let end = i + 1;
          while (end < view.length && (isSentenceBoundaryChar(view[end]) || view[end] === '"' || view[end] === "»" || view[end] === ")")) {
            end += 1;
          }
          const candidate = this.finalizeText(view.slice(0, end));
          if (candidate.length >= 2) {
            splitAt = end;
            break;
          }
        }

        if (isSoftBoundaryChar(ch)) {
          // Wait for whitespace after comma/colon/semicolon to avoid splitting numbers like "1,500".
          if (ch !== "—" && (i === view.length - 1 || !/\s/.test(next ?? ""))) continue;
          const prefix = this.finalizeText(view.slice(0, i + 1));
          const words = countWords(prefix);
          if (words >= minSoftWords) {
            // Avoid trailing dangling word right before the punctuation (rare) or super short fragment.
            splitAt = i + 1;
            break;
          }
        }
      }

      if (splitAt === -1 && view.length >= maxChars) {
        // Hard-cap fallback: split on last safe whitespace before maxChars avoiding dangling tails.
        let cut = view.lastIndexOf(" ", maxChars);
        if (cut < 12) cut = view.indexOf(" ", 12);
        if (cut > 0) {
          let candidate = view.slice(0, cut).trimEnd();
          // Back up past one dangling preposition/conjunction if possible.
          const tail = lastWord(candidate);
          if (DANGLING_TAILS.has(tail)) {
            const prevSpace = candidate.lastIndexOf(" ");
            if (prevSpace > 8) {
              cut = prevSpace;
            }
          }
          splitAt = cut;
        }
      }

      if (splitAt === -1) break;

      const chunk = this.finalizeText(view.slice(0, splitAt));
      this.rawBuffer = view.slice(splitAt).replace(/^\s+/, "");
      if (chunk) {
        this.emittedCount += 1;
        out.push(chunk);
      }
    }
  }
}
