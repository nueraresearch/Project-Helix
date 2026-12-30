import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Operation } from "../helix/types.ts";
import { createDemoSession } from "../helix/session.ts";
import { createFakeHuiMidiPort } from "./fake-midi-port.ts";
import { createLocalHost, type LocalHostServer } from "./local-host.server.ts";
import type {
  VoiceInputProvider,
  VoiceProviderHealth,
  VoiceTranscript,
} from "../helix/voice.ts";

const TOKEN = "test-local-token";

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "x-helix-token": TOKEN, ...extra };
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  return await fetch(url, {
    method: "POST",
    headers: authHeaders({ "content-type": "application/json", ...headers }),
    body: JSON.stringify(body),
  });
}

function operationWithChanges(changes: Operation["changes"], id = "op_host_test"): Operation {
  return {
    id,
    intent: "Host integration test",
    summary: "Host integration test",
    trackId: "trackId" in changes[0] ? changes[0].trackId : "tr_kick",
    mechanism: "control_surface",
    cap: 2,
    precision: "COARSE",
    verifyClass: "V1",
    changes,
    preconditions: [],
    toleranceDb: 0.6,
    reversibility: true,
    approval: "user",
    autoSafe: false,
    phase: "propose",
  };
}

async function startTestHost(
  options: Partial<Parameters<typeof createLocalHost>[0]> = {},
): Promise<{ host: LocalHostServer; base: string; fake: ReturnType<typeof createFakeHuiMidiPort> }> {
  const fake = createFakeHuiMidiPort();
  const host = createLocalHost({
    port: fake,
    token: TOKEN,
    inputPort: "Pro Tools HUI In",
    outputPort: "Pro Tools HUI Out",
    trackSync: false,
    takeState: {
      isTrackRecordEnabled: async () => false,
      isTransportRecordArmed: async () => false,
    },
    takeTimeline: (() => {
      let positionCalls = 0;
      return {
        readPosition: async () => {
          positionCalls += 1;
          return {
            ok: true,
            value: positionCalls % 2 === 1 ? 48_000 : 144_000,
            message: "Fake position.",
          };
        },
        setPosition: async (position: number) => ({ ok: true, value: position, message: "Fake position." }),
        listClips: async () => ({
          ok: true,
          value: [{ id: "clip_1", name: "Microphone_01", start: 48_000, end: 144_000 }],
          message: "Fake clips.",
        }),
        getRecordMode: async () => ({ ok: true, value: "RMode_Normal", message: "Fake mode." }),
        setRecordMode: async (mode: string) => ({ ok: true, value: mode, message: "Fake mode." }),
        getTransportState: async () => ({
          ok: true,
          value: "TState_TransportPlaying",
          message: "Fake transport.",
        }),
      };
    })(),
    ...options,
  });
  const address = await host.listen(0, "127.0.0.1");
  return { host, base: `http://${address.host}:${address.port}`, fake };
}

function withMicrophoneTrack(): ReturnType<typeof createDemoSession> {
  const session = createDemoSession();
  const template = session.tracks.find((track) => track.id === "tr_lead") ?? session.tracks[0]!;
  const makeTrack = (
    id: string,
    index: number,
    name: string,
    format: "mono" | "stereo" = "mono",
    shortLabel?: string,
  ) => ({
    ...structuredClone(template),
    id,
    index,
    name,
    kind: "audio" as const,
    format,
    ...(shortLabel ? { shortLabel } : {}),
    arm: false,
    mute: false,
    solo: false,
    clips: [],
    takes: [],
    sends: [],
    automation: [],
    plugins: [],
  });
  session.tracks = [
    makeTrack("tr_instrumental", 0, "Instrumental", "stereo", "Inst"),
    makeTrack("tr_microphone", 1, "Microphone"),
    makeTrack("tr_lead", 2, "Lead Vocal"),
    makeTrack("tr_double", 3, "Double"),
    makeTrack("tr_adlibs", 4, "AdLibs", "stereo", "libz"),
    makeTrack("tr_harm", 5, "Harmony"),
  ];
  return session;
}

/**
 * Simulates Pro Tools' HUI feedback for tests: button presses on the arm,
 * record, and play switches get LED feedback, and armed tracks blink their arm
 * LED the way Pro Tools does while record-ready.
 */
