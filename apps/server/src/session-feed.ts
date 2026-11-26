import { id, type ChoruxEvent } from "@chorux/core";
import { readWork, type RunJournalEntry, type Storage } from "@chorux/storage";

type Frame = { sequence: number; event: ChoruxEvent; data: string };
const SEQUENCE_RESERVATION = 4096;
const MAX_FRAMES = 2048;
const MAX_BYTES = 4 * 1024 * 1024;

export class SessionEventFeed {
  readonly epoch = id("feed");
  private readonly frames = new Map<number, Frame>();
  private cursor: number;
  private reservedThrough: number;
  private discardedThrough: number;
  private bytes = 0;
  private journalWrites = 0;

  constructor(private readonly storage: Storage) {
    this.reservedThrough = storage.reserveEventSequences(SEQUENCE_RESERVATION);
    this.cursor = this.reservedThrough - SEQUENCE_RESERVATION;
    this.discardedThrough = this.cursor + 1;
  }

  get sequence(): number { return this.cursor; }

  publish(event: ChoruxEvent): Frame {
    if (this.cursor === this.reservedThrough) {
      this.reservedThrough = this.storage.reserveEventSequences(SEQUENCE_RESERVATION);
      this.cursor = this.reservedThrough - SEQUENCE_RESERVATION;
    }
    const sequence = ++this.cursor;
    const data = JSON.stringify(event);
    const frame = { sequence, event, data };
    this.frames.set(sequence, frame);
    this.bytes += data.length * 2;
    while (this.frames.size > MAX_FRAMES || this.bytes > MAX_BYTES) {
      const oldest = this.frames.values().next().value;
      if (!oldest) break;
      this.frames.delete(oldest.sequence);
      this.bytes -= oldest.data.length * 2;
      this.discardedThrough = oldest.sequence;
    }
    this.recordMilestone(event, sequence);
    return frame;
  }

  replay(header?: string): Frame[] | undefined {
    if (!header || !/^\d+$/.test(header)) return undefined;
    const after = Number(header);
    if (!Number.isSafeInteger(after) || after < this.discardedThrough || after > this.cursor) return undefined;
    return [...this.frames.values()].filter(({ sequence }) => sequence > after);
  }

  private recordMilestone(event: ChoruxEvent, sequence: number): void {
    let entry: Omit<RunJournalEntry, "sequence" | "version" | "at">;
    switch (event.type) {
      case "turn.start":
        entry = { sessionId: event.sessionId, type: event.type, turn: event.turn };
        break;
      case "turn.end":
        entry = { sessionId: event.sessionId, type: event.type, turn: event.turn, state: event.reason };
        break;
      case "work.updated":
        entry = { sessionId: event.sessionId, type: event.type, runId: event.work.id, state: event.work.state };
        break;
      case "run.summary":
        entry = { sessionId: event.sessionId, type: event.type, state: event.summary.reason };
        break;
      default: return;
    }
    entry.runId ??= readWork(this.storage, entry.sessionId)?.id;
    this.storage.appendRunJournal({ ...entry, sequence, version: 1, at: Date.now() });
    if (++this.journalWrites % 256 === 0) this.storage.pruneRunJournal();
  }
}
