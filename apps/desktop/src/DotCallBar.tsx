import { useEffect, useRef, useState } from "react";
import { ChevronDown, Ear, Hand } from "lucide-react";
import type { BotAppearance } from "../../../packages/core/src/bot-identity";
import type { DotCallState, DotVoiceStatus, SkyDiveCallState, VoiceProviderId } from "./types";
import { IconCleanStar, IconCloseClean, IconMicClean, IconMicMuted, IconSkyDive } from "./ChoruxIcons";
import { VoicePackSetup } from "./VoicePackSetup";
import { classNames } from "./util";

interface Props {
  botName: string;
  appearance?: BotAppearance;
  callState: DotCallState;
  activeProvider: VoiceProviderId;
  selectedVoices?: Partial<Record<VoiceProviderId, string>>;
  status: DotVoiceStatus | null;
  muted: boolean;
  backchannelsEnabled?: boolean;
  micAvailable: boolean;
  elapsedSec: number;
  inputLevel: number;
  outputLevel: number;
  liveCaption: string;
  lastToolHint: string;
  skydive?: SkyDiveCallState;
  error?: string;
  onToggleMute: () => void;
  onToggleBackchannels?: () => void;
  onToggleSkyDive?: () => void;
  onStopSkyDive?: () => void;
  onInterrupt: () => void;
  onHangup: () => void;
  onSwitchProvider: (provider: VoiceProviderId) => void;
  onSelectVoice?: (provider: VoiceProviderId, voice: string) => void;
  onRefreshStatus?: () => void;
}

