export const MAX_VOICE_AUDIO_BYTES = 25 * 1024 * 1024;

export interface WavPcmMetrics {
  durationSec: number;
  rms: number;
  peak: number;
  sampleCount: number;
}

const RIFF_HEADER_BYTES = 12;

/**
 * Compute duration, RMS energy, and peak amplitude of a 16-bit PCM WAV buffer.
 *
 * Subchunks are walked order-independently: some encoders emit `data` before
 * `fmt `, add `LIST`/`JUNK`/`fact`, or pad odd-sized bodies. A malformed or
 * zero-sized chunk still advances the cursor so the loop always terminates.
 */
export function analyzeWavPcm16(buf: Buffer): WavPcmMetrics | null {
  if (buf.length < RIFF_HEADER_BYTES) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;

  let offset = RIFF_HEADER_BYTES;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const declaredSize = buf.readUInt32LE(offset + 4);
    const chunkSize = Number.isFinite(declaredSize) && declaredSize >= 0 ? declaredSize : 0;
    const bodyStart = offset + 8;
    const bodySize = Math.min(chunkSize, Math.max(0, buf.length - bodyStart));

    if (chunkId === "fmt " && bodySize >= 16) {
      audioFormat = buf.readUInt16LE(bodyStart);
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data" && dataStart < 0) {
      dataStart = bodyStart;
      dataSize = bodySize;
    }

    // Skip LIST/JUNK/fact/unknown chunks; keep scanning for `fmt ` even when
    // `data` came first. The pad byte keeps odd-sized bodies aligned.
    const next = bodyStart + chunkSize + (chunkSize % 2);
    offset = next > offset ? next : offset + 8;
  }

  if (audioFormat !== 1 || channels < 1 || sampleRate <= 0 || bitsPerSample !== 16 || dataStart < 0) {
    return null;
  }

  const totalSamples = Math.floor(dataSize / 2);
  if (totalSamples <= 0) {
    return { durationSec: 0, rms: 0, peak: 0, sampleCount: 0 };
  }

  let sumSq = 0;
  let peakAbs = 0;
  for (let i = 0; i < totalSamples; i++) {
    const sample = buf.readInt16LE(dataStart + i * 2);
    const norm = sample / 32768;
    const abs = Math.abs(norm);
    if (abs > peakAbs) peakAbs = abs;
    sumSq += norm * norm;
  }

  return {
    durationSec: totalSamples / (sampleRate * channels),
    rms: Math.sqrt(sumSq / totalSamples),
    peak: peakAbs,
    sampleCount: totalSamples,
  };
}

/** True when a decoded WAV clip has virtually no speech energy or duration. */
export function isWavSilent(metrics: WavPcmMetrics | null): boolean {
  if (!metrics) return false;
  if (metrics.sampleCount === 0 || metrics.durationSec < 0.15) return true;
  return metrics.rms < 0.004 && metrics.peak < 0.02;
}

const SHORT_HALLUCINATIONS = new Set([
  "thank you",
  "thank you.",
  "thanks",
  "thanks.",
  "thanks for watching",
  "thanks for watching.",
  "thank you for watching",
  "thank you for watching.",
  "you",
  "bye",
  "bye.",
  "спасибо",
  "спасибо.",
  "спасибо за просмотр",
  "спасибо за просмотр.",
  "субтитры сделал dimatorzok",
  "продолжение следует...",
]);

/** Filter non-speech Whisper artifacts like `[BLANK_AUDIO]` or phantom "Thank you." on <1.8s clips. */
export function isLikelyWhisperHallucination(text: string, durationSec?: number): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^[\[(]\s*(?:blank[_\s-]*audio|silence|no\s*speech|music|applause|laughter|inaudible)\s*[\])]$/i.test(trimmed)) {
    return true;
  }
  const normalized = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (durationSec !== undefined && durationSec < 1.8 && SHORT_HALLUCINATIONS.has(normalized)) {
    return true;
  }
  return false;
}
