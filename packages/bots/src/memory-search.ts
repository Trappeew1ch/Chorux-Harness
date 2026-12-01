/*
 * Ported from Fei-Craft/DS-Bot (https://github.com/Fei-Craft/DS-Bot),
 * Copyright 2026 Fei2411 and the DS Bot contributors, Apache License 2.0.
 * In-memory BM25 ranking and auto-recall selection across Markdown memory scopes.
 */
import { wordsOf, type MemoryEntry } from "./memory-entries";

const K1 = 1.2;
const B = 0.75;

export interface SearchableMemoryEntry extends MemoryEntry {
  topic?: string;
  scope?: string;
  words?: Set<string>;
}

export interface RankedMemoryHit<T extends SearchableMemoryEntry = SearchableMemoryEntry> {
  entry: T;
  score: number;
  hits: number;
  covers: number;
}

export const entryWords = (entry: { text: string; topic?: string }): Set<string> =>
  wordsOf(`${entry.text} ${entry.topic ?? ""}`);

export function rankEntries<T extends SearchableMemoryEntry>(entries: T[], query: string): RankedMemoryHit<T>[] {
  const asked = wordsOf(query);
  if (asked.size === 0) return [];
  const docs = entries.map((entry) => ({
    entry,
    words: entry.words ?? entryWords(entry),
    hits: [] as string[],
  }));
  const average = docs.reduce((sum, doc) => sum + doc.words.size, 0) / Math.max(docs.length, 1);
  const seenIn = new Map<string, number>();
  for (const doc of docs) {
    for (const word of doc.words) {
      if (asked.has(word)) {
        doc.hits.push(word);
        seenIn.set(word, (seenIn.get(word) ?? 0) + 1);
      }
    }
  }
  const idf = (word: string) =>
    Math.log(1 + (docs.length - (seenIn.get(word) ?? 0) + 0.5) / ((seenIn.get(word) ?? 0) + 0.5));

  return docs.flatMap((doc) => {
    if (doc.hits.length === 0 || doc.words.size === 0) return [];
    const norm = K1 * (1 - B + B * doc.words.size / Math.max(average, 1));
    const score = doc.hits.reduce((sum, word) => sum + idf(word) * (K1 + 1) / (1 + norm), 0);
    return [{ entry: doc.entry, score, hits: doc.hits.length, covers: doc.hits.length / doc.words.size }];
  }).sort((a, b) => b.score - a.score);
}

const AUTO_MIN_HITS = 2;
const AUTO_MIN_COVER = 0.3;
const AUTO_MIN_QUERY_COVER = 0.35;
const AUTO_MIN_MULTI_HITS = 3;
const AUTO_MIN_MULTI_SCORE = 2.5;
const AUTO_HIGH_SCORE = 4.0;

const queryCoverFloor = (matchedCount: number): number =>
  matchedCount >= 4 ? 2.2 : matchedCount === 3 ? 1.4 : matchedCount === 2 ? 0.8 : 0.4;

export function pickRecalled<T extends SearchableMemoryEntry>(
  ranked: RankedMemoryHit<T>[],
  max: number,
  query?: string,
): RankedMemoryHit<T>[] {
  const askedSize = query === undefined ? 0 : wordsOf(query).size;
  const minQueryScore = queryCoverFloor(ranked.length);
  return ranked.filter((hit) => {
    if (hit.hits < AUTO_MIN_HITS) return false;
    if (hit.covers >= AUTO_MIN_COVER) return true;
    if (askedSize > 0 && hit.hits / askedSize >= AUTO_MIN_QUERY_COVER && hit.score >= minQueryScore) return true;
    if (hit.hits >= AUTO_MIN_MULTI_HITS && hit.score >= AUTO_MIN_MULTI_SCORE) return true;
    return hit.score >= AUTO_HIGH_SCORE;
  }).slice(0, max);
}
