import test from "node:test";
import assert from "node:assert/strict";
import { parseVoiceCommand } from "./voice-commands.ts";
import {
  createVoiceTakeController,
  type VoiceTakeSurface,
} from "./voice-take-controller.ts";
import type { AdapterExecutionResult } from "../udawca/adapter.ts";
import type { Operation, SessionState } from "./types.ts";
import { cloneSession, createDemoSession } from "./session.ts";

class FakeSurface implements VoiceTakeSurface {
  connectedFlag = true;
  sessionState: SessionState = createDemoSession();
  offset = 0;
  readonly banks: number[] = [];
  readonly operations: Operation[] = [];
  readonly results: AdapterExecutionResult[] = [];

  connected(): boolean {
    return this.connectedFlag;
  }

  session(): SessionState {
    return this.sessionState;
  }

  bankOffset(): number {
    return this.offset;
  }

  bank(delta: -1 | 1): void {
    this.banks.push(delta);
    this.offset += delta * 8;
  }

  async execute(operation: Operation): Promise<AdapterExecutionResult> {
    this.operations.push(operation);
    const queued = this.results.shift();
    if (queued) return queued;
    return {
      operationId: operation.id,
      status: "committed",
      completedChanges: operation.changes.length,
      totalChanges: operation.changes.length,
      message: "HUI messages sent.",
    };
  }
}

function setup(now = 1_000) {
  const surface = new FakeSurface();
  const controller = createVoiceTakeController({ surface, now: () => now });
  return { surface, controller };
}

test("voice command parser requires the Helix wake prefix and known phrases", () => {
  assert.deepEqual(parseVoiceCommand("Helix, record take"), {
    kind: "start_take",
    phrase: "record take",
  });
  assert.deepEqual(parseVoiceCommand("helix record"), { kind: "start_take", phrase: "record" });
  assert.deepEqual(parseVoiceCommand("HELIX, new take!"), {
    kind: "new_take",
    phrase: "new take",
  });
  assert.deepEqual(parseVoiceCommand("Helix, stop"), { kind: "stop_take", phrase: "stop" });
  assert.deepEqual(parseVoiceCommand("Helix, stop recording."), {
    kind: "stop_take",
    phrase: "stop recording",
  });

  assert.equal(parseVoiceCommand("record take"), null);
  assert.equal(parseVoiceCommand("Helix"), null);
  assert.equal(parseVoiceCommand("Helix, record take now"), null);
  assert.equal(parseVoiceCommand("Helix, mute the vocal"), null);
  assert.equal(parseVoiceCommand(""), null);
});

test("record take banks to the vocal track and sends record-arm, transport record, and play", async () => {
  const { surface, controller } = setup();
  const result = await controller.handleText("Helix, record take");

  assert.equal(result.outcome, "started");
  assert.equal(result.state.recording, true);
  assert.equal(result.state.takeNumber, 1);
  assert.equal(result.state.active?.trackId, "tr_lead");
  assert.equal(result.state.active?.trackName, "Lead Vocal");
  assert.equal(result.state.active?.startedAt, 1_000);
  assert.deepEqual(surface.banks, [1]);
  assert.equal(surface.offset, 8);
  assert.equal(surface.operations.length, 1);
  assert.deepEqual(surface.operations[0]?.changes, [
    { kind: "arm", trackId: "tr_lead", enabled: true },
    { kind: "transport", command: "record" },
    { kind: "transport", command: "play" },
  ]);
});

test("record commands while recording are ignored until new take or stop", async () => {
  const { surface, controller } = setup();
  await controller.handleText("Helix, record take");
  const again = await controller.handleText("Helix, record");
  assert.equal(again.outcome, "ignored");
  assert.equal(again.state.recording, true);
  assert.equal(surface.operations.length, 1);
  assert.match(again.message, /already recording/i);
});

