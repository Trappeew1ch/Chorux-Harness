import { analyzeWavPcm16, isWavSilent } from "@chorux/core/voice-guard";
import { VoiceClauseChunker } from "./voice-clause-chunker";
import type { VoicePackClient, VoiceCueCategory } from "./voice-pack-client";
import type {
  VoiceClientEvent,
  VoiceConnectConfig,
  VoiceServerEvent,
  VoiceSessionAdapter,
} from "./dot-voice";

function wrapPcm16ToWav(pcm16: Buffer, sampleRate = 16000): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm16.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([header, pcm16]);
}

function detectLang(text: string): "ru" | "en" {
  return /[а-яА-ЯёЁ]{2,}/.test(text) ? "ru" : "en";
}

interface PendingAnnouncement {
  workRef: string;
  text: string;
  queuedAt: number;
}

export interface LocalLiveAdapterOptions {
  client: VoicePackClient;
  thinkingFillerDelayMs?: number;
  idleFlushDelayMs?: number;
  model?: string;
}

/**
 * Full-duplex Local Live Voice Adapter:
 * - Continuous mic capture (never drops frames during assistant speech)
 * - Streaming LLM (`LlmProvider.stream`) -> Russian-aware clause chunker -> streaming Qwen3-TTS MLX
 * - Monotonic generationId barge-in cancellation across Desktop, Bun, and Python sidecar
 * - Pre-baked matching-voice cues (thinking filler, tool transition, completion)
 * - True `when_idle` queue for background `#W` announcements (never interrupts user speech)
 */
export class LocalLiveAdapter implements VoiceSessionAdapter {
  readonly provider = "local-live" as const;
  readonly model: string;

  private readonly handlers = new Set<(event: VoiceServerEvent) => void>();
  private readonly client: VoicePackClient;
  private readonly thinkingFillerDelayMs: number;
  private readonly idleFlushDelayMs: number;

  private cfg?: VoiceConnectConfig;
  private closed = false;
  private audioChunks: Buffer[] = [];
  private generationId = 0;
  private activeAbort?: AbortController;
  private speaking = false;
  private thinkingTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private pendingAnnouncements: PendingAnnouncement[] = [];
  private history: Array<{ role: "user" | "assistant"; text: string }> = [];
  private activeSpokenText = "";
  private activeSpokenChars = 0;

  constructor(opts: LocalLiveAdapterOptions) {
    this.client = opts.client;
    this.thinkingFillerDelayMs = opts.thinkingFillerDelayMs ?? 140;
    this.idleFlushDelayMs = opts.idleFlushDelayMs ?? 700;
    this.model = opts.model ?? "qwen3-tts-mlx";
  }

