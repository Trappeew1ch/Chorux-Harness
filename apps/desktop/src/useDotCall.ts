import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { DotCallState, DotVoiceStatus, SkyDiveCallState, VoiceProviderId } from "./types";

interface SpeechRecLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

interface CueBankPayload {
  profile: string;
  speaker: string;
  sampleRate: number;
  cues: Record<string, Record<string, Array<{ id: string; text: string; durationMs: number; pcm16Base64: string }>>>;
}

const WORKLET_CODE = `
class ChoruxCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(320); // ~20ms at 16kHz equivalent batching
    this.offset = 0;
    this.ratio = sampleRate / 16000;
    this.phase = 0;
  }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input) return true;
    for (let i = 0; i < input.length; i++) {
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        this.buf[this.offset++] = input[i];
        if (this.offset >= this.buf.length) {
          this.port.postMessage(this.buf);
          this.buf = new Float32Array(320);
          this.offset = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("chorux-capture-processor", ChoruxCaptureProcessor);
`;

function float32ToPcm16Base64(input: Float32Array): { base64: string; rms: number } {
  let sum = 0;
  const int16 = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const v = input[i];
    sum += v * v;
    const s = Math.max(-1, Math.min(1, v));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const rms = Math.sqrt(sum / Math.max(1, input.length));
  const bytes = new Uint8Array(int16.buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return { base64: btoa(binary), rms };
}

function downsampleToPcm16Base64(input: Float32Array, fromRate: number, toRate = 16000): { base64: string; rms: number } {
  if (Math.abs(fromRate - toRate) < 10) return float32ToPcm16Base64(input);
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    out[i] = input[Math.min(input.length - 1, Math.floor(i * ratio))];
  }
  return float32ToPcm16Base64(out);
}

function pcm16Base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const samples = new Float32Array(Math.floor(bytes.byteLength / 2));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32768;
  }
  return samples;
}

