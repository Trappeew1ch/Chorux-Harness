import type { VoicePackHealth } from "./voice-pack-manager";

export type VoiceCueCategory = "listening" | "thinking" | "tool" | "ack" | "completion";

export interface VoiceCueClip {
  id: string;
  text: string;
  durationMs: number;
  pcm16Base64: string;
}

export interface VoiceCueBank {
  profile: string;
  speaker: string;
  sampleRate: number;
  cues: Record<string, Record<string, VoiceCueClip[]>>;
}

export interface SttResult {
  text: string;
  language: string;
  durationMs: number;
  filtered: boolean;
  elapsedMs?: number;
}

export class VoicePackClient {
  constructor(
    private readonly baseUrl: string,
    private readonly getToken: () => string | null,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { ...(extra ?? {}) };
    const tok = this.getToken();
    if (tok) h.Authorization = `Bearer ${tok}`;
    return h;
  }

  async health(timeoutMs = 500): Promise<VoicePackHealth | null> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return null;
      return (await res.json()) as VoicePackHealth;
    } catch {
      return null;
    }
  }

  async getBackchannels(signal?: AbortSignal): Promise<VoiceCueBank | null> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/backchannels`, {
        headers: this.headers(),
        signal: signal ?? AbortSignal.timeout(8_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as VoiceCueBank;
    } catch {
      return null;
    }
  }

  async transcribePcm16(
    pcm16: Buffer,
    sampleRate = 16000,
    opts?: { language?: string; signal?: AbortSignal },
  ): Promise<SttResult | null> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/stt`, {
        method: "POST",
        headers: this.headers({ "content-type": "application/json" }),
        body: JSON.stringify({
          pcm16Base64: pcm16.toString("base64"),
          sampleRate,
          ...(opts?.language ? { language: opts.language } : {}),
        }),
        signal: opts?.signal ?? AbortSignal.timeout(15_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as SttResult;
    } catch {
      return null;
    }
  }

  async cancel(generationId?: number): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/v1/cancel`, {
        method: "POST",
        headers: this.headers({ "content-type": "application/json" }),
        body: JSON.stringify(
          generationId === undefined ? { all: true } : { generationId },
        ),
        signal: AbortSignal.timeout(1_200),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async *streamTtsClause(opts: {
    text: string;
    generationId: number;
    language?: "ru" | "en";
    instruct?: string;
    frameMs?: number;
    signal?: AbortSignal;
  }): AsyncGenerator<Buffer> {
    const res = await this.fetchImpl(`${this.baseUrl}/v1/tts/stream`, {
      method: "POST",
      headers: this.headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        text: opts.text,
        generationId: opts.generationId,
        language: opts.language,
        instruct: opts.instruct,
        frameMs: opts.frameMs ?? 40,
      }),
      signal: opts.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`Voice pack TTS stream failed (${res.status})`);
    }
    const reader = res.body.getReader();
    let carry = Buffer.alloc(0);
    try {
      while (true) {
        if (opts.signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const merged = carry.length > 0 ? Buffer.concat([carry, Buffer.from(value)]) : Buffer.from(value);
        // Keep PCM16LE chunks strictly 2-byte aligned.
        const usable = merged.length - (merged.length % 2);
        if (usable > 0) {
          yield merged.subarray(0, usable);
        }
        carry = merged.subarray(usable);
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
  }
}
