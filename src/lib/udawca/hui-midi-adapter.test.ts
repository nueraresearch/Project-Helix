import test from "node:test";
import assert from "node:assert/strict";
import { createProToolsHuiAdapter, type HuiMidiPort } from "./hui-midi-adapter.server.ts";
import type { Operation } from "../helix/types.ts";

class FakeMidiPort implements HuiMidiPort {
  readonly sent: number[][] = [];
  openArgs: [string, string] | undefined;
  private onMessage?: (message: number[]) => void;

  listInputs() {
    return ["Pro Tools HUI In"];
  }

  listOutputs() {
    return ["Pro Tools HUI Out"];
  }

  open(inputName: string, outputName: string, onMessage: (message: number[]) => void) {
    this.openArgs = [inputName, outputName];
    this.onMessage = onMessage;
  }

  send(message: readonly number[]) {
    this.sent.push([...message]);
  }

  close() {
    this.onMessage = undefined;
  }

  receive(message: number[]) {
    this.onMessage?.(message);
  }
}

test("native adapter opens configured ports and sends HUI keepalive", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    { inputPort: "Pro Tools HUI In", outputPort: "Pro Tools HUI Out", pingIntervalMs: 10_000 },
    port,
  );

  await adapter.connect();
  assert.deepEqual(port.openArgs, ["Pro Tools HUI In", "Pro Tools HUI Out"]);
  assert.equal(adapter.health().state, "connected");
  await adapter.disconnect();
});

test("native adapter dispatches mute and volume through real HUI message sequences", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter({ inputPort: "in", outputPort: "out" }, port);
  await adapter.connect();

  const result = await adapter.execute(operationWithChanges());
  assert.equal(result.status, "committed");
  assert.equal(result.completedChanges, 2);
  assert.deepEqual(port.sent.slice(0, 4), [
    [0xb0, 0x0f, 0],
    [0xb0, 0x2f, 0x42],
    [0xb0, 0x0f, 0],
    [0xb0, 0x2f, 0x02],
  ]);
  assert.equal(port.sent.length, 10);
  await adapter.disconnect();
});

test("native adapter says muted only after Pro Tools feedback confirms the mute", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    { inputPort: "in", outputPort: "out", muteConfirmMs: 500 },
    port,
  );
  await adapter.connect();
  const operation = operationWithChanges();
  operation.changes = [{ kind: "mute", trackId: "tr_kick", enabled: true }];
  const pending = adapter.execute(operation);
  await new Promise((resolve) => setTimeout(resolve, 20));
  port.receive([0xb0, 0x0c, 0]);
  port.receive([0xb0, 0x2c, 0x42]);
  const result = await pending;
  assert.equal(result.status, "committed");
  assert.equal(result.message, "Kick muted.");
  assert.deepEqual(port.sent.slice(0, 4), [
    [0xb0, 0x0f, 0],
    [0xb0, 0x2f, 0x42],
    [0xb0, 0x0f, 0],
    [0xb0, 0x2f, 0x02],
  ]);
  await adapter.disconnect();
});

test("native adapter waits for Pro Tools before saying a track is muted", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    { inputPort: "in", outputPort: "out", muteConfirmMs: 40 },
    port,
  );
  await adapter.connect();
  const operation = operationWithChanges();
  operation.changes = [{ kind: "mute", trackId: "tr_kick", enabled: true }];
  const result = await adapter.execute(operation);
  assert.equal(result.status, "committed");
  assert.match(result.message, /Mute request sent to Pro Tools for Kick/);
  assert.match(result.message, /Waiting for Pro Tools to confirm/);
  assert.doesNotMatch(result.message, /Kick muted/);
  const snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks[0]?.mute, true);
  await adapter.disconnect();
});

