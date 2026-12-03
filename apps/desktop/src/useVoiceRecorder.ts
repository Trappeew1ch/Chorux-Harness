import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { startWebAudioRecorder, type WebAudioRecorderHandle } from "./voice-vad";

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
  const mediaRef = useRef<WebAudioRecorderHandle | null>(null);
  const onTranscriptRef = useRef(onTranscript);
  const onErrorRef = useRef(onError);
  onTranscriptRef.current = onTranscript;
  onErrorRef.current = onError;

  useEffect(() => {
    return () => {
      mediaRef.current?.abort();
      mediaRef.current = null;
    };
  }, []);

  const stop = useCallback(async () => {
    setRecording(false);
    setTranscribing(true);
    const mode = modeRef.current;
    modeRef.current = null;
    try {
      if (mode === "webaudio" && mediaRef.current) {
        const handle = mediaRef.current;
        mediaRef.current = null;
        const { blob, hadSpeech } = await handle.stop();
        if (!hadSpeech) return;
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
        mediaRef.current = startWebAudioRecorder(stream);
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
