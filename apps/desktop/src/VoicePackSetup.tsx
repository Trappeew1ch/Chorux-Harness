import { useEffect, useState } from "react";
import { Check, Loader2, Play, Square, Sparkles, X } from "lucide-react";
import { api } from "./api";
import type { VoicePackStatus } from "./types";

interface Props {
  initialStatus?: VoicePackStatus | null;
  onClose: () => void;
  onConnect: () => void;
  onStatusChange?: () => void;
}

export function VoicePackSetup({ initialStatus, onClose, onConnect, onStatusChange }: Props) {
  const [pack, setPack] = useState<VoicePackStatus | null>(initialStatus ?? null);
  const [busy, setBusy] = useState<"install" | "start" | "stop" | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const poll = async () => {
      try {
        const next = await api.dotVoicePackStatus();
        if (!alive) return;
        setPack(next);
        onStatusChange?.();
      } catch { /* ignore */ }
    };
    void poll();
    const timer = window.setInterval(() => {
      if (busy || pack?.state === "warming" || pack?.state === "installing" || pack?.state === "starting") {
        void poll();
      }
    }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [busy, onStatusChange, pack?.state]);

  const handleInstall = async () => {
    setBusy("install");
    setErr(null);
    try {
      const next = await api.dotVoicePackInstall();
      setPack(next);
      if (next.error) setErr(next.error);
      onStatusChange?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const handleStart = async () => {
    setBusy("start");
    setErr(null);
    try {
      const next = await api.dotVoicePackStart("dot-warm");
      setPack(next);
      if (next.error) setErr(next.error);
      onStatusChange?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const handleStop = async () => {
    setBusy("stop");
    setErr(null);
    try {
      const next = await api.dotVoicePackStop();
      setPack(next);
      onStatusChange?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const stateLabel = (() => {
    if (!pack) return "Проверяю…";
    if (pack.state === "ready") return "Готов к живому звонку";
    if (pack.state === "warming") return "Прогреваю модели на Apple Silicon…";
    if (pack.state === "installing") return "Устанавливаю зависимости…";
    if (pack.state === "starting") return "Запускаю локальный движок…";
    if (pack.state === "installed") return "Установлен · не запущен";
    if (pack.state === "error") return "Ошибка запуска";
    return "Не установлен (опционально)";
  })();

  const sizeGb = pack?.downloadSizeMb ? (pack.downloadSizeMb / 1000).toFixed(1) : "2.4";

  return (
    <div className="dot-vp-backdrop" role="dialog" aria-modal="true" aria-label="Local Live Voice Pack">
      <div className="dot-vp-card morph-enter">
        <div className="dot-vp-head">
          <div className="dot-vp-title">
            <Sparkles size={15} />
            <strong>Local Live Voice Pack</strong>
          </div>
          <button type="button" className="dot-call-icon-btn" onClick={onClose} aria-label="Закрыть">
            <X size={13} />
          </button>
        </div>

        <p className="dot-vp-status">{stateLabel}</p>

        <ul className="dot-vp-features">
          <li><Check size={13} /> Русский + English (Qwen3-TTS 0.6B MLX)</li>
          <li><Check size={13} /> Настоящее перебивание (full-duplex barge-in)</li>
          <li><Check size={13} /> Живые реакции: «угу», «ага», «эээ…», «хм…»</li>
          <li><Check size={13} /> Локальное распознавание и озвучка на Mac</li>
        </ul>

        <p className="dot-vp-privacy">
          Отдельный репозиторий <code>chorux-voice-pack</code> (~{sizeGb} ГБ моделей при первом запуске).
          Аудио остаётся на Mac; текст диалога уходит в выбранную LLM (например OpenCode Flash).
        </p>

        {(err || pack?.error) && (
          <p className="dot-vp-error">{err || pack?.error}</p>
        )}

        <div className="dot-vp-actions">
          {!pack?.installed && (
            <button type="button" className="dot-vp-primary" disabled={Boolean(busy)} onClick={handleInstall}>
              {busy === "install" ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
              Установить
            </button>
          )}
          {pack?.installed && !pack.running && (
            <button type="button" className="dot-vp-primary" disabled={Boolean(busy)} onClick={handleStart}>
              {busy === "start" ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
              Запустить
            </button>
          )}
          {pack?.running && (
            <>
              <button
                type="button"
                className="dot-vp-primary"
                disabled={!pack.ready}
                onClick={() => { onConnect(); onClose(); }}
              >
                {pack.ready ? <Play size={13} /> : <Loader2 size={13} className="spin" />}
                {pack.ready ? "Подключить звонок" : "Прогрев…"}
              </button>
              <button type="button" className="dot-vp-secondary" disabled={Boolean(busy)} onClick={handleStop}>
                <Square size={12} /> Стоп
              </button>
            </>
          )}
          <button type="button" className="dot-vp-secondary" onClick={onClose}>
            Закрыть
          </button>
        </div>
      </div>
    </div>
  );
}