test("native adapter pauses between transport record and play in one operation", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    { inputPort: "in", outputPort: "out", recordSettleMs: 40 },
    port,
  );
  await adapter.connect();
  const operation = operationWithChanges();
  operation.changes = [
    { kind: "transport", command: "record" },
    { kind: "transport", command: "play" },
  ];
  const startedAt = Date.now();
  const result = await adapter.execute(operation);
  assert.equal(result.status, "committed");
  assert.ok(Date.now() - startedAt >= 30, "play must wait for the record latch to settle");
  assert.deepEqual(port.sent.slice(0, 8), [
    [0xb0, 0x0f, 14],
    [0xb0, 0x2f, 0x45],
    [0xb0, 0x0f, 14],
    [0xb0, 0x2f, 0x05],
    [0xb0, 0x0f, 14],
    [0xb0, 0x2f, 0x44],
    [0xb0, 0x0f, 14],
    [0xb0, 0x2f, 0x04],
  ]);
  await adapter.disconnect();
});

test("native adapter refuses unsupported changes instead of claiming execution", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter({ inputPort: "in", outputPort: "out" }, port);
  await adapter.connect();
  const operation = operationWithChanges();
  operation.changes = [{ kind: "rename", trackId: "tr_lead", name: "Vocal" }];

  const result = await adapter.execute(operation);
  assert.equal(result.status, "refused");
  assert.equal(port.sent.length, 0);
  await adapter.disconnect();
});

test("native adapter replies to a Pro Tools HUI ping and ignores real notes", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    { inputPort: "in", outputPort: "out", pingIntervalMs: 10_000 },
    port,
  );
  await adapter.connect();

  port.receive([0x90, 0x00, 0x00]);
  assert.deepEqual(port.sent, [[0x90, 0x00, 0x7f]]);

  port.receive([0x90, 0x00, 0x7f]);
  port.receive([0x90, 0x3c, 0x7f]);
  port.receive([0x80, 0x00, 0x00]);
  assert.deepEqual(port.sent, [[0x90, 0x00, 0x7f]]);
  await adapter.disconnect();
});

test("native adapter consumes HUI feedback into the current bank snapshot", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter({ inputPort: "in", outputPort: "out" }, port);
  await adapter.connect();
  port.receive([0xb0, 0x0c, 0]);
  port.receive([0xb0, 0x2c, 0x42]);

  const snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks[0]?.mute, true);
  await adapter.disconnect();
});

test("native adapter automates an existing send slot and consumes meter/send feedback", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    { inputPort: "in", outputPort: "out", sendStepDb: 0.5, bankOffset: 8 },
    port,
  );
  await adapter.connect();

  const operation = operationWithChanges();
  operation.changes = [{ kind: "send", trackId: "tr_gtrl", dest: "tr_gtrbus", db: -3 }];
  const result = await adapter.execute(operation);
  assert.equal(result.status, "committed");
  assert.deepEqual(port.sent.slice(0, 5), [
    [0xb0, 0x0f, 11],
    [0xb0, 0x2f, 0x47],
    [0xb0, 0x0f, 11],
    [0xb0, 0x2f, 0x07],
    [0xb0, 0x41, 0x3a],
  ]);

  port.receive([0xa0, 1, 0x0b]);
  port.receive([0xa0, 1, 0x1e]);
  port.receive([0xb0, 0x11, 0x50]);
  const snapshot = await adapter.snapshot();
  const track = snapshot.tracks.find((candidate) => candidate.id === "tr_gtrl");
  assert.equal(track?.meterLeftDb, -16);
  assert.equal(track?.meterRightDb, -4);
  assert.equal(track?.sends[0]?.db, -60 + (0x50 / 127) * 72);
  const verification = await adapter.verify(operation);
  assert.match(verification.observed, /Gtr L/);
  await adapter.disconnect();
});

function takeOperation(trackId = "tr_lead"): Operation {
  const operation = operationWithChanges();
  operation.id = "op_hui_take_test";
  operation.trackId = trackId;
  operation.changes = [
    { kind: "arm", trackId, enabled: true },
    { kind: "transport", command: "record" },
    { kind: "transport", command: "play" },
  ];
  return operation;
}

function armFeedback(port: FakeMidiPort, zone = 0): void {
  port.receive([0xb0, 0x0c, zone]);
  port.receive([0xb0, 0x2c, 0x47]);
}

function recordFeedback(port: FakeMidiPort): void {
  port.receive([0xb0, 0x0c, 14]);
  port.receive([0xb0, 0x2c, 0x45]);
}

function playFeedback(port: FakeMidiPort): void {
  port.receive([0xb0, 0x0c, 14]);
  port.receive([0xb0, 0x2c, 0x44]);
}

