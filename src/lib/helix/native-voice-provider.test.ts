import test from "node:test";
import assert from "node:assert/strict";
import { createNativeVoiceProvider, createEnergyVad } from "./native-voice-provider.server.ts";
import type {
  LocalVoiceTranscriber,
  NativeAudioCapture,
  PcmAudioChunk,
  VoiceDevice,
} from "./voice.ts";

class FakeCapture implements NativeAudioCapture {
  readonly platform = "linux" as const;
  started = false;
  stopped = false;
  private onChunk?: (chunk: PcmAudioChunk) => void;
  private onError?: (error: Error) => void;
  async listDevices(): Promise<VoiceDevice[]> {
    return [{ id: "mic-1", label: "Booth mic", default: true, available: true }];
  }
  async start(
    _deviceId: string | undefined,
    onChunk: (chunk: PcmAudioChunk) => void,
    onError: (error: Error) => void,
  ) {
    this.started = true;
    this.onChunk = onChunk;
    this.onError = onError;
  }
  async stop() {
    this.stopped = true;
  }
  emit(chunk: PcmAudioChunk) {
    this.onChunk?.(chunk);
  }
  fail(message: string) {
    this.onError?.(new Error(message));
  }
}

class FakeTranscriber implements LocalVoiceTranscriber {
  resetCount = 0;
  readonly calls: PcmAudioChunk[] = [];
  async reset() {
    this.resetCount += 1;
  }
  async transcribe(chunk: PcmAudioChunk) {
    this.calls.push(chunk);
    return {
      text: "mute the vocal",
      final: true,
      timestamp: Date.now(),
      source: "native" as const,
    };
  }
}

class GatedTranscriber implements LocalVoiceTranscriber {
  readonly calls: PcmAudioChunk[] = [];
  active = 0;
  maxActive = 0;
  private gates: (() => void)[] = [];
  async reset() {}
  async transcribe(chunk: PcmAudioChunk) {
    this.calls.push(chunk);
    const index = this.calls.length;
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    return await new Promise<{
      text: string;
      final: boolean;
      timestamp: number;
      source: "native";
    }>((resolve) => {
      this.gates.push(() => {
        this.active -= 1;
        resolve({ text: `phrase ${index}`, final: true, timestamp: Date.now(), source: "native" });
      });
    });
  }
  releaseNext() {
    this.gates.shift()?.();
  }
}

function pcmChunk(ms: number, amplitude: number, sampleRate = 16_000): PcmAudioChunk {
  const samples = Math.round((sampleRate * ms) / 1000);
  const data = new Uint8Array(samples * 2);
  const view = new DataView(data.buffer);
  for (let index = 0; index < samples; index += 1) {
    view.setInt16(index * 2, amplitude, true);
  }
  return { data, sampleRate, channels: 1, timestamp: Date.now() };
}

function speechChunk(ms = 500): PcmAudioChunk {
  return pcmChunk(ms, 10000);
}