  onEvent(handler: (event: VoiceServerEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  private emit(event: VoiceServerEvent): void {
    for (const h of this.handlers) h(event);
  }

  async connect(cfg: VoiceConnectConfig): Promise<void> {
    this.cfg = cfg;
    this.emit({ type: "call.state", state: "listening" });
    // Preload matching-voice cues asynchronously so connect never stalls.
    void this.client.getBackchannels().then((bank) => {
      if (!this.closed && bank) {
        this.emit({ type: "cues.ready", cues: bank });
      }
    });
  }

  private nextGeneration(): { gen: number; abort: AbortController } {
    this.cancelActiveGeneration(false);
    this.generationId += 1;
    const abort = new AbortController();
    this.activeAbort = abort;
    return { gen: this.generationId, abort };
  }

  private clearThinkingTimer(): void {
    if (this.thinkingTimer) {
      clearTimeout(this.thinkingTimer);
      this.thinkingTimer = undefined;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private cancelActiveGeneration(emitBargeIn: boolean, playedMs?: number): number {
    this.clearThinkingTimer();
    this.clearIdleTimer();
    const cancelledGen = this.generationId;
    const hadActive = Boolean(this.activeAbort && !this.activeAbort.signal.aborted);

    // Record partial audible prefix so next turn stays grounded on what user actually heard.
    if (this.activeSpokenText && hadActive) {
      const ratio = playedMs !== undefined ? Math.min(1, Math.max(0.1, playedMs / 2500)) : 0.6;
      const cutoff = Math.max(this.activeSpokenChars, Math.floor(this.activeSpokenText.length * ratio));
      const heard = this.activeSpokenText.slice(0, cutoff).trim();
      if (heard) {
        this.pushHistory("assistant", `${heard}… [перебито]`);
      }
      this.activeSpokenText = "";
      this.activeSpokenChars = 0;
    }

    if (this.activeAbort) {
      try { this.activeAbort.abort(); } catch { /* ignore */ }
      this.activeAbort = undefined;
    }
    this.speaking = false;

    if (cancelledGen > 0 && hadActive) {
      void this.client.cancel(cancelledGen);
    }
    if (emitBargeIn) {
      this.emit({ type: "barge_in", generationId: cancelledGen });
      if (!this.closed) this.emit({ type: "call.state", state: "listening" });
    }
    return cancelledGen;
  }

  private pushHistory(role: "user" | "assistant", text: string): void {
    const clean = text.trim();
    if (!clean) return;
    this.history.push({ role, text: clean.slice(0, 420) });
    if (this.history.length > 8) {
      this.history = this.history.slice(-8);
    }
  }

  private emitCue(category: VoiceCueCategory, gen: number, language: "ru" | "en"): void {
    if (this.closed || gen !== this.generationId) return;
    this.emit({ type: "cue.play", category, generationId: gen, language });
  }

  private scheduleIdleFlush(): void {
    this.clearIdleTimer();
    if (this.closed || this.pendingAnnouncements.length === 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.closed || this.speaking || this.activeAbort || this.pendingAnnouncements.length === 0) return;
      const next = this.pendingAnnouncements.shift();
      if (next) void this.speakAnnouncement(next.text);
    }, this.idleFlushDelayMs);
  }

  private async speakAnnouncement(text: string): Promise<void> {
    if (!this.cfg || this.closed) return;
    const clean = text.trim();
    if (!clean) return;
    const { gen, abort } = this.nextGeneration();
    const lang = detectLang(clean);

    this.emitCue("completion", gen, lang);
    this.emit({ type: "transcript", role: "assistant", text: clean, final: true });
    this.emit({ type: "call.state", state: "speaking" });
    this.speaking = true;
    this.activeSpokenText = clean;
    this.activeSpokenChars = 0;
    this.pushHistory("assistant", clean);

    try {
      await this.streamClauseToClient(clean, gen, lang, abort.signal);
      if (!this.closed && gen === this.generationId && !abort.signal.aborted) {
        this.emit({ type: "audio.done", generationId: gen });
      }
    } catch {
      if (!abort.signal.aborted && gen === this.generationId && !this.closed) {
        this.emit({ type: "tts.fallback", text: clean, lang });
      }
    } finally {
      if (gen === this.generationId) {
        this.speaking = false;
        this.activeAbort = undefined;
        this.activeSpokenText = "";
        if (!this.closed) this.emit({ type: "call.state", state: "listening" });
        this.scheduleIdleFlush();
      }
    }
  }

  private async streamClauseToClient(
    clause: string,
    gen: number,
    lang: "ru" | "en",
    signal: AbortSignal,
  ): Promise<boolean> {
    let sentAny = false;
    for await (const pcm of this.client.streamTtsClause({
      text: clause,
      generationId: gen,
      language: lang,
      frameMs: 40,
      signal,
    })) {
      if (this.closed || signal.aborted || gen !== this.generationId) return sentAny;
      if (!sentAny) {
        this.clearThinkingTimer();
        sentAny = true;
        this.speaking = true;
        this.emit({ type: "call.state", state: "speaking" });
      }
      this.emit({
        type: "audio.delta",
        pcm16Base64: pcm.toString("base64"),
        sampleRate: 24000,
        generationId: gen,
      });
    }
    this.activeSpokenChars += clause.length + 1;
    return sentAny;
  }

  private async handleUtterance(userText: string): Promise<void> {
    if (!this.cfg || this.closed) return;
    const clean = userText.trim();
    if (!clean) return;

    const { gen, abort } = this.nextGeneration();
    const lang = detectLang(clean);
    this.emit({ type: "transcript", role: "user", text: clean, final: true });
    this.emit({ type: "call.state", state: "thinking" });
    this.pushHistory("user", clean);

    // Predictive thinking filler: if real TTS audio hasn't started quickly, play a subtle matching cue.
    let fillerFired = false;
    this.thinkingTimer = setTimeout(() => {
      if (this.closed || abort.signal.aborted || gen !== this.generationId || this.speaking || fillerFired) return;
      fillerFired = true;
      this.emitCue("thinking", gen, lang);
    }, this.thinkingFillerDelayMs);

    const chunker = new VoiceClauseChunker();
    let fullAssistantText = "";
    let ttsQueue: Promise<void> = Promise.resolve();
    let anyAudioSent = false;
    let toolCallsCount = 0;
    let toolAckedText = "";

    const enqueueClause = (clause: string) => {
      const trimmed = clause.trim();
      if (!trimmed || abort.signal.aborted || gen !== this.generationId) return;
      const clauseLang = detectLang(trimmed);
      ttsQueue = ttsQueue.then(async () => {
        if (this.closed || abort.signal.aborted || gen !== this.generationId) return;
        try {
          const ok = await this.streamClauseToClient(trimmed, gen, clauseLang, abort.signal);
          if (ok) anyAudioSent = true;
        } catch {
          if (!abort.signal.aborted && gen === this.generationId && !this.closed) {
            this.clearThinkingTimer();
            this.emit({ type: "tts.fallback", text: trimmed, lang: clauseLang });
            anyAudioSent = true;
          }
        }
      });
    };

    try {
      if (this.cfg.streamTextTurn) {
        const recentHistory = this.history.slice(0, -1);
        for await (const ev of this.cfg.streamTextTurn(clean, abort.signal, recentHistory)) {
          if (this.closed || abort.signal.aborted || gen !== this.generationId) break;
          if (ev.type === "text_delta" && ev.text) {
            fullAssistantText += ev.text;
            this.activeSpokenText = fullAssistantText;
            this.emit({ type: "transcript", role: "assistant", text: ev.text, final: false });
            for (const clause of chunker.push(ev.text)) {
              enqueueClause(clause);
            }
          } else if (ev.type === "tool_call") {
            toolCallsCount += 1;
            this.clearThinkingTimer();
            this.emitCue("tool", gen, lang);
            this.emit({ type: "tool.event", name: ev.name, status: "running" });
            const res = await this.cfg.executeTool(ev.name, (ev.input ?? {}) as Record<string, unknown>);
            if (abort.signal.aborted || gen !== this.generationId) break;
            this.emit({
              type: "tool.event",
              name: ev.name,
              status: res.isError ? "error" : res.queued ? "queued" : "done",
              ...(res.workRef ? { workRef: res.workRef } : {}),
              summary: res.output.slice(0, 140),
            });
            if (!toolAckedText) {
              toolAckedText = res.workRef
                ? (lang === "ru"
                    ? `Поставил задачу в фон, продолжай — как будет готово, сообщу.`
                    : `Queued that in the background — keep going, I will let you know when it is ready.`)
                : (lang === "ru" ? "Сделал." : "Done.");
            }
          }
        }
        for (const tail of chunker.flush()) {
          enqueueClause(tail);
        }
        if (!fullAssistantText.trim() && toolCallsCount > 0 && toolAckedText && !abort.signal.aborted) {
          fullAssistantText = toolAckedText;
          this.activeSpokenText = fullAssistantText;
          enqueueClause(toolAckedText);
        }
      } else {
        const reply = this.cfg.runTextTurn
          ? await this.cfg.runTextTurn(clean)
          : `Принял: «${clean}».`;
        if (!abort.signal.aborted && gen === this.generationId) {
          fullAssistantText = reply.trim();
          this.activeSpokenText = fullAssistantText;
          for (const clause of chunker.push(fullAssistantText)) enqueueClause(clause);
          for (const tail of chunker.flush()) enqueueClause(tail);
        }
      }

      await ttsQueue;
      if (this.closed || abort.signal.aborted || gen !== this.generationId) return;

      const finalText = fullAssistantText.trim();
      if (finalText) {
        this.pushHistory("assistant", finalText);
        this.emit({ type: "transcript", role: "assistant", text: finalText, final: true });
      }
      if (anyAudioSent) {
        this.emit({ type: "audio.done", generationId: gen });
      }
    } catch (err) {
      if (!abort.signal.aborted && !this.closed && gen === this.generationId) {
        this.emit({ type: "error", message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (gen === this.generationId) {
        this.clearThinkingTimer();
        this.speaking = false;
        this.activeAbort = undefined;
        this.activeSpokenText = "";
        this.activeSpokenChars = 0;
        if (!this.closed) this.emit({ type: "call.state", state: "listening" });
        this.scheduleIdleFlush();
      }
    }
  }

  async send(event: VoiceClientEvent): Promise<void> {
    if (this.closed) return;

    if (event.type === "audio.append") {
      // Continuous duplex capture: NEVER drop frames while speaking/thinking.
      if (this.audioChunks.length >= 600) this.audioChunks.shift();
      this.audioChunks.push(Buffer.from(event.pcm16Base64, "base64"));
      return;
    }

    if (event.type === "audio.commit") {
      if (this.audioChunks.length === 0) return;
      const merged = Buffer.concat(this.audioChunks);
      this.audioChunks = [];
      const wav = wrapPcm16ToWav(merged, 16000);
      const metrics = analyzeWavPcm16(wav);
      if (isWavSilent(metrics)) return;

      // Prefer resident mlx-whisper sidecar; fall back to Chorux Hex/Whisper CLI.
      let text = "";
      const sidecarRes = await this.client.transcribePcm16(merged, 16000);
      if (sidecarRes) {
        text = sidecarRes.filtered ? "" : sidecarRes.text.trim();
      } else if (this.cfg?.transcribePcm16) {
        text = (await this.cfg.transcribePcm16(merged, 16000)).trim();
      }
      if (text) await this.handleUtterance(text);
      return;
    }

    if (event.type === "speech.transcript") {
      this.audioChunks = [];
      await this.handleUtterance(event.text);
      return;
    }

    if (event.type === "text.inject") {
      if (event.role === "system") {
        if (event.requestReply) await this.speakAnnouncement(event.text);
      } else if (event.requestReply) {
        await this.handleUtterance(event.text);
      } else {
        this.pushHistory("user", event.text);
        this.emit({ type: "transcript", role: "user", text: event.text, final: true });
      }
      return;
    }

    if (event.type === "tool.result") {
      if (event.scheduling === "silent") return;
      const msg = typeof event.output === "string"
        ? event.output
        : (event.output as { summary?: string })?.summary ?? JSON.stringify(event.output);
      if (!msg.trim()) return;
      if (event.scheduling === "interrupt") {
        await this.speakAnnouncement(msg);
      } else {
        // Real `when_idle` queue: deduplicate by workRef and flush at next quiet opening.
        this.pendingAnnouncements = this.pendingAnnouncements.filter((a) => a.workRef !== event.name);
        this.pendingAnnouncements.push({ workRef: event.name, text: msg, queuedAt: Date.now() });
        if (!this.speaking && !this.activeAbort) {
          this.scheduleIdleFlush();
        }
      }
      return;
    }

    if (event.type === "response.cancel") {
      this.cancelActiveGeneration(true, event.playedMs);
      return;
    }

    if (event.type === "session.close") {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.cancelActiveGeneration(false);
    this.audioChunks = [];
    this.pendingAnnouncements = [];
    this.emit({ type: "call.state", state: "ended" });
  }
}