function pressedSwitches(port: FakeMidiPort): number[] {
  return port.sent
    .filter((message) => message[0] === 0xb0 && message[1] === 0x2f && (message[2] ?? 0) >= 0x40)
    .map((message) => message[2] ?? 0);
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("native adapter sets button state from LED feedback instead of toggling on repeated ON messages", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    { inputPort: "in", outputPort: "out", ledHoldMs: 80 },
    port,
  );
  await adapter.connect();

  port.receive([0xb0, 0x0c, 0]);
  port.receive([0xb0, 0x2c, 0x42]);
  port.receive([0xb0, 0x2c, 0x42]);
  let snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks[0]?.mute, true, "a repeated ON must not toggle mute off");
  port.receive([0xb0, 0x2c, 0x02]);
  snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks[0]?.mute, false);

  port.receive([0xb0, 0x2c, 0x43]);
  port.receive([0xb0, 0x2c, 0x43]);
  snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks[0]?.solo, true, "a repeated ON must not toggle solo off");
  port.receive([0xb0, 0x2c, 0x03]);

  armFeedback(port);
  armFeedback(port);
  snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks[0]?.arm, true, "a repeated arm ON must not toggle arm off");

  // A blink OFF phase between ON pulses keeps the armed state during the hold.
  await wait(15);
  port.receive([0xb0, 0x0c, 0]);
  port.receive([0xb0, 0x2c, 0x07]);
  snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks[0]?.arm, true);
  await wait(100);
  snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks[0]?.arm, false, "arm clears after the blink hold expires with no more ON feedback");
  await adapter.disconnect();
});

test("take start waits for arm, record, and play LED feedback before committing", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    {
      inputPort: "in",
      outputPort: "out",
      bankOffset: 8,
      armConfirmMs: 80,
      recordConfirmMs: 80,
      playConfirmMs: 80,
    },
    port,
  );
  await adapter.connect();

  const pending = adapter.execute(takeOperation());
  await wait(10);
  assert.deepEqual(pressedSwitches(port), [0x47], "only the arm press is sent until its LED confirms");
  armFeedback(port, 5);
  await wait(15);
  assert.deepEqual(pressedSwitches(port), [0x47, 0x45], "record is sent only after arm feedback");
  recordFeedback(port);
  await wait(10);
  assert.deepEqual(pressedSwitches(port), [0x47, 0x45, 0x44], "play is sent as soon as record feedback confirms, with no fixed settle wait");
  playFeedback(port);
  const result = await pending;
  assert.equal(result.status, "committed");
  assert.match(result.message, /confirmed HUI record-arm, transport record, and play/i);
  const snapshot = await adapter.snapshot();
  assert.equal(snapshot.tracks.find((track) => track.id === "tr_lead")?.arm, true);
  await adapter.disconnect();
});

test("an already armed track is skipped with no arm press and no arm pulse wait", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    {
      inputPort: "in",
      outputPort: "out",
      bankOffset: 8,
      armConfirmMs: 80,
      recordConfirmMs: 80,
      playConfirmMs: 80,
    },
    port,
  );
  await adapter.connect();
  armFeedback(port, 5);

  const pending = adapter.execute(takeOperation());
  await wait(10);
  assert.deepEqual(pressedSwitches(port), [0x45], "no arm press and record is sent at once");
  recordFeedback(port);
  await wait(10);
  playFeedback(port);
  const result = await pending;
  assert.equal(result.status, "committed");
  assert.deepEqual(pressedSwitches(port), [0x45, 0x44]);
  await adapter.disconnect();
});

test("take start skips the arm press and record press when Pro Tools state already confirms them", async () => {
  const port = new FakeMidiPort();
  const calls: string[] = [];
  const adapter = createProToolsHuiAdapter(
    {
      inputPort: "in",
      outputPort: "out",
      bankOffset: 8,
      takeState: {
        isTrackRecordEnabled: async (trackName) => {
          calls.push(`track:${trackName}`);
          return true;
        },
        isTransportRecordArmed: async () => {
          calls.push("transport");
          return true;
        },
      },
    },
    port,
  );
  await adapter.connect();

  const startedAt = Date.now();
  const pending = adapter.execute(takeOperation());
  await wait(80);
  assert.deepEqual(pressedSwitches(port), [0x44], "only play is sent; Pro Tools state already confirmed arm and record");
  playFeedback(port);
  const result = await pending;
  assert.equal(result.status, "committed");
  assert.match(result.message, /confirmed HUI record-arm, transport record, and play/i);
  assert.ok(Date.now() - startedAt < 500, "the default 1500 ms LED timeouts are not hit");
  assert.ok(calls.includes("track:Lead Vocal"));
  assert.ok(calls.includes("transport"));
  await adapter.disconnect();
});

