import { spawn, type ChildProcess } from "node:child_process";
import { platform as osPlatform } from "node:os";
import type {
  LocalVoiceTranscriber,
  NativeAudioCapture,
  PcmAudioChunk,
  VoiceDevice,
  VoiceInputMode,
  VoiceInputPlatform,
  VoiceInputProvider,
  VoiceProviderHealth,
  VoiceTranscript,
} from "./voice.ts";
import {
  createAudioDiagnosticsMonitor,
  type AudioDiagnosticsSnapshot,
} from "./audio-diagnostics.ts";

export interface NativeVoiceProviderOptions {
  platform?: Exclude<VoiceInputPlatform, "browser_preview">;
  capture: NativeAudioCapture;
  transcriber: LocalVoiceTranscriber;
  vad?: VoiceActivityDetector;
  /** Trailing silence that closes one spoken phrase. Default: 400 ms. */
  silenceHoldMs?: number;
  /** Hard cap for one utterance. Longer speech is split at this limit. Default: 8000 ms. */
  maxUtteranceMs?: number;
  /** Optional timing log hook for the silence hold and transcription stages. */
  onTiming?: (message: string) => void;
}

export interface VoiceActivityDetector {
  isSpeech(chunk: PcmAudioChunk): boolean;
}

export interface ProcessAudioCaptureOptions {
  platform?: Exclude<VoiceInputPlatform, "browser_preview">;
  command?: string;
  args?: string[];
  sampleRate?: number;
  channels?: number;
  deviceLister?: () => Promise<VoiceDevice[]>;
}