test("new take stops the current take and starts a fresh take on the vocal track", async () => {
  const { surface, controller } = setup(2_000);
  await controller.handleText("Helix, record take");
  const result = await controller.handleText("Helix, new take");

  assert.equal(result.outcome, "started");
  assert.equal(result.state.recording, true);
  assert.equal(result.state.takeNumber, 2);
  assert.equal(result.state.active?.number, 2);
  assert.equal(result.state.finished.length, 1);
  assert.equal(result.state.finished[0]?.number, 1);
  assert.equal(result.state.finished[0]?.status, "finished");
  assert.equal(result.state.finished[0]?.endReason, "new_take");
  assert.equal(result.state.finished[0]?.trackId, "tr_lead");
  assert.equal(result.state.finished[0]?.endedAt, 2_000);
  assert.equal(surface.operations.length, 3);
  assert.deepEqual(surface.operations[1]?.changes, [{ kind: "transport", command: "stop" }]);
  assert.deepEqual(surface.operations[2]?.changes, [
    { kind: "arm", trackId: "tr_lead", enabled: true },
    { kind: "transport", command: "record" },
    { kind: "transport", command: "play" },
  ]);
});

test("stop finishes the active take and keeps it on the vocal track", async () => {
  const { surface, controller } = setup(3_000);
  await controller.handleText("Helix, record take");
  const result = await controller.handleText("Helix, stop");

  assert.equal(result.outcome, "finished");
  assert.equal(result.state.recording, false);
  assert.equal(result.state.active, undefined);
  assert.equal(result.state.finished.length, 1);
  assert.equal(result.state.finished[0]?.trackId, "tr_lead");
  assert.equal(result.state.finished[0]?.endReason, "stop");
  assert.equal(surface.operations.length, 2);
  assert.deepEqual(surface.operations[1]?.changes, [{ kind: "transport", command: "stop" }]);

  const again = await controller.handleText("Helix, stop");
  assert.equal(again.outcome, "ignored");
  assert.equal(surface.operations.length, 2);
});

test("no wake prefix and unknown phrases never touch the HUI surface", async () => {
  const { surface, controller } = setup();
  const result = await controller.handleText("record take");
  assert.equal(result.handled, false);
  assert.equal(result.outcome, "ignored");
  assert.equal(surface.operations.length, 0);
  assert.equal(surface.banks.length, 0);
});

test("take start is refused without HUI bytes when there is no vocal track in the model", async () => {
  const { surface, controller } = setup();
  surface.sessionState = cloneSession(createDemoSession());
  surface.sessionState.tracks = surface.sessionState.tracks.filter(
    (track) => !/vocal|vox/i.test(track.name),
  );

  const result = await controller.handleText("Helix, record take");
  assert.equal(result.outcome, "refused");
  assert.equal(result.state.recording, false);
  assert.equal(surface.operations.length, 0);
  assert.equal(surface.banks.length, 0);
  assert.match(result.message, /HUI cannot create or name a track/i);
});

test("take start is refused without HUI bytes when the adapter is disconnected", async () => {
  const { surface, controller } = setup();
  surface.connectedFlag = false;

  const result = await controller.handleText("Helix, record take");
  assert.equal(result.outcome, "refused");
  assert.equal(result.state.recording, false);
  assert.equal(surface.operations.length, 0);
  assert.match(result.message, /not connected/i);
});

test("a refused HUI execution does not mark a take as recording", async () => {
  const { surface, controller } = setup();
  surface.results.push({
    operationId: "op_refused",
    status: "refused",
    completedChanges: 0,
    totalChanges: 3,
    message: "HUI adapter is not connected or has gone stale.",
  });

  const result = await controller.handleText("Helix, record take");
  assert.equal(result.outcome, "refused");
  assert.equal(result.state.recording, false);
  assert.equal(result.state.takeNumber, 0);
  assert.match(result.message, /did not accept record arm/i);
});

test("a refused stop keeps the active take so stop can be retried", async () => {
  const { surface, controller } = setup();
  await controller.handleText("Helix, record take");
  surface.results.push({
    operationId: "op_stop_refused",
    status: "refused",
    completedChanges: 0,
    totalChanges: 1,
    message: "HUI input has gone stale.",
  });

  const result = await controller.handleText("Helix, stop");
  assert.equal(result.outcome, "refused");
  assert.equal(result.state.recording, true);
  assert.equal(result.state.finished.length, 0);
});