test("take start uses direct PTSL arm and transport when available without HUI button presses", async () => {
  const port = new FakeMidiPort();
  let trackArmed = false;
  let transportArmed = false;
  let playing = false;
  const calls: string[] = [];
  const adapter = createProToolsHuiAdapter(
    {
      inputPort: "in",
      outputPort: "out",
      bankOffset: 8,
      takeState: {
        isTrackRecordEnabled: async () => trackArmed,
        isTransportRecordArmed: async () => transportArmed,
        setTrackRecordEnabled: async (trackName) => {
          calls.push(`arm:${trackName}`);
          trackArmed = true;
          return { ok: true, message: "armed" };
        },
        setTransportRecordArmed: async (armed) => {
          calls.push(`record:${armed}`);
          transportArmed = armed;
          return { ok: true, message: "record" };
        },
        setTransportPlaying: async (next) => {
          calls.push(`play:${next}`);
          playing = next;
          return { ok: true, message: "play" };
        },
      },
    },
    port,
  );
  await adapter.connect();

  const result = await adapter.execute(takeOperation());
  assert.equal(result.status, "committed");
  assert.match(result.message, /confirmed record-arm, transport record, and play/i);
  assert.equal(playing, true);
  assert.deepEqual(pressedSwitches(port), [], "no HUI arm, record, or play press is sent");
  assert.deepEqual(calls, ["arm:Lead Vocal", "record:true", "play:true"]);
  await adapter.disconnect();
});

test("take start sends one fallback arm press and refuses with a clear message when arm never confirms", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    {
      inputPort: "in",
      outputPort: "out",
      bankOffset: 8,
      armConfirmMs: 25,
      recordConfirmMs: 25,
      playConfirmMs: 25,
    },
    port,
  );
  await adapter.connect();

  const result = await adapter.execute(takeOperation());
  assert.equal(result.status, "refused");
  assert.match(result.message, /did not confirm record-arm on Lead Vocal/i);
  assert.deepEqual(pressedSwitches(port), [0x47, 0x47], "arm is retried once, then reported");
  assert.equal(pressedSwitches(port).some((value) => value === 0x45 || value === 0x44), false);
  await adapter.disconnect();
});

test("a stop during the arm wait cancels the take without sending record or play", async () => {
  const port = new FakeMidiPort();
  const adapter = createProToolsHuiAdapter(
    {
      inputPort: "in",
      outputPort: "out",
      bankOffset: 8,
      armConfirmMs: 500,
      recordConfirmMs: 500,
      playConfirmMs: 500,
    },
    port,
  );
  await adapter.connect();
  const abort = new AbortController();
  const pending = adapter.execute(takeOperation(), abort.signal);
  await wait(10);
  assert.deepEqual(pressedSwitches(port), [0x47]);
  abort.abort();
  const result = await pending;
  assert.equal(result.status, "cancelled");
  assert.deepEqual(pressedSwitches(port), [0x47], "record and play must not be sent after cancel");
  await adapter.disconnect();
});

function operationWithChanges(): Operation {
  return {
    id: "op_hui_test",
    intent: "Mute and raise Lead Vocal",
    summary: "Mute and raise Lead Vocal",
    trackId: "tr_kick",
    mechanism: "control_surface",
    cap: 2,
    precision: "COARSE",
    verifyClass: "V1",
    changes: [
      { kind: "mute", trackId: "tr_kick", enabled: true },
      { kind: "volume", trackId: "tr_kick", deltaDb: 1 },
    ],
    preconditions: [],
    toleranceDb: 1,
    reversibility: true,
    approval: "user",
    autoSafe: false,
    phase: "propose",
  };
}