function silenceChunk(ms = 500): PcmAudioChunk {
  return pcmChunk(ms, 0);
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("native provider selects a device, emits final transcripts, and stops without persistence", async () => {
  const capture = new FakeCapture();
  const transcriber = new FakeTranscriber();
  const provider = createNativeVoiceProvider({ capture, transcriber, vad: createEnergyVad(0.01) });
  const transcripts: string[] = [];
  provider.onTranscript((transcript) => transcripts.push(transcript.text));
  await provider.selectDevice("mic-1");
  await provider.start("continuous");
  capture.emit(speechChunk());
  assert.equal(transcriber.calls.length, 0, "a speech chunk alone must not be transcribed");
  capture.emit(silenceChunk(300));
  assert.equal(transcriber.calls.length, 0, "the default 400 ms hold is not reached after 300 ms of silence");
  capture.emit(silenceChunk(300));
  await waitFor(() => transcripts.length === 1);
  assert.deepEqual(transcripts, ["mute the vocal"]);
  assert.equal(transcriber.calls.length, 1);
  assert.equal(transcriber.calls[0]?.data.byteLength, (500 + 300 + 300) * 32);
  assert.equal(provider.health().state, "listening");
  await provider.stop();
  assert.equal(capture.stopped, true);
  assert.equal(provider.health().state, "ready");
});

test("native provider gates silence with VAD and reports device loss", async () => {
  const capture = new FakeCapture();
  const transcriber = new FakeTranscriber();
  const provider = createNativeVoiceProvider({
    capture,
    transcriber,
    vad: createEnergyVad(0.5),
  });
  const transcripts: string[] = [];
  provider.onTranscript((transcript) => transcripts.push(transcript.text));
  await provider.start("push_to_talk");
  capture.emit(silenceChunk());
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(transcripts, []);
  assert.equal(transcriber.calls.length, 0);
  capture.fail("Microphone device disconnected");
  assert.equal(provider.health().state, "device_lost");
  assert.match(provider.health().message ?? "", /disconnected/);
});

test("native provider joins speech chunks into one utterance and closes it after the silence hold", async () => {
  const capture = new FakeCapture();
  const transcriber = new FakeTranscriber();
  const provider = createNativeVoiceProvider({
    capture,
    transcriber,
    vad: createEnergyVad(0.01),
    silenceHoldMs: 700,
  });
  const transcripts: string[] = [];
  provider.onTranscript((transcript) => transcripts.push(transcript.text));
  await provider.start("continuous");

  capture.emit(speechChunk());
  capture.emit(speechChunk());
  capture.emit(speechChunk());
  assert.equal(transcriber.calls.length, 0);
  capture.emit(silenceChunk());
  capture.emit(silenceChunk());
  await waitFor(() => transcripts.length === 1);

  assert.equal(transcriber.calls.length, 1);
  assert.equal(transcriber.calls[0]?.data.byteLength, 5 * 16_000);
  assert.equal(provider.health().state, "listening");
  await provider.stop();
});

test("native provider closes an utterance at the hard maximum and then starts a new one", async () => {
  const capture = new FakeCapture();
  const transcriber = new FakeTranscriber();
  const provider = createNativeVoiceProvider({
    capture,
    transcriber,
    vad: createEnergyVad(0.01),
    silenceHoldMs: 700,
    maxUtteranceMs: 1_500,
  });
  const transcripts: string[] = [];
  provider.onTranscript((transcript) => transcripts.push(transcript.text));
  await provider.start("continuous");

  capture.emit(speechChunk());
  capture.emit(speechChunk());
  capture.emit(speechChunk());
  assert.equal(transcriber.calls.length, 1);
  assert.equal(transcriber.calls[0]?.data.byteLength, 3 * 16_000);

  capture.emit(speechChunk());
  capture.emit(silenceChunk());
  capture.emit(silenceChunk());
  await waitFor(() => transcripts.length === 2);

  assert.equal(transcriber.calls.length, 2);
  assert.equal(transcriber.calls[1]?.data.byteLength, 3 * 16_000);
  await provider.stop();
});

test("native provider transcribes one utterance at a time while a slow recognition is in flight", async () => {
  const capture = new FakeCapture();
  const transcriber = new GatedTranscriber();
  const provider = createNativeVoiceProvider({
    capture,
    transcriber,
    vad: createEnergyVad(0.01),
    silenceHoldMs: 700,
  });
  const transcripts: string[] = [];
  provider.onTranscript((transcript) => transcripts.push(transcript.text));
  await provider.start("continuous");

  capture.emit(speechChunk());
  capture.emit(silenceChunk());
  capture.emit(silenceChunk());
  await waitFor(() => transcriber.calls.length === 1);

  capture.emit(speechChunk());
  capture.emit(silenceChunk());
  capture.emit(silenceChunk());
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(transcriber.calls.length, 1, "the second utterance must wait for the first");
  assert.equal(transcriber.maxActive, 1);

  transcriber.releaseNext();
  await waitFor(() => transcriber.calls.length === 2);
  assert.equal(transcriber.maxActive, 1);
  transcriber.releaseNext();
  await waitFor(() => transcripts.length === 2);
  assert.deepEqual(transcripts, ["phrase 1", "phrase 2"]);
  await provider.stop();
});

test("native provider keeps listening after a recognition timeout and recovers on the next utterance", async () => {
  class FlakyTranscriber implements LocalVoiceTranscriber {
    attempts = 0;
    async reset() {}
    async transcribe() {
      this.attempts += 1;
      if (this.attempts === 1) {
        throw new Error("Local transcription timed out; microphone capture remains stoppable.");
      }
      return {
        text: "Helix, record take",
        final: true,
        timestamp: Date.now(),
        source: "native" as const,
      };
    }
  }
  const capture = new FakeCapture();
  const transcriber = new FlakyTranscriber();
  const provider = createNativeVoiceProvider({
    capture,
    transcriber,
    vad: createEnergyVad(0.01),
    silenceHoldMs: 700,
  });
  const transcripts: string[] = [];
  const errors: string[] = [];
  provider.onTranscript((transcript) => transcripts.push(transcript.text));
  provider.onError((message) => errors.push(message));
  await provider.start("continuous");

  capture.emit(speechChunk());
  capture.emit(silenceChunk());
  capture.emit(silenceChunk());
  await waitFor(() => errors.length === 1);
  assert.equal(provider.health().state, "listening");
  assert.match(provider.health().message ?? "", /timed out/i);

  capture.emit(speechChunk());
  capture.emit(silenceChunk());
  capture.emit(silenceChunk());
  await waitFor(() => transcripts.length === 1);
  assert.deepEqual(transcripts, ["Helix, record take"]);
  assert.equal(provider.health().state, "listening");
  assert.doesNotMatch(provider.health().message ?? "", /timed out/i);
  await provider.stop();
});

test("permission failures become actionable provider health", async () => {
  const capture = new FakeCapture();
  capture.start = async () => {
    throw new Error("Microphone permission denied by operating system");
  };
  const provider = createNativeVoiceProvider({ capture, transcriber: new FakeTranscriber() });
  await assert.rejects(() => provider.start("push_to_talk"));
  assert.equal(provider.health().state, "permission_denied");
  assert.equal(provider.health().permission, "unknown");
});
