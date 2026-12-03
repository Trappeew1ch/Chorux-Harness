export interface RecordedAudioResult {
  blob: Blob;
  durationMs: number;
  hadSpeech: boolean;
}

export interface WebAudioRecorderHandle {
  stop: () => Promise<RecordedAudioResult>;
  abort: () => void;
}

/**
 * Record microphone audio via MediaRecorder while tracking WebAudio RMS energy
 * so pure silence can be skipped client-side without triggering phantom Whisper output.
 */
export function startWebAudioRecorder(stream: MediaStream): WebAudioRecorderHandle {
  const recorder = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data.size > 0) chunks.push(ev.data);
  };

  let ctx: AudioContext | null = null;
  let sampler: number | null = null;
  let peakRms = 0;
  let speechFrames = 0;
  let monitorFailed = false;

  try {
    const AudioCtx = typeof window !== "undefined"
      ? (window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
    if (AudioCtx) {
      ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      sampler = window.setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const rms = Math.sqrt(sum / buf.length);
        if (rms > peakRms) peakRms = rms;
        if (rms >= 0.012) speechFrames++;
      }, 60);
    } else {
      monitorFailed = true;
    }
  } catch {
    monitorFailed = true;
  }

  const startedAt = Date.now();
  recorder.start();

  const cleanup = () => {
    if (sampler !== null) {
      window.clearInterval(sampler);
      sampler = null;
    }
    if (ctx) {
      void ctx.close().catch(() => undefined);
      ctx = null;
    }
    stream.getTracks().forEach((t) => t.stop());
  };

  return {
    stop: () => new Promise<RecordedAudioResult>((resolve) => {
      const finish = () => {
        const durationMs = Date.now() - startedAt;
        const hadSpeech = monitorFailed || (durationMs >= 180 && (speechFrames > 0 || peakRms >= 0.015));
        const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        cleanup();
        resolve({ blob, durationMs, hadSpeech });
      };
      if (recorder.state === "inactive") {
        finish();
        return;
      }
      recorder.onstop = finish;
      recorder.stop();
    }),
    abort: () => {
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch { /* ignore */ }
      cleanup();
    },
  };
}