function autoAnswerHui(fake: ReturnType<typeof createFakeHuiMidiPort>): () => void {
  let seen = 0;
  let switchZone = 0;
  const armedZones = new Set<number>();
  const scan = setInterval(() => {
    while (seen < fake.sent.length) {
      const message = fake.sent[seen++]!;
      if (message[0] !== 0xb0) continue;
      if (message[1] === 0x0f) {
        switchZone = message[2] ?? 0;
        continue;
      }
      if (message[1] !== 0x2f) continue;
      const value = message[2] ?? 0;
      if (value < 0x40) continue;
      const port = value & 0x07;
      if (switchZone < 8 && port === 7) {
        armedZones.add(switchZone);
        fake.receive([0xb0, 0x0c, switchZone]);
        fake.receive([0xb0, 0x2c, 0x47]);
      } else if (switchZone === 14 && port === 5) {
        fake.receive([0xb0, 0x0c, 14]);
        fake.receive([0xb0, 0x2c, 0x45]);
      } else if (switchZone === 14 && port === 4) {
        fake.receive([0xb0, 0x0c, 14]);
        fake.receive([0xb0, 0x2c, 0x44]);
      }
    }
  }, 1);
  const blink = setInterval(() => {
    for (const zone of armedZones) {
      fake.receive([0xb0, 0x0c, zone]);
      fake.receive([0xb0, 0x2c, 0x47]);
    }
  }, 8);
  return () => {
    clearInterval(scan);
    clearInterval(blink);
  };
}

