import { describe, expect, test } from "bun:test";
import {
  MAX_VOICE_AUDIO_BYTES,
  analyzeWavPcm16,
  isLikelyWhisperHallucination,
  isWavSilent,
} from "../src/voice-guard";

interface WavChunk {
  id: string;
  body?: Buffer;
  /** Overrides the declared size in the header (for malformed/zero-size chunks). */
  declaredSize?: number;
}

function pcm16Body(samples: Int16Array): Buffer {
  const body = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) body.writeInt16LE(samples[i], i * 2);
  return body;
}

function fmtBody(sampleRate: number, channels = 1, audioFormat = 1, bitsPerSample = 16): Buffer {
  const body = Buffer.alloc(16);
  body.writeUInt16LE(audioFormat, 0);
  body.writeUInt16LE(channels, 2);
  body.writeUInt32LE(sampleRate, 4);
  body.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 8);
  body.writeUInt16LE(channels * (bitsPerSample / 8), 12);
  body.writeUInt16LE(bitsPerSample, 14);
  return body;
}

function buildWav(chunks: WavChunk[]): Buffer {
  const parts: Buffer[] = [];
  for (const chunk of chunks) {
    const body = chunk.body ?? Buffer.alloc(0);
    const header = Buffer.alloc(8);
    header.write(chunk.id, 0, 4, "ascii");
    header.writeUInt32LE(chunk.declaredSize ?? body.length, 4);
    parts.push(header, body);
    if ((chunk.declaredSize ?? body.length) % 2 === 1 && body.length % 2 === 1) parts.push(Buffer.alloc(1));
  }
  const payload = Buffer.concat(parts);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(4 + payload.length, 4);
  riff.write("WAVE", 8, 4, "ascii");
  return Buffer.concat([riff, payload]);
}

function tone(sampleRate = 16_000, seconds = 1, amplitude = 12_000): Int16Array {
  const samples = new Int16Array(Math.round(sampleRate * seconds));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude);
  }
  return samples;
}

describe("analyzeWavPcm16 chunk parsing", () => {
  test("parses a canonical fmt-then-data WAV", () => {
    const samples = tone(16_000, 1);
    const metrics = analyzeWavPcm16(buildWav([
      { id: "fmt ", body: fmtBody(16_000) },
      { id: "data", body: pcm16Body(samples) },
    ]));
    expect(metrics).not.toBeNull();
    expect(metrics!.durationSec).toBeCloseTo(1, 5);
    expect(metrics!.sampleCount).toBe(samples.length);
    expect(metrics!.peak).toBeGreaterThan(0.3);
  });

  test("finds fmt even when data comes first (order-independent)", () => {
    const samples = tone(16_000, 1);
    const metrics = analyzeWavPcm16(buildWav([
      { id: "data", body: pcm16Body(samples) },
      { id: "fmt ", body: fmtBody(16_000) },
    ]));
    expect(metrics).not.toBeNull();
    expect(metrics!.durationSec).toBeCloseTo(1, 5);
    expect(metrics!.sampleCount).toBe(samples.length);
  });

  test("skips LIST/JUNK/fact and odd-sized chunks without losing fmt or data", () => {
    const samples = tone(16_000, 0.5);
    const metrics = analyzeWavPcm16(buildWav([
      { id: "LIST", body: Buffer.from("INFOISFT\x05\x00\x00\x00Chorux", "latin1") },
      { id: "fmt ", body: fmtBody(16_000) },
      { id: "JUNK", body: Buffer.from([1, 2, 3]) },
      { id: "fact", body: Buffer.alloc(4) },
      { id: "data", body: pcm16Body(samples) },
    ]));
    expect(metrics).not.toBeNull();
    expect(metrics!.sampleCount).toBe(samples.length);
    expect(metrics!.durationSec).toBeCloseTo(0.5, 5);
  });

  test("terminates on a zero-sized chunk instead of looping forever", () => {
    const samples = tone(16_000, 0.25);
    const metrics = analyzeWavPcm16(buildWav([
      { id: "JUNK", body: Buffer.alloc(0), declaredSize: 0 },
      { id: "fmt ", body: fmtBody(16_000) },
      { id: "data", body: pcm16Body(samples) },
    ]));
    expect(metrics).not.toBeNull();
    expect(metrics!.sampleCount).toBe(samples.length);
  });

  test("clamps a data chunk that claims more bytes than the buffer holds", () => {
    const samples = tone(16_000, 0.2);
    const metrics = analyzeWavPcm16(buildWav([
      { id: "fmt ", body: fmtBody(16_000) },
      { id: "data", body: pcm16Body(samples), declaredSize: 999_999 },
    ]));
    expect(metrics).not.toBeNull();
    expect(metrics!.sampleCount).toBe(samples.length);
  });

  test("rejects non-PCM, truncated, and non-RIFF buffers", () => {
    expect(analyzeWavPcm16(Buffer.alloc(8))).toBeNull();
    expect(analyzeWavPcm16(Buffer.from("not a wav file at all"))).toBeNull();
    const float = buildWav([
      { id: "fmt ", body: fmtBody(16_000, 1, 3) },
      { id: "data", body: pcm16Body(tone(16_000, 0.2)) },
    ]);
    expect(analyzeWavPcm16(float)).toBeNull();
    const eightBit = buildWav([
      { id: "fmt ", body: fmtBody(16_000, 1, 1, 8) },
      { id: "data", body: pcm16Body(tone(16_000, 0.2)) },
    ]);
    expect(analyzeWavPcm16(eightBit)).toBeNull();
  });
});