export function createNativeVoiceProvider(options: NativeVoiceProviderOptions): VoiceInputProvider {
  const platform = options.platform ?? options.capture.platform;
  const capabilities = {
    platform,
    localTranscription: true,
    voiceActivityDetection: Boolean(options.vad),
    wakeWord: false,
    deviceSelection: true,
    continuousListening: true,
    pushToTalk: true,
  } as const;
  const transcripts = new Set<(transcript: VoiceTranscript) => void>();
  const healthListeners = new Set<(health: VoiceProviderHealth) => void>();
  const errorListeners = new Set<(message: string) => void>();
  const diagnostics = createAudioDiagnosticsMonitor();
  const diagnosticsListeners = new Set<(snapshot: AudioDiagnosticsSnapshot) => void>();
  let providerHealth: VoiceProviderHealth = {
    state: "idle",
    permission: "unknown",
    message: "Native microphone provider is idle. No audio is captured or retained.",
  };
  let mode: VoiceInputMode | undefined;
  let selectedDevice: string | undefined;
  let stopping = false;
  const silenceHoldMs = Math.max(1, options.silenceHoldMs ?? 400);
  const maxUtteranceMs = Math.max(1, options.maxUtteranceMs ?? 8_000);
  const pendingUtterances: PcmAudioChunk[] = [];
  let utteranceChunks: PcmAudioChunk[] = [];
  let utteranceMs = 0;
  let silenceTailMs = 0;
  let lastSpeechEndedAt = 0;
  let drainingUtterances = false;

  function setHealth(next: VoiceProviderHealth): void {
    providerHealth = next;
    for (const listener of healthListeners) listener(next);
  }

  function fail(error: unknown, state: VoiceProviderHealth["state"] = "error"): void {
    const message = error instanceof Error ? error.message : String(error);
    setHealth({ ...providerHealth, state, message });
    for (const listener of errorListeners) listener(message);
  }

  function listeningMessage(activeMode: VoiceInputMode): string {
    return activeMode === "continuous"
      ? "Booth listening is active. Stop is always available; raw audio is not stored."
      : "Push-to-talk microphone is active.";
  }

  function chunkDurationMs(chunk: PcmAudioChunk): number {
    const bytesPerSample = 2 * Math.max(1, chunk.channels);
    return (chunk.data.byteLength / bytesPerSample / Math.max(1, chunk.sampleRate)) * 1000;
  }

  function resetUtterance(): void {
    utteranceChunks = [];
    utteranceMs = 0;
    silenceTailMs = 0;
    lastSpeechEndedAt = 0;
  }

  function finalizeUtterance(reason: "silence" | "max"): void {
    if (utteranceChunks.length === 0) return;
    if (reason === "silence" && lastSpeechEndedAt > 0) {
      options.onTiming?.(
        `silence hold: phrase closed ${Date.now() - lastSpeechEndedAt} ms after speech end (hold limit ${silenceHoldMs} ms)`,
      );
    }
    const first = utteranceChunks[0]!;
    const totalBytes = utteranceChunks.reduce((sum, chunk) => sum + chunk.data.byteLength, 0);
    const data = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of utteranceChunks) {
      data.set(chunk.data, offset);
      offset += chunk.data.byteLength;
    }
    const utterance: PcmAudioChunk = {
      data,
      sampleRate: first.sampleRate,
      channels: first.channels,
      timestamp: first.timestamp,
    };
    resetUtterance();
    if (pendingUtterances.length >= 4) pendingUtterances.shift();
    pendingUtterances.push(utterance);
    void drainUtterances();
  }

  async function drainUtterances(): Promise<void> {
    if (drainingUtterances) return;
    drainingUtterances = true;
    try {
      while (pendingUtterances.length > 0 && !stopping && mode) {
        const utterance = pendingUtterances.shift()!;
        await transcribeUtterance(utterance, mode);
      }
    } finally {
      drainingUtterances = false;
    }
  }

  async function transcribeUtterance(
    chunk: PcmAudioChunk,
    activeMode: VoiceInputMode,
  ): Promise<void> {
    const startedAt = Date.now();
    try {
      const transcript = await options.transcriber.transcribe(chunk, activeMode);
      const processingMs = Date.now() - startedAt;
      options.onTiming?.(`transcription: ${processingMs} ms`);
      const snapshot = diagnostics.record({
        timestamp: chunk.timestamp,
        sampleRate: chunk.sampleRate,
        channels: chunk.channels,
        bufferBytes: chunk.data.byteLength,
        capturedAt: Date.now(),
        processingMs,
      });
      for (const listener of diagnosticsListeners) listener(snapshot);
      setHealth({ ...providerHealth, audioDiagnostics: snapshot });
      if (stopping) return;
      if (!transcript || !transcript.text.trim()) {
        setHealth({ ...providerHealth, state: "listening", message: listeningMessage(activeMode) });
        return;
      }
      const next = {
        ...transcript,
        text: transcript.text.trim(),
        source: "native" as const,
        timestamp: transcript.timestamp || Date.now(),
      };
      setHealth({
        ...providerHealth,
        state: "listening",
        message: listeningMessage(activeMode),
        lastTranscriptAt: next.timestamp,
      });
      for (const listener of transcripts) listener(next);
    } catch (error) {
      // A failed recognition must not stop the microphone. Keep listening and
      // let the host clear its error when a later utterance succeeds.
      fail(error, mode ? "listening" : providerHealth.state);
    }
  }

  function processChunk(chunk: PcmAudioChunk): void {
    if (stopping || !mode) return;
    const durationMs = chunkDurationMs(chunk);
    const speech = !options.vad || options.vad.isSpeech(chunk);
    if (speech) {
      utteranceChunks.push(chunk);
      utteranceMs += durationMs;
      silenceTailMs = 0;
      lastSpeechEndedAt = chunk.timestamp + durationMs;
    } else if (utteranceChunks.length > 0) {
      utteranceChunks.push(chunk);
      utteranceMs += durationMs;
      silenceTailMs += durationMs;
    } else {
      return;
    }
    if (silenceTailMs >= silenceHoldMs) {
      finalizeUtterance("silence");
    } else if (utteranceMs >= maxUtteranceMs) {
      finalizeUtterance("max");
    }
  }

  return {
    id: `native-${platform}-booth-mic`,
    capabilities,
    health: () => providerHealth,
    listDevices: () => options.capture.listDevices(),
    selectDevice: async (deviceId) => {
      const devices = await options.capture.listDevices();
      const device = devices.find((candidate) => candidate.id === deviceId && candidate.available);
      if (!device) throw new Error(`Microphone device is not available: ${deviceId}`);
      selectedDevice = device.id;
      setHealth({
        ...providerHealth,
        deviceId: device.id,
        state: "ready",
        message: `Microphone selected: ${device.label}.`,
      });
    },
    start: async (nextMode) => {
      if (providerHealth.state === "listening") return;
      mode = nextMode;
      stopping = false;
      setHealth({
        ...providerHealth,
        state: "requesting_permission",
        message: "Requesting native microphone permission…",
      });
      try {
        resetUtterance();
        pendingUtterances.length = 0;
        await options.transcriber.reset();
        await options.capture.start(
          selectedDevice,
          (chunk) => processChunk(chunk),
          (error) => fail(error, "device_lost"),
        );
        setHealth({
          ...providerHealth,
          state: "listening",
          permission: "granted",
          message: listeningMessage(nextMode),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const denied = /permission|access|denied|not permitted/i.test(message);
        fail(error, denied ? "permission_denied" : "error");
        throw error;
      }
    },
    stop: async () => {
      if (providerHealth.state === "idle" || providerHealth.state === "ready") return;
      stopping = true;
      setHealth({ ...providerHealth, state: "stopping", message: "Stopping microphone capture…" });
      resetUtterance();
      pendingUtterances.length = 0;
      await options.capture.stop();
      await options.transcriber.reset();
      mode = undefined;
      setHealth({
        ...providerHealth,
        state: "ready",
        message: "Microphone stopped. No raw audio was stored.",
      });
    },
    onTranscript: (listener) => {
      transcripts.add(listener);
      return () => transcripts.delete(listener);
    },
    onHealth: (listener) => {
      healthListeners.add(listener);
      listener(providerHealth);
      return () => healthListeners.delete(listener);
    },
    onError: (listener) => {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
    onDiagnostics: (listener) => {
      diagnosticsListeners.add(listener);
      const current = diagnostics.latest();
      if (current) listener(current);
      return () => diagnosticsListeners.delete(listener);
    },
  };
}

export function createEnergyVad(threshold = 0.015): VoiceActivityDetector {
  return {
    isSpeech: (chunk) => {
      const view = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
      if (view.byteLength < 2) return false;
      let sum = 0;
      for (let offset = 0; offset + 1 < view.byteLength; offset += 2) {
        const sample = view.getInt16(offset, true) / 32768;
        sum += sample * sample;
      }
      return Math.sqrt(sum / Math.max(1, view.byteLength / 2)) >= threshold;
    },
  };
}

export function createProcessAudioCapture(
  options: ProcessAudioCaptureOptions = {},
): NativeAudioCapture {
  const platform = options.platform ?? detectPlatform();
  const sampleRate = options.sampleRate ?? 16_000;
  const channels = options.channels ?? 1;
  let process: ChildProcess | undefined;
  let stopped = false;
  const defaultCommand =
    platform === "windows" ? "ffmpeg" : platform === "macos" ? "ffmpeg" : "parec";
  const defaultArgs =
    platform === "windows"
      ? [
          "-f",
          "dshow",
          "-i",
          "audio=default",
          "-f",
          "s16le",
          "-ar",
          String(sampleRate),
          "-ac",
          String(channels),
          "pipe:1",
        ]
      : platform === "macos"
        ? [
            "-f",
            "avfoundation",
            "-i",
            ":default",
            "-f",
            "s16le",
            "-ar",
            String(sampleRate),
            "-ac",
            String(channels),
            "pipe:1",
          ]
        : ["--format=s16le", `--rate=${sampleRate}`, `--channels=${channels}`, "--raw", "-"];

  return {
    platform,
    listDevices:
      options.deviceLister ??
      (async () => [
        { id: "default", label: "System default microphone", default: true, available: true },
      ]),
    start: async (_deviceId, onChunk, onError) => {
      if (process) return;
      stopped = false;
      const child = spawn(options.command ?? defaultCommand, options.args ?? defaultArgs, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      process = child;
      child.stdout.on("data", (data: Buffer) => {
        if (stopped) return;
        onChunk({ data: new Uint8Array(data), sampleRate, channels, timestamp: Date.now() });
      });
      child.stderr.on("data", () => {
        /* Native capture diagnostics are intentionally not transcribed. */
      });
      child.on("error", onError);
      child.on("close", (code) => {
        process = undefined;
        if (!stopped && code !== 0)
          onError(new Error(`Microphone capture exited with status ${code ?? "unknown"}.`));
      });
    },
    stop: async () => {
      stopped = true;
      if (!process) return;
      process.kill();
      process = undefined;
    },
  };
}

function detectPlatform(): Exclude<VoiceInputPlatform, "browser_preview"> {
  const value = osPlatform();
  if (value === "win32") return "windows";
  if (value === "darwin") return "macos";
  return "linux";
}
