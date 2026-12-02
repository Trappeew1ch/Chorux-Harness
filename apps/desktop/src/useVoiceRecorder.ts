import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";

/**
 * Reusable voice dictation hook shared by Bot DMs and Bot Group rooms.
 * Uses local Hex when installed, falling back seamlessly to WebAudio + `/api/voice/transcribe`.
 */
export function useVoiceRecorder({
  language,
  onTranscript,
  onError,
}: {
  language?: string;
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const modeRef = useRef<"hex" | "webaudio" | null>(null);
  const mediaRef = useRef<{ recorder: MediaRecorder; chunks: Blob[]; stream: MediaStream } | null>(null);
  const onTranscriptRef = useRef(onTranscript);
  const onErrorRef = useRef(onError);
  onTranscriptRef.current = onTranscript;
  onErrorRef.current = onError;

  useEffect(() => {
    return () => {
      if (mediaRef.current) {
        try { mediaRef.current.recorder.stop(); } catch { /* ignore */ }
        mediaRef.current.stream.getTracks().forEach((t) => t.stop());
        mediaRef.current = null;
      }
    };
  }, []);

  const stop = useCallback(async () => {
    setRecording(false);
    setTranscribing(true);
    const mode = modeRef.current;
    modeRef.current = null;
    try {
      if (mode === "webaudio" && mediaRef.current) {
        const { recorder, chunks, stream } = mediaRef.current;
        mediaRef.current = null;
        const blob = await new Promise<Blob>((resolve) => {
          recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || "audio/webm" }));
          recorder.stop();
        });
        stream.getTracks().forEach((t) => t.stop());
        const res = await api.voiceTranscribe(blob, language || undefined);
        const text = (res.text ?? "").trim();
        if (text) onTranscriptRef.current(text);
        return;
      }
      const res = await api.voiceDictationStop(language || undefined);
      const text = (res.text ?? "").trim();
      if (text) onTranscriptRef.current(text);
    } catch (err) {
      onErrorRef.current(err instanceof Error ? err.message : "Voice transcription failed.");
    } finally {
      setTranscribing(false);
    }
  }, [language]);

  const start = useCallback(async () => {
    if (recording || transcribing) return;
    try {
      const status = await api.voiceStatus();
      if (status.installed) {
        if (!status.running) await api.voiceStart().catch(() => undefined);
        modeRef.current = "hex";
        await api.voiceDictationStart();
        setRecording(true);
        return;
      }
      if (
        status.fallbackAvailable
        && typeof navigator !== "undefined"
        && typeof navigator.mediaDevices?.getUserMedia === "function"
      ) {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const recorder = new MediaRecorder(stream);
        const chunks: Blob[] = [];
        recorder.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
        recorder.start();
        mediaRef.current = { recorder, chunks, stream };
        modeRef.current = "webaudio";
        setRecording(true);
        return;
      }
      onErrorRef.current("Configure voice dictation in Settings -> Voice or allow microphone access.");
    } catch (err) {
      modeRef.current = null;
      onErrorRef.current(err instanceof Error ? err.message : "Could not start voice dictation.");
    }
  }, [recording, transcribing]);

  const toggle = useCallback(async () => {
    if (recording) await stop();
    else await start();
  }, [recording, start, stop]);

  return { recording, transcribing, toggle, stop };
}