function fmtClock(totalSec: number): string {
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function stateLabel(state: DotCallState, muted: boolean, micAvailable: boolean): string {
  if (state === "connecting") return "Подключаю…";
  if (state === "error") return "Ошибка связи";
  if (state === "thinking") return "Думает…";
  if (state === "speaking") return "Говорит…";
  if (!micAvailable) return "Пиши в чат";
  if (muted) return "Микрофон выкл";
  return "Слушаю…";
}

function providerShortLabel(id: VoiceProviderId): string {
  if (id === "gemini-live") return "Gemini Live";
  if (id === "openai-realtime") return "OpenAI Live";
  if (id === "local-live") return "Local Live";
  return "Local";
}

/**
 * 60fps Volumetric Molten Fluid Liquid-Plasma Waves — WKWebView/Metal-safe:
 * - Zero Canvas2D `ctx.filter` (silently ignored in macOS Tauri WKWebView!)
 * - 3 stacked GPU-composited `<canvas>` layers blurred via CSS `filter: blur(...)`
 *   inside `clip-path: inset(0 round 999px)` for silky glow on WebKit AND Chromium
 * - 14px overscan on blurred layers keeps pill edges luminous with zero dark banding
 * - Electric cobalt -> azure -> ice-white when Dot speaks; silky pearl-white when listening
 */
function PlasmaWaveCanvas({
  callState,
  level,
  muted,
}: {
  callState: DotCallState;
  level: number;
  muted: boolean;
}) {
  const glowRef = useRef<HTMLCanvasElement>(null);
  const crestRef = useRef<HTMLCanvasElement>(null);
  const rimRef = useRef<HTMLCanvasElement>(null);
  const stateRef = useRef({ callState, level, muted });
  stateRef.current = { callState, level, muted };

  useEffect(() => {
    const glowCanvas = glowRef.current;
    const crestCanvas = crestRef.current;
    const rimCanvas = rimRef.current;
    if (!glowCanvas || !crestCanvas || !rimCanvas) return;
    const glowCtx = glowCanvas.getContext("2d");
    const crestCtx = crestCanvas.getContext("2d");
    const rimCtx = rimCanvas.getContext("2d");
    if (!glowCtx || !crestCtx || !rimCtx) return;

    const OVERSCAN = 14;
    let raf = 0;
    let time = 0;
    let smoothAmp = 0.16;
    let blueMix = stateRef.current.callState === "speaking" ? 1 : 0;

    const mix = (a: number, b: number, t: number) => Math.round(a + (b - a) * t);

    const traceWave = (
      ctx: CanvasRenderingContext2D,
      ox: number,
      oy: number,
      w: number,
      h: number,
      baseRise: number,
      ampScale: number,
      phase: number,
      freqA: number,
      freqB: number,
      freqC: number,
      extendBleed: boolean,
    ) => {
      const steps = 60;
      const startX = extendBleed ? 0 : ox;
      const endX = extendBleed ? w + ox * 2 : ox + w;
      const bottomY = extendBleed ? h + oy * 2 : oy + h;
      ctx.beginPath();
      ctx.moveTo(startX, bottomY);
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const x = startX + u * (endX - startX);
        const edgeDip = 0.72 + 0.28 * Math.sin(u * Math.PI);
        const h1 = Math.sin(u * Math.PI * freqA + phase);
        const h2 = Math.sin(u * Math.PI * freqB - phase * 1.32 + 1.4) * 0.55;
        const h3 = Math.cos(u * Math.PI * freqC + phase * 0.78 + 2.7) * 0.32;
        const wave = (h1 + h2 + h3) / 1.87;
        const rise = h * (baseRise + ampScale * (0.5 + 0.5 * wave) * edgeDip);
        ctx.lineTo(x, oy + h - rise);
      }
      ctx.lineTo(endX, bottomY);
      ctx.closePath();
    };

    const syncSize = (canvas: HTMLCanvasElement, cssW: number, cssH: number, dpr: number) => {
      const tw = Math.round(cssW * dpr);
      const th = Math.round(cssH * dpr);
      if (canvas.width !== tw || canvas.height !== th) {
        canvas.width = tw;
        canvas.height = th;
      }
    };

    const render = () => {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = rimCanvas.clientWidth || 580;
      const h = rimCanvas.clientHeight || 58;
      const ow = w + OVERSCAN * 2;
      const oh = h + OVERSCAN * 2;

      syncSize(glowCanvas, ow, oh, dpr);
      syncSize(crestCanvas, ow, oh, dpr);
      syncSize(rimCanvas, w, h, dpr);

      const { callState: st, level: rawLevel, muted: isMuted } = stateRef.current;
      const targetBlue =
        st === "speaking" ? 1 :
        st === "thinking" ? 0.45 :
        st === "connecting" ? 0.25 : 0;
      blueMix += (targetBlue - blueMix) * 0.06;

      const idleBase =
        st === "speaking" ? 0.48 :
        st === "thinking" ? 0.28 :
        st === "connecting" ? 0.20 :
        isMuted ? 0.09 : 0.19;
      const activeBoost = isMuted && st !== "speaking" ? 0 : Math.min(1, rawLevel * 1.55);
      smoothAmp += (Math.max(idleBase, activeBoost) - smoothAmp) * 0.14;
      time += 0.024 + smoothAmp * 0.036;

      // Color interpolation: pearl/silver-white (listening) <-> deep electric cobalt (speaking)
      const deepR = mix(178, 18, blueMix);
      const deepG = mix(196, 94, blueMix);
      const deepB = mix(220, 255, blueMix);

      const midR = mix(226, 74, blueMix);
      const midG = mix(234, 178, blueMix);
      const midB = mix(246, 255, blueMix);

      const coreTintR = mix(238, 195, blueMix);
      const coreTintG = mix(243, 232, blueMix);
      const coreTintB = mix(250, 255, blueMix);

      // Layer 1 (CSS blur 16px): Deep atmospheric swell + mid luminous liquid wave
      glowCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      glowCtx.clearRect(0, 0, ow, oh);
      glowCtx.save();
      glowCtx.globalCompositeOperation = "lighter";

      traceWave(glowCtx, OVERSCAN, OVERSCAN, w, h, 0.30, 0.26 + smoothAmp * 0.24, time * 0.9, 2.2, 4.1, 1.5, true);
      const grad1 = glowCtx.createLinearGradient(0, oh, 0, OVERSCAN + h * 0.10);
      grad1.addColorStop(0, `rgba(${deepR}, ${deepG}, ${deepB}, ${(0.72 + smoothAmp * 0.22).toFixed(3)})`);
      grad1.addColorStop(0.52, `rgba(${deepR}, ${deepG}, ${deepB}, ${(0.34 + smoothAmp * 0.18).toFixed(3)})`);
      grad1.addColorStop(1, "rgba(0, 0, 0, 0)");
      glowCtx.fillStyle = grad1;
      glowCtx.fill();

      traceWave(glowCtx, OVERSCAN, OVERSCAN, w, h, 0.17, 0.20 + smoothAmp * 0.18, time * 1.28 + 1.1, 3.0, 5.2, 2.1, true);
      const grad2 = glowCtx.createLinearGradient(0, oh, 0, OVERSCAN + h * 0.32);
      grad2.addColorStop(0, `rgba(${midR}, ${midG}, ${midB}, ${(0.70 + smoothAmp * 0.22).toFixed(3)})`);
      grad2.addColorStop(0.58, `rgba(${midR}, ${midG}, ${midB}, ${(0.26 + smoothAmp * 0.18).toFixed(3)})`);
      grad2.addColorStop(1, "rgba(0, 0, 0, 0)");
      glowCtx.fillStyle = grad2;
      glowCtx.fill();
      glowCtx.restore();

      // Layer 2 (CSS blur 6.5px, mix-blend-mode: screen): Creamy core wave crest + curved corner caustics
      crestCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      crestCtx.clearRect(0, 0, ow, oh);
      crestCtx.save();
      crestCtx.globalCompositeOperation = "lighter";

      const whiteCrestLift = 0.06 + 0.025 * blueMix;
      const whiteCrestAmp = 0.10 + smoothAmp * (0.11 + 0.03 * blueMix);
      traceWave(crestCtx, OVERSCAN, OVERSCAN, w, h, whiteCrestLift, whiteCrestAmp, time * 1.52 + 2.4, 2.6, 4.6, 3.3, true);
      const grad3 = crestCtx.createLinearGradient(0, oh, 0, OVERSCAN + h * 0.56);
      grad3.addColorStop(0, `rgba(255, 255, 255, ${(0.84 + smoothAmp * 0.14).toFixed(3)})`);
      grad3.addColorStop(0.45, `rgba(${coreTintR}, ${coreTintG}, ${coreTintB}, ${(0.42 + smoothAmp * 0.16).toFixed(3)})`);
      grad3.addColorStop(1, "rgba(255, 255, 255, 0)");
      crestCtx.fillStyle = grad3;
      crestCtx.fill();

      // Curved Liquid Glass pill-cap refraction caustics inside overscanned space
      const capR = h * 0.72;
      const drawCapGlow = (cx: number, cy: number) => {
        crestCtx.save();
        crestCtx.translate(cx, cy);
        crestCtx.scale(1.18, 0.62);
        const cg = crestCtx.createRadialGradient(0, 0, 2, 0, 0, capR);
        cg.addColorStop(0, `rgba(255, 255, 255, ${(0.48 + smoothAmp * 0.20).toFixed(3)})`);
        cg.addColorStop(0.42, `rgba(${midR}, ${midG}, ${midB}, ${(0.30 + smoothAmp * 0.18).toFixed(3)})`);
        cg.addColorStop(0.75, `rgba(${deepR}, ${deepG}, ${deepB}, ${(0.14 + smoothAmp * 0.10).toFixed(3)})`);
        cg.addColorStop(1, "rgba(0, 0, 0, 0)");
        crestCtx.fillStyle = cg;
        crestCtx.beginPath();
        crestCtx.arc(0, 0, capR, 0, Math.PI * 2);
        crestCtx.fill();
        crestCtx.restore();
      };
      drawCapGlow(OVERSCAN + h * 0.42, OVERSCAN + h * 0.90);
      drawCapGlow(OVERSCAN + w - h * 0.42, OVERSCAN + h * 0.90);
      crestCtx.restore();

      // Layer 3 (Sharp, unblurred): delicate 1.5px bottom Liquid Glass caustic specular hairline
      rimCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      rimCtx.clearRect(0, 0, w, h);
      const rim = rimCtx.createLinearGradient(0, h, w, h);
      rim.addColorStop(0, "rgba(255, 255, 255, 0.14)");
      rim.addColorStop(0.16, `rgba(${midR}, ${midG}, ${midB}, ${(0.54 + smoothAmp * 0.26).toFixed(3)})`);
      rim.addColorStop(0.5, `rgba(255, 255, 255, ${(0.76 + smoothAmp * 0.20).toFixed(3)})`);
      rim.addColorStop(0.84, `rgba(${midR}, ${midG}, ${midB}, ${(0.54 + smoothAmp * 0.26).toFixed(3)})`);
      rim.addColorStop(1, "rgba(255, 255, 255, 0.14)");
      rimCtx.fillStyle = rim;
      rimCtx.fillRect(0, h - 1.6, w, 1.6);

      raf = requestAnimationFrame(render);
    };

    raf = requestAnimationFrame(render);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div className="dot-call-plasma-clip" aria-hidden="true">
      <canvas ref={glowRef} className="dot-call-plasma-layer layer-glow" />
      <canvas ref={crestRef} className="dot-call-plasma-layer layer-crest" />
      <canvas ref={rimRef} className="dot-call-plasma-layer layer-rim" />
    </div>
  );
}

export function DotCallBar({
  botName,
  callState,
  activeProvider,
  selectedVoices,
  status,
  muted,
  backchannelsEnabled = true,
  micAvailable,
  elapsedSec,
  inputLevel,
  outputLevel,
  liveCaption,
  lastToolHint,
  skydive,
  error,
  onToggleMute,
  onToggleBackchannels,
  onToggleSkyDive,
  onStopSkyDive,
  onInterrupt,
  onHangup,
  onSwitchProvider,
  onSelectVoice,
  onRefreshStatus,
}: Props) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [setupOpen, setSetupOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (ev: PointerEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(ev.target as Node)) {
        setPickerOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setPickerOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

  const activeLevel = callState === "speaking" ? outputLevel : (muted ? 0 : inputLevel);
  const displayCaption = error || liveCaption || stateLabel(callState, muted, micAvailable);

  return (
    <>
      <div className="dot-call-dock-wrap">
        <div
          className={classNames("dot-call-capsule", `state-${callState}`)}
          role="region"
          aria-label={`Live call with ${botName}`}
        >
          <PlasmaWaveCanvas callState={callState} level={activeLevel} muted={muted} />
          <div className="dot-call-glass-sheen" aria-hidden="true" />

          <div className="dot-call-capsule-inner">
            <div className="dot-call-left-tools">
              <div className="dot-call-provider-wrap" ref={pickerRef}>
                <button
                  type="button"
                  className="dot-call-glass-btn provider"
                  onClick={() => setPickerOpen((v) => !v)}
                  title={`Движок и голос: ${providerShortLabel(activeProvider)}`}
                  aria-label="Choose voice provider and voice"
                  aria-expanded={pickerOpen}
                >
                  <IconCleanStar size={14} />
                  <ChevronDown size={10} />
                </button>
                {pickerOpen && status?.providers && (
                  <div className="dot-call-provider-menu" role="menu">
                    {status.providers.map((p) => {
                      const isOptIn = p.id === "local-live";
                      const chosenVoice = selectedVoices?.[p.id] ?? p.voices?.[0]?.id;
                      return (
                        <div key={p.id} className={classNames("dot-call-provider-block", isOptIn && "opt-in")}>
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={activeProvider === p.id}
                            disabled={!p.available && !isOptIn}
                            className={classNames("dot-call-provider-option", activeProvider === p.id && "selected")}
                            onClick={() => {
                              setPickerOpen(false);
                              if (isOptIn && !p.available) {
                                setSetupOpen(true);
                                return;
                              }
                              onSwitchProvider(p.id);
                            }}
                          >
                            <strong>{p.label}</strong>
                            <small>{p.hint}</small>
                          </button>
                          {p.available && p.voices && p.voices.length > 0 && onSelectVoice && (
                            <div className="dot-call-voice-chips" role="group" aria-label={`Voice for ${p.label}`}>
                              {p.voices.map((v) => (
                                <button
                                  key={v.id}
                                  type="button"
                                  className={classNames("dot-call-voice-chip", chosenVoice === v.id && "selected")}
                                  title={v.tone ? `${v.label} · ${v.tone}` : v.label}
                                  onClick={() => {
                                    onSelectVoice(p.id, v.id);
                                    setPickerOpen(false);
                                  }}
                                >
                                  {v.label}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {onToggleSkyDive && (
                <button
                  type="button"
                  className={classNames(
                    "dot-call-glass-btn",
                    "skydive-btn",
                    skydive?.enabled && "skydive-on",
                    skydive?.status === "paused_privacy" && "skydive-paused",
                  )}
                  onClick={() => onToggleSkyDive()}
                  title={
                    skydive?.enabled
                      ? (skydive.status === "paused_privacy"
                        ? `Glide на паузе (${skydive.frontmostApp ?? "личное окно"}) — нажми, чтобы выключить`
                        : "Glide активен: видит экран и действует по голосу — нажми, чтобы выключить")
                      : "Включить Glide (голосовое управление экраном)"
                  }
                  aria-label="Toggle Glide live screen control"
                  aria-pressed={Boolean(skydive?.enabled)}
                >
                  <IconSkyDive size={15} />
                </button>
              )}

              {activeProvider === "local-live" && onToggleBackchannels && (
                <button
                  type="button"
                  className={classNames("dot-call-glass-btn", backchannelsEnabled && "active")}
                  onClick={onToggleBackchannels}
                  title={backchannelsEnabled ? "Реакции («угу», «хм…») включены" : "Реакции выключены"}
                  aria-label="Toggle conversational reactions"
                  aria-pressed={backchannelsEnabled}
                >
                  <Ear size={14} />
                </button>
              )}
            </div>

            <div className="dot-call-center">
              <span className="dot-call-caption-main">{displayCaption}</span>
              <span className="dot-call-submeta">
                {callState === "connecting" ? providerShortLabel(activeProvider) : `${fmtClock(elapsedSec)} · ${providerShortLabel(activeProvider)}`}
                {skydive?.enabled ? (skydive.status === "paused_privacy" ? " · Glide пауза" : " · Glide") : ""}
                {lastToolHint ? ` · ${lastToolHint}` : ""}
              </span>
            </div>

            <div className="dot-call-right-tools">
              {skydive?.enabled && onStopSkyDive && (
                <button
                  type="button"
                  className="dot-call-glass-btn skydive-stop"
                  onClick={onStopSkyDive}
                  title="Остановить Glide сейчас"
                  aria-label="Stop Glide"
                >
                  <Hand size={14} />
                </button>
              )}
              {callState === "speaking" && !skydive?.enabled && (
                <button
                  type="button"
                  className="dot-call-glass-btn"
                  onClick={onInterrupt}
                  title="Перебить"
                  aria-label="Interrupt"
                >
                  <Hand size={14} />
                </button>
              )}

              <button
                type="button"
                className={classNames("dot-call-glass-btn", muted && "muted")}
                onClick={onToggleMute}
                title={muted ? "Включить микрофон" : "Выключить микрофон"}
                aria-label={muted ? "Unmute microphone" : "Mute microphone"}
                aria-pressed={muted}
              >
                {muted ? <IconMicMuted size={15} /> : <IconMicClean size={15} />}
              </button>

              <button
                type="button"
                className="dot-call-glass-btn hangup"
                onClick={onHangup}
                title="Завершить звонок (фоновые задачи продолжат работу)"
                aria-label="End call"
              >
                <IconCloseClean size={15} />
              </button>
            </div>
          </div>
        </div>
      </div>

      {setupOpen && (
        <VoicePackSetup
          initialStatus={status?.voicePack}
          onClose={() => setSetupOpen(false)}
          onConnect={() => onSwitchProvider("local-live")}
          onStatusChange={onRefreshStatus}
        />
      )}
    </>
  );
}