export function useDotCall({
  scope = "dot",
  botId,
  sessionId,
  enabled,
  onCallEnded,
}: {
  scope?: "dot" | "harness";
  botId?: string;
  sessionId?: string;
  enabled: boolean;
  onCallEnded?: () => void;
}) {
  const targetReady = scope === "harness" ? Boolean(sessionId) : Boolean(botId);
  const onCallEndedRef = useRef(onCallEnded);
  onCallEndedRef.current = onCallEnded;
  const [status, setStatus] = useState<DotVoiceStatus | null>(null);
  const [callState, setCallState] = useState<DotCallState>("idle");
  const [activeProvider, setActiveProvider] = useState<VoiceProviderId>("local");
  const [selectedVoices, setSelectedVoices] = useState<Partial<Record<VoiceProviderId, string>>>(() => {
    const out: Partial<Record<VoiceProviderId, string>> = {
      "gemini-live": "Aoede",
      "openai-realtime": "alloy",
    };
    try {
      const g = localStorage.getItem("chorux:dot-voice:gemini-live");
      const o = localStorage.getItem("chorux:dot-voice:openai-realtime");
      if (g) out["gemini-live"] = g;
      if (o) out["openai-realtime"] = o;
    } catch { /* ignore */ }
    return out;
  });
  const selectedVoicesRef = useRef(selectedVoices);
  selectedVoicesRef.current = selectedVoices;
  const [muted, setMuted] = useState(false);
  const [backchannelsEnabled, setBackchannelsEnabled] = useState(true);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [inputLevel, setInputLevel] = useState(0);
  const [outputLevel, setOutputLevel] = useState(0);
  const [liveCaption, setLiveCaption] = useState("");
  const [lastToolHint, setLastToolHint] = useState("");
  const [skydiveState, setSkydiveState] = useState<SkyDiveCallState>({ enabled: false, status: "off" });
  const [error, setError] = useState<string>();
  const [micAvailable, setMicAvailable] = useState(true);

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const captureCtxRef = useRef<AudioContext | null>(null);
  const captureNodeRef = useRef<AudioNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const playCtxRef = useRef<AudioContext | null>(null);
  const masterGainRef = useRef<GainNode | null>(null);
  const cueGainRef = useRef<GainNode | null>(null);
  const nextPlayTimeRef = useRef(0);
  const playingSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const cueSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const cueBuffersRef = useRef<Map<string, AudioBuffer[]>>(new Map());
  const speechRecRef = useRef<SpeechRecLike | null>(null);

  const mutedRef = useRef(false);
  const backchannelsRef = useRef(true);
  const outputLevelRef = useRef(0);
  const tailHangoverUntilRef = useRef(0);
  const startedAtRef = useRef<number | null>(null);
  const callStateRef = useRef<DotCallState>("idle");
  const activeProviderRef = useRef<VoiceProviderId>("local");
  const activeGenRef = useRef<number>(0);
  const invalidatedGenRef = useRef<number>(-1);
  const activeRef = useRef(false);
  const toggleSkyDiveRef = useRef<(next?: boolean) => void>(() => {});
  const stopSkyDiveRef = useRef<() => void>(() => {});
  const endCallRef = useRef<() => void>(() => {});
  const lastUiSyncAtRef = useRef(0);

  // Full-duplex VAD, pre-speech ring buffer & listener backchannel state
  const preSpeechRef = useRef<string[]>([]);
  const inSpeechRef = useRef(false);
  const speechStartedAtRef = useRef(0);
  const speechFramesRef = useRef(0);
  const silenceSinceRef = useRef<number | null>(null);
  const bargeInFramesRef = useRef(0);
  const lastCueAtRef = useRef(0);
  const lastPauseCueIdRef = useRef(0);
  const pauseCounterRef = useRef(0);
  const activeUtteranceCuesRef = useRef(0);
  const turnPlayedStartRef = useRef(0);
  const endingAfterPlaybackRef = useRef(false);
  const serverAudioDoneRef = useRef(false);
  const hangupTimerRef = useRef<number | null>(null);

  mutedRef.current = muted;
  backchannelsRef.current = backchannelsEnabled;
  callStateRef.current = callState;
  activeProviderRef.current = activeProvider;

  const refreshStatus = useCallback(async () => {
    try {
      const next = await api.dotVoiceStatus();
      setStatus(next);
      return next;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refreshStatus();
  }, [enabled, refreshStatus]);

  useEffect(() => {
    if (callState === "idle" || callState === "error" || callState === "connecting") {
      if (callState !== "connecting") startedAtRef.current = null;
      return;
    }
    if (!startedAtRef.current) startedAtRef.current = Date.now();
    const timer = window.setInterval(() => {
      if (startedAtRef.current) {
        setElapsedSec(Math.floor((Date.now() - startedAtRef.current) / 1000));
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [callState]);

  const ensurePlayCtx = useCallback((sampleRate = 24000) => {
    const AudioCtx = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!playCtxRef.current) {
      const ctx = new AudioCtx({ sampleRate });
      const master = ctx.createGain();
      master.gain.value = 1;
      master.connect(ctx.destination);
      const cue = ctx.createGain();
      cue.gain.value = 1;
      cue.connect(ctx.destination);
      playCtxRef.current = ctx;
      masterGainRef.current = master;
      cueGainRef.current = cue;
    }
    if (playCtxRef.current.state === "suspended") {
      void playCtxRef.current.resume().catch(() => undefined);
    }
    return playCtxRef.current;
  }, []);

  const stopCue = useCallback((fadeMs = 8) => {
    const src = cueSourceRef.current;
    const ctx = playCtxRef.current;
    const gain = cueGainRef.current;
    cueSourceRef.current = null;
    if (!src) return;
    try {
      if (ctx && gain) {
        const t = ctx.currentTime;
        gain.gain.cancelScheduledValues(t);
        gain.gain.setValueAtTime(gain.gain.value, t);
        gain.gain.linearRampToValueAtTime(0, t + fadeMs / 1000);
        window.setTimeout(() => {
          try { src.stop(); } catch { /* ignore */ }
          if (gain && ctx) gain.gain.setValueAtTime(1, ctx.currentTime);
        }, fadeMs + 4);
      } else {
        src.stop();
      }
    } catch { /* ignore */ }
  }, []);

  const stopPlayback = useCallback((fadeMs = 8) => {
    stopCue(fadeMs);
    const ctx = playCtxRef.current;
    const master = masterGainRef.current;
    const sources = [...playingSourcesRef.current];
    playingSourcesRef.current.clear();
    nextPlayTimeRef.current = 0;
    outputLevelRef.current = 0;
    setOutputLevel(0);

    if (ctx && master && sources.length > 0 && fadeMs > 0) {
      const t = ctx.currentTime;
      master.gain.cancelScheduledValues(t);
      master.gain.setValueAtTime(master.gain.value, t);
      master.gain.linearRampToValueAtTime(0, t + fadeMs / 1000);
      window.setTimeout(() => {
        for (const s of sources) {
          try { s.stop(); } catch { /* ignore */ }
        }
        if (playCtxRef.current && masterGainRef.current) {
          masterGainRef.current.gain.setValueAtTime(1, playCtxRef.current.currentTime);
        }
      }, fadeMs + 4);
    } else {
      for (const s of sources) {
        try { s.stop(); } catch { /* ignore */ }
      }
    }

    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
    }
  }, [stopCue]);

  const preloadCues = useCallback((bank: CueBankPayload) => {
    const ctx = ensurePlayCtx(bank.sampleRate || 24000);
    if (!ctx) return;
    const map = new Map<string, AudioBuffer[]>();
    for (const [lang, cats] of Object.entries(bank.cues || {})) {
      for (const [cat, clips] of Object.entries(cats || {})) {
        const bufs: AudioBuffer[] = [];
        for (const clip of clips || []) {
          try {
            const samples = pcm16Base64ToFloat32(clip.pcm16Base64);
            if (samples.length === 0) continue;
            const buf = ctx.createBuffer(1, samples.length, bank.sampleRate || 24000);
            buf.getChannelData(0).set(samples);
            bufs.push(buf);
          } catch { /* skip malformed clip */ }
        }
        if (bufs.length > 0) map.set(`${lang}:${cat}`, bufs);
      }
    }
    cueBuffersRef.current = map;
  }, [ensurePlayCtx]);

  const playCue = useCallback((category: string, language = "ru", volume = 0.85) => {
    if (!backchannelsRef.current && (category === "listening" || category === "thinking")) return;
    const list = cueBuffersRef.current.get(`${language}:${category}`)
      ?? cueBuffersRef.current.get(`ru:${category}`)
      ?? cueBuffersRef.current.get(`en:${category}`);
    if (!list || list.length === 0) return;
    const ctx = ensurePlayCtx(24000);
    const cueGain = cueGainRef.current;
    if (!ctx || !cueGain) return;
    stopCue(6);
    const buf = list[Math.floor(Math.random() * list.length)];
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const t = ctx.currentTime;
    cueGain.gain.cancelScheduledValues(t);
    cueGain.gain.setValueAtTime(volume, t);
    src.connect(cueGain);
    cueSourceRef.current = src;
    lastCueAtRef.current = Date.now();
    src.onended = () => {
      if (cueSourceRef.current === src) cueSourceRef.current = null;
    };
    src.start(t);
  }, [ensurePlayCtx, stopCue]);

  const clearHangupTimer = useCallback(() => {
    if (hangupTimerRef.current !== null) {
      window.clearTimeout(hangupTimerRef.current);
      hangupTimerRef.current = null;
    }
  }, []);

  const cleanupMedia = useCallback(() => {
    clearHangupTimer();
    endingAfterPlaybackRef.current = false;
    serverAudioDoneRef.current = false;
    stopPlayback(0);
    try { speechRecRef.current?.stop(); } catch { /* ignore */ }
    speechRecRef.current = null;
    try { captureNodeRef.current?.disconnect(); } catch { /* ignore */ }
    captureNodeRef.current = null;
    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }
    if (captureCtxRef.current) {
      void captureCtxRef.current.close().catch(() => undefined);
      captureCtxRef.current = null;
    }
    if (playCtxRef.current) {
      void playCtxRef.current.close().catch(() => undefined);
      playCtxRef.current = null;
      masterGainRef.current = null;
      cueGainRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    preSpeechRef.current = [];
    inSpeechRef.current = false;
    speechFramesRef.current = 0;
    silenceSinceRef.current = null;
    bargeInFramesRef.current = 0;
    setInputLevel(0);
  }, [clearHangupTimer, stopPlayback]);

  const endCall = useCallback(() => {
    activeRef.current = false;
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "session.close" }));
        }
        ws.close();
      } catch { /* ignore */ }
    }
    cleanupMedia();
    setCallState("idle");
    setElapsedSec(0);
    setLiveCaption("");
    setLastToolHint("");
    setSkydiveState({ enabled: false, status: "off" });
    setError(undefined);
    setMuted(false);
    void refreshStatus();
    window.setTimeout(() => onCallEndedRef.current?.(), 180);
  }, [cleanupMedia, refreshStatus]);

  useEffect(() => () => {
    activeRef.current = false;
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
    cleanupMedia();
  }, [cleanupMedia]);

  const triggerLocalBargeIn = useCallback((ws: WebSocket) => {
    const gen = activeGenRef.current;
    if (gen > 0) invalidatedGenRef.current = gen;
    const playedMs = turnPlayedStartRef.current > 0 ? Math.max(0, Date.now() - turnPlayedStartRef.current) : undefined;
    stopPlayback(8);
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "response.cancel", generationId: gen, playedMs }));
    }
    setCallState("listening");
  }, [clearHangupTimer, stopPlayback]);

  const scheduleGracefulEnd = useCallback((delayMs = 280) => {
    clearHangupTimer();
    hangupTimerRef.current = window.setTimeout(() => {
      hangupTimerRef.current = null;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: "playback.drained" })); } catch { /* ignore */ }
      }
      endCall();
    }, delayMs);
  }, [clearHangupTimer, endCall]);

  const enqueuePcm = useCallback((base64: string, sampleRate: number, generationId?: number) => {
    if (generationId !== undefined && generationId <= invalidatedGenRef.current) return;
    if (generationId !== undefined && generationId !== activeGenRef.current) {
      activeGenRef.current = generationId;
      turnPlayedStartRef.current = Date.now();
    }
    try {
      const ctx = ensurePlayCtx(sampleRate);
      const master = masterGainRef.current;
      if (!ctx || !master) return;
      stopCue(6); // Cancel thinking filler as soon as real audio arrives.
      const samples = pcm16Base64ToFloat32(base64);
      if (samples.length === 0) return;

      let sum = 0;
      for (let i = 0; i < samples.length; i += 4) sum += samples[i] * samples[i];
      const level = Math.min(1, Math.sqrt(sum / Math.max(1, samples.length / 4)) * 3.8);
      outputLevelRef.current = level;
      setOutputLevel(level);

      const buffer = ctx.createBuffer(1, samples.length, sampleRate);
      buffer.getChannelData(0).set(samples);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(master);
      const t = ctx.currentTime;
      const startAt = Math.max(t + 0.015, nextPlayTimeRef.current);
      nextPlayTimeRef.current = startAt + buffer.duration;
      playingSourcesRef.current.add(src);
      src.onended = () => {
        playingSourcesRef.current.delete(src);
        if (playingSourcesRef.current.size === 0) {
          tailHangoverUntilRef.current = Date.now() + 180;
          outputLevelRef.current = 0;
          setOutputLevel(0);
          if (endingAfterPlaybackRef.current && serverAudioDoneRef.current) {
            scheduleGracefulEnd(280);
          }
        }
      };
      src.start(startAt);
    } catch { /* ignore playback errors */ }
  }, [ensurePlayCtx, scheduleGracefulEnd, stopCue]);

  const speakFallback = useCallback((text: string, lang?: string) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = lang || (/[а-яА-ЯёЁ]{2,}/.test(text) ? "ru-RU" : "en-US");
      utter.rate = 1.05;
      utter.onstart = () => { outputLevelRef.current = 0.6; setOutputLevel(0.6); };
      utter.onend = () => {
        tailHangoverUntilRef.current = Date.now() + 180;
        outputLevelRef.current = 0;
        setOutputLevel(0);
        if (endingAfterPlaybackRef.current) {
          scheduleGracefulEnd(200);
        }
      };
      utter.onerror = () => {
        outputLevelRef.current = 0;
        setOutputLevel(0);
        if (endingAfterPlaybackRef.current) {
          scheduleGracefulEnd(200);
        }
      };
      window.speechSynthesis.speak(utter);
    } catch { /* ignore */ }
  }, [scheduleGracefulEnd]);

  const handlePcmFrame = useCallback((ws: WebSocket, provider: VoiceProviderId, localSttAvailable: boolean, base64: string, rms: number) => {
    if (!activeRef.current || mutedRef.current || ws.readyState !== WebSocket.OPEN) {
      setInputLevel(0);
      return;
    }
    setInputLevel(Math.min(1, rms * 5.2));
    const isLocalLive = provider === "local-live";
    const isAssistantPlaying = playingSourcesRef.current.size > 0 || callStateRef.current === "speaking";

    // Render-reference echo gate + true near-end barge-in (2 consecutive ~20ms frames).
    if (isLocalLive && isAssistantPlaying) {
      const threshold = Math.max(0.042, outputLevelRef.current * 0.55);
      if (rms >= threshold) {
        bargeInFramesRef.current += 1;
        if (bargeInFramesRef.current >= 2) {
          bargeInFramesRef.current = 0;
          triggerLocalBargeIn(ws);
        }
      } else {
        bargeInFramesRef.current = 0;
        return;
      }
    } else {
      bargeInFramesRef.current = 0;
    }

    const inHangover = Date.now() < tailHangoverUntilRef.current;
    if (inHangover && rms < 0.055) return;

    if (provider !== "local" && !isLocalLive) {
      ws.send(JSON.stringify({ type: "audio.append", pcm16Base64: base64, sampleRate: 16000 }));
      return;
    }

    if (provider === "local" && !localSttAvailable) return;

    const nowMs = Date.now();
    const speechThresh = isLocalLive ? 0.022 : 0.025;
    const commitSilenceMs = isLocalLive ? 340 : 750;

    if (rms >= speechThresh) {
      // Flush 200ms rolling pre-speech buffer so initial syllables are never clipped.
      if (!inSpeechRef.current) {
        inSpeechRef.current = true;
        speechStartedAtRef.current = nowMs;
        activeUtteranceCuesRef.current = 0;
        for (const pre of preSpeechRef.current) {
          ws.send(JSON.stringify({ type: "audio.append", pcm16Base64: pre, sampleRate: 16000 }));
        }
        preSpeechRef.current = [];
        stopCue(6); // Subtle fade-out if user resumes during a listener cue.
      }
      speechFramesRef.current += 1;
      silenceSinceRef.current = null;
      ws.send(JSON.stringify({ type: "audio.append", pcm16Base64: base64, sampleRate: 16000 }));
    } else if (inSpeechRef.current) {
      ws.send(JSON.stringify({ type: "audio.append", pcm16Base64: base64, sampleRate: 16000 }));
      if (!silenceSinceRef.current) {
        silenceSinceRef.current = nowMs;
        pauseCounterRef.current += 1;
      }
      const silenceMs = nowMs - silenceSinceRef.current;
      const speechDurMs = silenceSinceRef.current - speechStartedAtRef.current;

      // Natural listener backchannel on long user turns (>2.5s) at a brief breath pause (280-450ms).
      if (
        isLocalLive
        && backchannelsRef.current
        && !isAssistantPlaying
        && !cueSourceRef.current
        && speechDurMs > 2500
        && silenceMs >= 280
        && silenceMs <= 450
        && activeUtteranceCuesRef.current < 2
        && nowMs - lastCueAtRef.current > 8000
        && lastPauseCueIdRef.current !== pauseCounterRef.current
      ) {
        lastPauseCueIdRef.current = pauseCounterRef.current;
        if (Math.random() < 0.38) {
          activeUtteranceCuesRef.current += 1;
          playCue("listening", "ru", 0.52);
        }
      }

      if (speechFramesRef.current >= 3 && silenceMs >= commitSilenceMs) {
        inSpeechRef.current = false;
        speechFramesRef.current = 0;
        silenceSinceRef.current = null;
        ws.send(JSON.stringify({ type: "audio.commit" }));
      }
    } else {
      // Keep ~200ms rolling pre-speech buffer (~10 x 20ms frames).
      preSpeechRef.current.push(base64);
      if (preSpeechRef.current.length > 10) preSpeechRef.current.shift();
    }
  }, [playCue, stopCue, triggerLocalBargeIn]);

  const startMicCapture = useCallback(async (ws: WebSocket, provider: VoiceProviderId, localSttAvailable: boolean) => {
    if (typeof navigator === "undefined" || typeof navigator.mediaDevices?.getUserMedia !== "function") {
      setMicAvailable(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (!activeRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      setMicAvailable(true);
      streamRef.current = stream;

      const SpeechCtor = (window as unknown as {
        SpeechRecognition?: new () => SpeechRecLike;
        webkitSpeechRecognition?: new () => SpeechRecLike;
      }).SpeechRecognition || (window as unknown as { webkitSpeechRecognition?: new () => SpeechRecLike }).webkitSpeechRecognition;

      if (provider === "local" && !localSttAvailable && SpeechCtor) {
        const rec = new SpeechCtor();
        rec.lang = "ru-RU";
        rec.continuous = true;
        rec.interimResults = true;
        rec.onresult = (ev) => {
          if (mutedRef.current || !activeRef.current) return;
          if (Date.now() < tailHangoverUntilRef.current) return;
          for (let i = ev.resultIndex; i < ev.results.length; i++) {
            const res = ev.results[i];
            const text = res[0]?.transcript?.trim();
            if (!text) continue;
            setLiveCaption(text);
            if (res.isFinal && ws.readyState === WebSocket.OPEN) {
              if (callStateRef.current === "speaking") stopPlayback(8);
              ws.send(JSON.stringify({ type: "speech.transcript", text }));
            }
          }
        };
        rec.onerror = () => { /* non-fatal */ };
        rec.onend = () => {
          if (activeRef.current && activeProviderRef.current === "local" && !mutedRef.current) {
            try { rec.start(); } catch { /* ignore */ }
          }
        };
        speechRecRef.current = rec;
        try { rec.start(); } catch { /* ignore */ }
      }

      const AudioCtx = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      captureCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);

      // Prefer low-latency AudioWorklet (20ms frames); fall back to ScriptProcessorNode if unavailable.
      if (ctx.audioWorklet && typeof Blob !== "undefined") {
        try {
          const url = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
          workletUrlRef.current = url;
          await ctx.audioWorklet.addModule(url);
          const node = new AudioWorkletNode(ctx, "chorux-capture-processor");
          node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
            const { base64, rms } = float32ToPcm16Base64(ev.data);
            handlePcmFrame(ws, provider, localSttAvailable, base64, rms);
          };
          source.connect(node);
          node.connect(ctx.destination);
          captureNodeRef.current = node;
          return;
        } catch {
          if (workletUrlRef.current) {
            URL.revokeObjectURL(workletUrlRef.current);
            workletUrlRef.current = null;
          }
        }
      }

      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (ev) => {
        const channel = ev.inputBuffer.getChannelData(0);
        const { base64, rms } = downsampleToPcm16Base64(channel, ctx.sampleRate, 16000);
        handlePcmFrame(ws, provider, localSttAvailable, base64, rms);
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      captureNodeRef.current = processor;
    } catch {
      setMicAvailable(false);
    }
  }, [handlePcmFrame, stopPlayback]);

  const startCall = useCallback(async (requestedProvider?: VoiceProviderId, overrideVoice?: string) => {
    if (!targetReady) return;
    endCall();
    activeRef.current = true;
    invalidatedGenRef.current = -1;
    activeGenRef.current = 0;
    startedAtRef.current = null;
    setError(undefined);
    setLiveCaption("");
    setLastToolHint("");
    setSkydiveState({ enabled: false, status: "off" });
    setElapsedSec(0);
    setCallState("connecting");

    const freshStatus = status ?? await refreshStatus();
    const chosen = requestedProvider ?? freshStatus?.defaultProvider ?? "local";
    setActiveProvider(chosen);

    const chosenVoice = overrideVoice ?? selectedVoicesRef.current[chosen];
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const qs = new URLSearchParams({ scope, provider: chosen });
    if (scope === "harness" && sessionId) qs.set("sessionId", sessionId);
    else if (botId) qs.set("botId", botId);
    if (chosenVoice && (chosen === "gemini-live" || chosen === "openai-realtime")) {
      qs.set("voice", chosenVoice);
    }
    const ws = new WebSocket(`${proto}//${window.location.host}/api/dot/call/ws?${qs.toString()}`);
    wsRef.current = ws;

    ws.onmessage = (msg) => {
      if (!activeRef.current) return;
      try {
        const ev = JSON.parse(String(msg.data)) as {
          type?: string;
          provider?: VoiceProviderId;
          localStt?: boolean;
          state?: DotCallState | "ended" | SkyDiveCallState;
          detail?: string;
          pcm16Base64?: string;
          sampleRate?: number;
          generationId?: number;
          cues?: CueBankPayload;
          category?: string;
          language?: string;
          role?: "user" | "assistant";
          text?: string;
          lang?: string;
          name?: string;
          workRef?: string;
          status?: string;
          summary?: string;
          message?: string;
        };
        if (ev.type === "call.ready") {
          const prov = ev.provider ?? chosen;
          startedAtRef.current = Date.now();
          setElapsedSec(0);
          setActiveProvider(prov);
          setCallState("listening");
          void startMicCapture(ws, prov, Boolean(ev.localStt));
        } else if (ev.type === "skydive.state" && ev.state && typeof ev.state === "object") {
          const sd = ev.state as SkyDiveCallState;
          setSkydiveState(sd);
          if (sd.lastAction && sd.enabled) {
            setLastToolHint(sd.lastActionMs ? `${sd.lastAction} · ${sd.lastActionMs} мс` : sd.lastAction);
          } else if (sd.status === "paused_privacy") {
            setLastToolHint("Пауза · личное окно");
          } else if (sd.status === "stopped") {
            setLastToolHint("Glide остановлен");
          }
        } else if (ev.type === "cues.ready" && ev.cues) {
          preloadCues(ev.cues);
        } else if (ev.type === "cue.play" && ev.category) {
          if (ev.generationId !== undefined && ev.generationId <= invalidatedGenRef.current) return;
          playCue(ev.category, ev.language ?? "ru", ev.category === "thinking" ? 0.72 : 0.85);
        } else if (ev.type === "call.ending") {
          endingAfterPlaybackRef.current = true;
          setLastToolHint("Завершаю звонок…");
          if (playingSourcesRef.current.size === 0) {
            scheduleGracefulEnd(1600);
          }
        } else if (ev.type === "call.remote_action") {
          const action = (ev as { action?: string }).action;
          if (action === "toggleMute") setMuted((prev) => !prev);
          else if (action === "toggleGlide") toggleSkyDiveRef.current();
          else if (action === "stopGlide") stopSkyDiveRef.current();
          else if (action === "hangup") endCallRef.current();
        } else if (ev.type === "call.state") {
          if (ev.state === "ended") {
            endCall();
          } else if (typeof ev.state === "string") {
            setCallState(ev.state);
            if (ev.detail) setError(ev.detail);
          }
        } else if (ev.type === "audio.delta" && ev.pcm16Base64) {
          if (endingAfterPlaybackRef.current) clearHangupTimer();
          serverAudioDoneRef.current = false;
          enqueuePcm(ev.pcm16Base64, ev.sampleRate ?? 24000, ev.generationId);
        } else if (ev.type === "audio.done") {
          serverAudioDoneRef.current = true;
          if (endingAfterPlaybackRef.current && playingSourcesRef.current.size === 0) {
            scheduleGracefulEnd(280);
          }
        } else if (ev.type === "tts.fallback" && ev.text) {
          speakFallback(ev.text, ev.lang);
        } else if (ev.type === "barge_in") {
          if (ev.generationId !== undefined) invalidatedGenRef.current = Math.max(invalidatedGenRef.current, ev.generationId);
          stopPlayback(8);
        } else if (ev.type === "transcript" && ev.text) {
          setLiveCaption(ev.text.slice(0, 140));
        } else if (ev.type === "tool.event") {
          if (ev.name === "SpawnBackgroundWork" || ev.name === "DelegateWork") {
            setLastToolHint("Задача запущена");
          } else if (ev.name === "RunChoruxTask") {
            setLastToolHint("Правка запущена");
          } else if (ev.name === "SendChatMessage") {
            setLastToolHint("Отправлено в чат");
          } else if (ev.name === "GlideInstant" || ev.name === "SkyDiveInstant") {
            setLastToolHint(ev.summary ? `Glide · ${ev.summary}` : "Glide · готово");
          } else if (ev.name === "GlideRunGoal") {
            setLastToolHint(ev.summary ? `Glide · ${ev.summary}` : "Glide · выполняю");
          } else if (ev.name === "GlideAct" || ev.name === "SkyDiveAct") {
            setLastToolHint(ev.summary ? `Glide · ${ev.summary}` : "Glide · действие");
          } else if (ev.name === "GlideInspect" || ev.name === "SkyDiveInspect") {
            setLastToolHint("Смотрю экран");
          } else if (ev.name === "GlideStop" || ev.name === "SkyDiveStop") {
            setLastToolHint("Glide остановлен");
          } else if (ev.name === "GlideSendScreenshot") {
            setLastToolHint("Скриншот в чате");
          } else if (ev.name === "NavigateChoruxUI") {
            setLastToolHint("Переключаю раздел");
          } else if (ev.name === "SendToDot") {
            setLastToolHint("Передал Dot");
          } else if (ev.name === "ListChoruxSessions") {
            setLastToolHint("Смотрю сессии");
          } else if (ev.name === "ListBots") {
            setLastToolHint("Проверяю команду");
          } else if (ev.name === "GetBudgetStatus") {
            setLastToolHint("Проверяю расходы");
          } else if (ev.name === "CancelWork") {
            setLastToolHint("Отменяю задачу");
          } else if (ev.name === "CheckWorkspaceStatus") {
            setLastToolHint("Проверяю статус");
          } else if (ev.name === "StopChoruxRun") {
            setLastToolHint("Останавливаю запуск");
          } else if (ev.name === "EndCall") {
            setLastToolHint("Завершаю звонок…");
          }
        } else if (ev.type === "error" && ev.message) {
          setError(ev.message);
        }
      } catch { /* ignore malformed frame */ }
    };

    ws.onerror = () => {
      if (!activeRef.current) return;
      setError("Не удалось подключиться к голосовому каналу.");
      setCallState("error");
    };

    ws.onclose = () => {
      if (wsRef.current === ws && activeRef.current) {
        activeRef.current = false;
        cleanupMedia();
        setCallState("idle");
      }
    };
  }, [botId, cleanupMedia, clearHangupTimer, endCall, enqueuePcm, playCue, preloadCues, refreshStatus, scheduleGracefulEnd, scope, sessionId, speakFallback, startMicCapture, status, stopPlayback, targetReady]);

  const toggleMute = useCallback(() => {
    setMuted((prev) => !prev);
  }, []);

  const toggleBackchannels = useCallback(() => {
    setBackchannelsEnabled((prev) => !prev);
  }, []);

  const toggleSkyDive = useCallback((next?: boolean) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const enabledNext = typeof next === "boolean" ? next : !skydiveState.enabled;
    ws.send(JSON.stringify({ type: "skydive.toggle", enabled: enabledNext }));
  }, [skydiveState.enabled]);

  const stopSkyDive = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "skydive.stop", reason: "user_button" }));
  }, []);

  toggleSkyDiveRef.current = toggleSkyDive;
  stopSkyDiveRef.current = stopSkyDive;
  endCallRef.current = endCall;

  // Keep the floating macOS call pill in sync with mute, callState, timer, and audio level.
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || callState === "idle") return;
    try {
      lastUiSyncAtRef.current = Date.now();
      ws.send(JSON.stringify({
        type: "call.ui_sync",
        muted,
        callState,
        elapsedSec,
        level: callState === "speaking" ? outputLevel : (muted ? 0 : inputLevel),
      }));
    } catch { /* ignore */ }
  }, [callState, muted]);

  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || callState === "idle") return;
    const t = Date.now();
    if (t - lastUiSyncAtRef.current < 350) return;
    lastUiSyncAtRef.current = t;
    try {
      ws.send(JSON.stringify({
        type: "call.ui_sync",
        muted,
        callState,
        elapsedSec,
        level: callState === "speaking" ? outputLevel : (muted ? 0 : inputLevel),
      }));
    } catch { /* ignore */ }
  }, [callState, elapsedSec, inputLevel, muted, outputLevel]);

  const interrupt = useCallback(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      triggerLocalBargeIn(ws);
    } else {
      stopPlayback(8);
      if (callStateRef.current === "speaking") setCallState("listening");
    }
  }, [stopPlayback, triggerLocalBargeIn]);

  const injectText = useCallback((text: string, requestReply = true) => {
    const clean = text.trim();
    if (!clean) return false;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "text.inject", text: clean, role: "user", requestReply }));
      return true;
    }
    return false;
  }, []);

  const switchProvider = useCallback((next: VoiceProviderId) => {
    if (next === activeProvider && callState !== "idle") return;
    void startCall(next);
  }, [activeProvider, callState, startCall]);

  const selectVoice = useCallback((provider: VoiceProviderId, voice: string) => {
    setSelectedVoices((prev) => ({ ...prev, [provider]: voice }));
    try { localStorage.setItem(`chorux:dot-voice:${provider}`, voice); } catch { /* ignore */ }
    if (callStateRef.current !== "idle" && callStateRef.current !== "error") {
      void startCall(provider, voice);
    }
  }, [startCall]);

  return {
    status,
    callState,
    isActive: callState !== "idle" && callState !== "error",
    activeProvider,
    selectedVoices,
    muted,
    backchannelsEnabled,
    micAvailable,
    elapsedSec,
    inputLevel,
    outputLevel,
    liveCaption,
    lastToolHint,
    skydiveState,
    error,
    startCall,
    endCall,
    toggleMute,
    toggleBackchannels,
    toggleSkyDive,
    stopSkyDive,
    interrupt,
    injectText,
    switchProvider,
    selectVoice,
    refreshStatus,
  };
}