describe("isWavSilent", () => {
  test("flags digital silence and tiny clips", () => {
    const silent = analyzeWavPcm16(buildWav([
      { id: "fmt ", body: fmtBody(16_000) },
      { id: "data", body: pcm16Body(new Int16Array(16_000)) },
    ]));
    expect(isWavSilent(silent)).toBe(true);

    const tooShort = analyzeWavPcm16(buildWav([
      { id: "fmt ", body: fmtBody(16_000) },
      { id: "data", body: pcm16Body(tone(16_000, 0.05)) },
    ]));
    expect(isWavSilent(tooShort)).toBe(true);
  });

  test("passes real speech-level audio and unknown metrics", () => {
    const loud = analyzeWavPcm16(buildWav([
      { id: "fmt ", body: fmtBody(16_000) },
      { id: "data", body: pcm16Body(tone(16_000, 1, 20_000)) },
    ]));
    expect(isWavSilent(loud)).toBe(false);
    expect(isWavSilent(null)).toBe(false);
  });
});

describe("isLikelyWhisperHallucination", () => {
  test("filters blank-audio markers and phantom short phrases", () => {
    expect(isLikelyWhisperHallucination("[BLANK_AUDIO]", 3)).toBe(true);
    expect(isLikelyWhisperHallucination("(silence)", 3)).toBe(true);
    expect(isLikelyWhisperHallucination("[NO SPEECH]", 3)).toBe(true);
    expect(isLikelyWhisperHallucination("   ", 3)).toBe(true);
    expect(isLikelyWhisperHallucination("Thank you.", 0.9)).toBe(true);
    expect(isLikelyWhisperHallucination("спасибо за просмотр", 1.2)).toBe(true);
  });

  test("keeps real content and same phrase on longer clips", () => {
    expect(isLikelyWhisperHallucination("Thank you for fixing the tests.", 2.4)).toBe(false);
    expect(isLikelyWhisperHallucination("Thanks.", 4.0)).toBe(false);
    expect(isLikelyWhisperHallucination("We should ship the release today.", 1.2)).toBe(false);
  });
});

test("MAX_VOICE_AUDIO_BYTES stays at the documented 25 MB cap", () => {
  expect(MAX_VOICE_AUDIO_BYTES).toBe(25 * 1024 * 1024);
});