test("local host binds loopback, requires the token, and reports health, ports, and the capability matrix", async () => {
  const { host, base } = await startTestHost();
  try {
    assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);

    const noToken = await fetch(`${base}/api/host/status`);
    assert.equal(noToken.status, 401);
    const wrongToken = await fetch(`${base}/api/host/status`, {
      headers: { "x-helix-token": "wrong" },
    });
    assert.equal(wrongToken.status, 401);

    const crossOrigin = await fetch(`${base}/api/host/status`, {
      headers: authHeaders({ origin: "https://evil.example" }),
    });
    assert.equal(crossOrigin.status, 403);

    const response = await fetch(`${base}/api/host/status`, { headers: authHeaders() });
    assert.equal(response.status, 200);
    const status = (await response.json()) as any;
    assert.equal(status.service, "helix-local-host");
    assert.equal(status.simulated, false);
    assert.equal(status.adapter.id, "protools-hui-native");
    assert.equal(status.adapter.protocol, "HUI");
    assert.equal(status.capabilities.host, "protools");
    assert.equal(status.capabilities.native.parameter_exact, false);
    assert.equal(status.capabilities.native.rename, false);
    assert.equal(status.precision.volume, "COARSE");
    assert.equal(status.precision.mute, "EXACT");
    assert.equal(status.health.state, "disconnected");
    assert.equal(status.ports.input, "Pro Tools HUI In");
    assert.equal(status.ports.output, "Pro Tools HUI Out");
    assert.deepEqual(status.ports.availableInputs, ["Pro Tools HUI In"]);
    assert.deepEqual(status.ports.availableOutputs, ["Pro Tools HUI Out"]);
    assert.equal(status.session.name, "Night Shift");

    const unauthorizedExecute = await fetch(`${base}/api/host/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: operationWithChanges([{ kind: "mute", trackId: "tr_kick", enabled: true }]) }),
    });
    assert.equal(unauthorizedExecute.status, 401);
  } finally {
    await host.close();
  }
});

test("local host validates port names, connects, dispatches HUI bytes, verifies, and keeps state in sync", async () => {
  const { host, base, fake } = await startTestHost({ pingIntervalMs: 10_000 });
  const session = createDemoSession();
  session.tracks[0]!.volumeDb = -6.2;
  try {
    const badPort = await postJson(`${base}/api/host/connect`, { inputPort: "Missing In" });
    assert.equal(badPort.status, 400);
    const badPortBody = (await badPort.json()) as { error: string };
    assert.match(badPortBody.error, /MIDI input port not found: Missing In/);
    assert.match(badPortBody.error, /Pro Tools HUI In/);
    assert.equal(fake.openCount(), 0);

    const connectedRes = await postJson(`${base}/api/host/connect`, { session });
    assert.equal(connectedRes.status, 200);
    const connected = (await connectedRes.json()) as any;
    assert.equal(connected.health.state, "connected");
    assert.equal(connected.ports.input, "Pro Tools HUI In");
    assert.equal(connected.ports.output, "Pro Tools HUI Out");
    assert.deepEqual(fake.openArgs(), ["Pro Tools HUI In", "Pro Tools HUI Out"]);

    const operation = operationWithChanges([
      { kind: "mute", trackId: "tr_kick", enabled: true },
      { kind: "volume", trackId: "tr_kick", deltaDb: 1 },
    ]);
    const executeRes = await postJson(`${base}/api/host/execute`, { operation });
    assert.equal(executeRes.status, 200);
    const executed = (await executeRes.json()) as any;
    assert.equal(executed.result.status, "committed");
    assert.equal(executed.result.completedChanges, 2);
    assert.deepEqual(fake.sent.slice(0, 4), [
      [0xb0, 0x0f, 0],
      [0xb0, 0x2f, 0x42],
      [0xb0, 0x0f, 0],
      [0xb0, 0x2f, 0x02],
    ]);
    assert.equal(executed.session.tracks[0].mute, true);
    assert.equal(executed.session.tracks[0].volumeDb, -5.2);

    const verifyRes = await postJson(`${base}/api/host/verify`, { operation });
    assert.equal(verifyRes.status, 200);
    const verified = (await verifyRes.json()) as any;
    assert.equal(verified.verification.status, "pass");
    assert.equal(verified.verification.verifyClass, "V1");
  } finally {
    await host.close();
  }
});

test("local host refuses rename, route creation, and exact unsupported work without sending HUI bytes", async () => {
  const { host, base, fake } = await startTestHost({ pingIntervalMs: 10_000 });
  try {
    await postJson(`${base}/api/host/connect`, { session: createDemoSession() });
    const sentBefore = fake.sent.length;

    const rename = operationWithChanges(
      [{ kind: "rename", trackId: "tr_lead", name: "Vocal" }],
      "op_rename",
    );
    const renameRes = await postJson(`${base}/api/host/execute`, { operation: rename });
    const renameBody = (await renameRes.json()) as any;
    assert.equal(renameBody.result.status, "refused");
    assert.match(renameBody.result.message, /surface-level control/);

    const routeCreation = operationWithChanges(
      [{ kind: "send", trackId: "tr_gtrl", dest: "tr_reverb", db: -3 }],
      "op_route_create",
    );
    const routeRes = await postJson(`${base}/api/host/execute`, { operation: routeCreation });
    const routeBody = (await routeRes.json()) as any;
    assert.equal(routeBody.result.status, "refused");
    assert.match(routeBody.result.message, /surface-level control/);

    const clipEdit = operationWithChanges(
      [{ kind: "trim_silence", trackId: "tr_room" }],
      "op_clip_edit",
    );
    const clipRes = await postJson(`${base}/api/host/execute`, { operation: clipEdit });
    const clipBody = (await clipRes.json()) as any;
    assert.equal(clipBody.result.status, "refused");
    assert.equal(fake.sent.length, sentBefore);

    const existingSend = operationWithChanges(
      [{ kind: "send", trackId: "tr_gtrl", dest: "tr_gtrbus", db: -3 }],
      "op_send_existing",
    );
    await postJson(`${base}/api/host/connect`, { session: createDemoSession() });
    const bankRes = await postJson(`${base}/api/host/bank`, { delta: 1 });
    assert.equal(bankRes.status, 200);
    const sendRes = await postJson(`${base}/api/host/execute`, { operation: existingSend });
    const sendBody = (await sendRes.json()) as any;
    assert.equal(sendBody.result.status, "committed");
    assert.ok(fake.sent.length > sentBefore);
  } finally {
    await host.close();
  }
});

test("local host streams Pro Tools feedback over SSE and updates session state from meters, faders, and buttons", async () => {
  const { host, base, fake } = await startTestHost({ pingIntervalMs: 10_000 });
  const controller = new AbortController();
  try {
    await postJson(`${base}/api/host/connect`, { session: createDemoSession() });

    const noToken = await fetch(`${base}/api/host/events`);
    assert.equal(noToken.status, 401);

    const stream = await fetch(`${base}/api/host/events?token=${TOKEN}`, {
      signal: controller.signal,
      headers: { accept: "text/event-stream" },
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    async function readUntil(match: (text: string) => boolean): Promise<void> {
      const deadline = Date.now() + 2_000;
      while (!match(buffer)) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE event. Buffer: ${buffer}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("SSE read timed out.")), 2_000),
          ),
        ]);
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    }

    await readUntil((text) => text.includes("event: status"));
    buffer = "";
    fake.receive([0xb0, 0x0c, 0]);
    fake.receive([0xb0, 0x2c, 0x42]);
    await readUntil((text) => text.includes("event: feedback") && text.includes('"mute":true'));

    fake.receive([0xa0, 0, 0x0b]);
    fake.receive([0xa0, 0, 0x1e]);
    fake.receive([0xb0, 0x00, 0x50]);
    fake.receive([0xb0, 0x20, 0x00]);
    await readUntil((text) => text.includes('"meterLeftDb":-16') && text.includes('"meterRightDb":-4'));

    const snapshotRes = await postJson(`${base}/api/host/snapshot`, {});
    assert.equal(snapshotRes.status, 200);
    const snapshotBody = (await snapshotRes.json()) as any;
    assert.equal(snapshotBody.session.tracks[0].mute, true);

    const status = (await (await fetch(`${base}/api/host/status`, { headers: authHeaders() })).json()) as any;
    const kick = status.session.tracks.find((track: any) => track.id === "tr_kick");
    assert.equal(kick.mute, true);
    assert.equal(kick.meterLeftDb, -16);
    assert.equal(kick.meterRightDb, -4);
    assert.equal(kick.feedbackAt > 0, true);
  } finally {
    controller.abort();
    await host.close();
  }
});

test("local host disconnects cleanly, reconnects, and restores the HUI keepalive", async () => {
  const { host, base, fake } = await startTestHost({ pingIntervalMs: 25, staleAfterMs: 2_000 });
  const pingCount = () => fake.sent.filter((message) => message[0] === 0x90 && message[1] === 0 && message[2] === 0).length;
  try {
    const first = await postJson(`${base}/api/host/connect`, { session: createDemoSession() });
    assert.equal(((await first.json()) as any).health.state, "connected");
    await new Promise((resolve) => setTimeout(resolve, 90));
    const pingsBeforeDisconnect = pingCount();
    assert.ok(pingsBeforeDisconnect >= 1, "keepalive ping should be sent after connect");

    const disconnected = await postJson(`${base}/api/host/disconnect`, {});
    assert.equal(((await disconnected.json()) as any).health.state, "disconnected");
    assert.equal(fake.closeCount(), 1);
    const pingsAtDisconnect = pingCount();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(pingCount(), pingsAtDisconnect, "keepalive must stop after disconnect");

    const second = await postJson(`${base}/api/host/connect`, { session: createDemoSession() });
    const secondBody = (await second.json()) as any;
    assert.equal(secondBody.health.state, "connected");
    assert.equal(fake.openCount(), 2);
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.ok(pingCount() > pingsAtDisconnect, "keepalive should resume after reconnect");
  } finally {
    await host.close();
  }
});

test("local host accepts typed voice commands and drives the HUI take flow on the vocal track", async () => {
  const { host, base, fake } = await startTestHost({ pingIntervalMs: 10_000 });
  const stopAnswers = autoAnswerHui(fake);
  try {
    await postJson(`${base}/api/host/connect`, { session: withMicrophoneTrack() });

    const bad = await postJson(`${base}/api/host/voice/command`, { text: "  " });
    assert.equal(bad.status, 400);

    const ignored = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "record take" })
    ).json()) as any;
    assert.equal(ignored.outcome, "ignored");
    assert.equal(fake.sent.length, 0);

    const startRes = await postJson(`${base}/api/host/voice/command`, {
      text: "Helix, record take",
    });
    assert.equal(startRes.status, 200);
    const started = (await startRes.json()) as any;
    assert.equal(started.outcome, "started");
    assert.equal(started.state.recording, true);
    assert.equal(started.state.active.trackId, "tr_microphone");
    assert.equal(started.state.active.trackName, "Microphone");
    assert.deepEqual(fake.sent, [
      [0xb0, 0x0f, 1],
      [0xb0, 0x2f, 0x47],
      [0xb0, 0x0f, 1],
      [0xb0, 0x2f, 0x07],
      [0xb0, 0x0f, 14],
      [0xb0, 0x2f, 0x45],
      [0xb0, 0x0f, 14],
      [0xb0, 0x2f, 0x05],
      [0xb0, 0x0f, 14],
      [0xb0, 0x2f, 0x44],
      [0xb0, 0x0f, 14],
      [0xb0, 0x2f, 0x04],
    ]);

    const status = (await (await fetch(`${base}/api/host/status`, { headers: authHeaders() })).json()) as any;
    assert.equal(status.take.recording, true);
    assert.equal(status.take.active.trackId, "tr_microphone");
    assert.equal(status.take.active.trackName, "Microphone");
    assert.equal(status.voice.wakePrefix, "Helix");
    assert.equal(status.voice.enabled, false);
    assert.equal(status.voice.state, "disabled");

    const newTake = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "Helix, new take" })
    ).json()) as any;
    assert.equal(newTake.outcome, "started");
    assert.equal(newTake.state.takeNumber, 2);
    assert.equal(newTake.state.finished.length, 1);
    assert.equal(newTake.state.finished[0].endReason, "new_take");
    // The second take stops transport and reuses the already-armed track
    // (arm LED feedback keeps it armed), so no second arm press is sent.
    assert.equal(fake.sent.length, 24);

    const stop = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "Helix, stop" })
    ).json()) as any;
    assert.equal(stop.outcome, "finished");
    assert.equal(stop.state.recording, false);
    assert.equal(stop.state.finished.length, 2);
    assert.deepEqual(fake.sent.slice(-4), [
      [0xb0, 0x0f, 14],
      [0xb0, 0x2f, 0x43],
      [0xb0, 0x0f, 14],
      [0xb0, 0x2f, 0x03],
    ]);
  } finally {
    stopAnswers();
    await host.close();
  }
});

test("local host keeps the accepted take on Lead Vocal after stop and reports keep and scrap in status", async () => {
  const moverCalls: Array<{ fromTrack: string; toTrack: string }> = [];
  const takeMover = {
    async moveTakeClip(request: { fromTrack: string; toTrack: string }) {
      moverCalls.push({ ...request });
      return {
        ok: true,
        fromTrack: request.fromTrack,
        toTrack: request.toTrack,
        message: `Clip moved from ${request.fromTrack} to ${request.toTrack}.`,
      };
    },
  };
  const { host, base, fake } = await startTestHost({ pingIntervalMs: 10_000, takeMover });
  const stopAnswers = autoAnswerHui(fake);
  try {
    await postJson(`${base}/api/host/connect`, { session: withMicrophoneTrack() });

    const started = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "Helix, record take" })
    ).json()) as any;
    assert.equal(started.outcome, "started");
    assert.equal(started.state.active.trackId, "tr_microphone");
    assert.equal(started.state.active.trackName, "Microphone");

    const stopped = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "Helix, stop" })
    ).json()) as any;
    assert.equal(stopped.outcome, "finished");
    assert.equal(stopped.state.finished[0].decision, undefined);
    assert.equal(stopped.state.finished[0].movedTo, undefined);

    const kept = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "Helix, keep take" })
    ).json()) as any;
    assert.equal(kept.outcome, "finished");
    assert.equal(kept.state.finished[0].decision, "accepted");
    assert.equal(kept.state.finished[0].destinationTrack, "Lead Vocal");
    assert.equal(kept.state.finished[0].movedTo, "Lead Vocal");
    assert.equal(kept.state.finished[0].moveError, undefined);
    assert.match(kept.message, /accepted/i);
    assert.match(kept.message, /moved from Microphone to Lead Vocal/i);
    assert.deepEqual(moverCalls, [
      { fromTrack: "Microphone", toTrack: "Lead Vocal", range: { start: 48_000, end: 144_000 } },
    ]);

    const again = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "Helix, keep take" })
    ).json()) as any;
    assert.equal(again.outcome, "ignored");
    assert.equal(moverCalls.length, 1);

    const second = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "Helix, record take" })
    ).json()) as any;
    assert.equal(second.outcome, "started");
    assert.equal(second.state.active.trackId, "tr_microphone");

    const scrapped = (await (
      await postJson(`${base}/api/host/voice/command`, { text: "Helix, scrap take" })
    ).json()) as any;
    assert.equal(scrapped.outcome, "finished");
    assert.equal(scrapped.state.finished[1].decision, "rejected");
    assert.equal(scrapped.state.finished[1].movedTo, undefined);
    assert.match(scrapped.message, /rejected/i);
    assert.match(scrapped.message, /remains on Microphone/i);
    assert.equal(moverCalls.length, 1);

    const status = (await (await fetch(`${base}/api/host/status`, { headers: authHeaders() })).json()) as any;
    assert.equal(status.take.finished[0].decision, "accepted");
    assert.equal(status.take.finished[0].movedTo, "Lead Vocal");
    assert.equal(status.take.finished[1].decision, "rejected");
    assert.match(status.take.lastMessage, /Take rejected/i);
  } finally {
    stopAnswers();
    await host.close();
  }
});

test("local host starts an injected always-on voice provider and maps final transcripts to the take flow", async () => {
  class FakeVoiceProvider implements VoiceInputProvider {
    readonly id = "fake-voice";
    readonly capabilities = {
      platform: "windows" as const,
      localTranscription: true,
      voiceActivityDetection: true,
      wakeWord: false,
      deviceSelection: true,
      continuousListening: true,
      pushToTalk: true,
    };
    startedMode: string | undefined;
    stopped = false;
    private state: VoiceProviderHealth["state"] = "idle";
    private listener?: (transcript: VoiceTranscript) => void;
    private errorListener?: (message: string) => void;
    health(): VoiceProviderHealth {
      return { state: this.state, permission: "granted" };
    }
    async listDevices() {
      return [{ id: "builtin", label: "Built-in Microphone", default: true, available: true }];
    }
    async selectDevice() {}
    async start(mode: string) {
      this.startedMode = mode;
      this.state = "listening";
    }
    async stop() {
      this.stopped = true;
      this.state = "ready";
    }
    onTranscript(listener: (transcript: VoiceTranscript) => void) {
      this.listener = listener;
      return () => {
        this.listener = undefined;
      };
    }
    onHealth() {
      return () => undefined;
    }
    onError(listener: (message: string) => void) {
      this.errorListener = listener;
      return () => {
        this.errorListener = undefined;
      };
    }
    emit(transcript: VoiceTranscript) {
      this.listener?.(transcript);
    }
    emitError(message: string) {
      this.errorListener?.(message);
    }
  }

  const provider = new FakeVoiceProvider();
  const { host, base, fake } = await startTestHost({
    pingIntervalMs: 10_000,
    voice: { provider },
  });
  const stopAnswers = autoAnswerHui(fake);
  try {
    assert.equal(provider.startedMode, "continuous");
    await postJson(`${base}/api/host/connect`, { session: withMicrophoneTrack() });
    const status = host.status();
    assert.equal(status.voice.enabled, true);
    assert.equal(status.voice.listening, true);

    provider.emit({
      text: "Helix, record take",
      final: false,
      timestamp: 1,
      source: "native",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(host.status().take.recording, false);

    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      provider.emit({
        text: "Helix, record take",
        final: true,
        timestamp: 2,
        source: "native",
      });
      const deadline = Date.now() + 1_000;
      while (!host.status().take.recording && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(host.status().take.recording, true);
      assert.equal(host.status().take.active?.trackId, "tr_microphone");
      assert.equal(host.status().take.active?.trackName, "Microphone");
      assert.equal(host.status().voice.lastTranscript, "Helix, record take");
      assert.equal(host.status().voice.lastError, undefined);
      assert.deepEqual(host.status().voice.recentTranscripts, [
        { text: "Helix, record take", at: 2 },
      ]);
      assert.ok(
        logs.some(
          (line) =>
            line ===
            '[voice] 1970-01-01T00:00:00.002Z final transcript: "Helix, record take"',
        ),
      );
      assert.ok(fake.sent.length >= 12);

      provider.emitError("Local transcription timed out; microphone capture remains stoppable.");
      assert.equal(
        host.status().voice.lastError,
        "Local transcription timed out; microphone capture remains stoppable.",
      );
      assert.equal(host.status().voice.state, "listening");
      assert.equal(host.status().voice.listening, true);

      provider.emit({
        text: "Helix, stop",
        final: true,
        timestamp: 3,
        source: "native",
      });
      const stopDeadline = Date.now() + 1_000;
      while (host.status().take.recording && Date.now() < stopDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(host.status().take.recording, false);
      assert.equal(host.status().voice.lastError, undefined);
      assert.equal(host.status().voice.lastTranscript, "Helix, stop");
      assert.deepEqual(host.status().voice.recentTranscripts, [
        { text: "Helix, record take", at: 2 },
        { text: "Helix, stop", at: 3 },
      ]);
    } finally {
      console.log = originalLog;
    }
  } finally {
    stopAnswers();
    await host.close();
  }
  assert.equal(provider.stopped, true);
});

test("local host serves the Agent app from the same origin and injects the token only into HTML", async () => {
  const ui = createServer((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><head><title>Helix</title></head><body>app</body></html>");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"asset":true}');
  });
  await new Promise<void>((resolve) => ui.listen(0, "127.0.0.1", () => resolve()));
  const address = ui.address();
  const uiPort = typeof address === "object" && address ? address.port : 0;
  const { host, base } = await startTestHost({ uiTarget: { host: "127.0.0.1", port: uiPort } });
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<title>Helix<\/title>/);
    assert.match(html, /window\.__HELIX_HOST__=/);
    assert.match(html, new RegExp(TOKEN));
    assert.match(html, /"service":"helix-local-host"/);

    const asset = await fetch(`${base}/asset.json`);
    assert.equal(asset.status, 200);
    const assetBody = await asset.text();
    assert.equal(assetBody, '{"asset":true}');

    const api = await fetch(`${base}/api/host/status`);
    assert.equal(api.status, 401, "host API stays behind the token even with a UI target");
  } finally {
    await host.close();
    await new Promise<void>((resolve) => ui.close(() => resolve()));
  }
});

test("local host reports a track-list mismatch and clears it when the lists match", async () => {
  const readerTracks: Array<{ name: string; format?: string }> = [
    { name: "Microphone", format: "TF_Mono" },
  ];
  const { host, base } = await startTestHost({
    trackSync: true,
    trackSyncIntervalMs: 15,
    trackListReader: {
      readTrackList: async () => ({
        ok: true,
        tracks: readerTracks.map((track) => ({ ...track })),
        message: "Fake track list.",
      }),
    },
  });
  const readStatus = async () =>
    (await (await fetch(`${base}/api/host/status`, { headers: authHeaders() })).json()) as any;
  const waitFor = async (check: (value: any) => boolean) => {
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const value = await readStatus();
      if (check(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    return await readStatus();
  };
  try {
    await postJson(`${base}/api/host/connect`, { session: withMicrophoneTrack() });

    const mismatched = await waitFor((value) => value.session.trackMismatch?.mismatch === true);
    assert.equal(mismatched.session.trackMismatch.mismatch, true);
    assert.match(mismatched.session.trackMismatch.message, /missing in Pro Tools/i);
    assert.match(mismatched.session.trackMismatch.message, /Lead Vocal/);

    const modelTracks = mismatched.session.tracks.map((track: any) => ({
      name: track.name,
      format: track.format === "stereo" ? "TF_Stereo" : "TF_Mono",
    }));
    readerTracks.splice(0, readerTracks.length, ...modelTracks);

    const matched = await waitFor((value) => value.session.trackMismatch?.mismatch === false);
    assert.equal(matched.session.trackMismatch.mismatch, false);
    assert.equal(
      matched.session.trackMismatch.message,
      "Pro Tools track list matches the Helix session model.",
    );
  } finally {
    await host.close();
  }
});
