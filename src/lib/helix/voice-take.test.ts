import test from "node:test";
import assert from "node:assert/strict";
import { parseVoiceCommand, parseVoiceCommandDetailed, VOICE_TRACKS } from "./voice-commands.ts";
import {
  createVoiceTakeController,
  type VoiceTakeClip,
  type VoiceTakeMoveRequest,
  type VoiceTakeMoveResult,
  type VoiceTakeMover,
  type VoiceTakeSurface,
  type VoiceTakeTimeline,
  type VoiceTakeTimelineResult,
} from "./voice-take-controller.ts";
import type { AdapterExecutionResult } from "../udawca/adapter.ts";
import type { Operation, SessionState } from "./types.ts";
import { cloneSession, createDemoSession } from "./session.ts";

function withMicrophoneTrack(session: SessionState = createDemoSession()): SessionState {
  const next = cloneSession(session);
  const template = next.tracks.find((track) => track.id === "tr_lead") ?? next.tracks[0]!;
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
  next.tracks = [
    makeTrack("tr_instrumental", 0, "Instrumental", "stereo", "Inst"),
    makeTrack("tr_microphone", 1, "Microphone"),
    makeTrack("tr_lead", 2, "Lead Vocal"),
    makeTrack("tr_double", 3, "Double"),
    makeTrack("tr_adlibs", 4, "AdLibs", "stereo", "libz"),
    makeTrack("tr_harm", 5, "Harmony"),
  ];
  return next;
}

function withSixTrackModel(session: SessionState = createDemoSession()): SessionState {
  const next = withMicrophoneTrack(session);
  const template = next.tracks.find((track) => track.id === "tr_lead") ?? next.tracks[0]!;
  for (const name of ["Double", "AdLibs", "Harmony", "Instrumental"]) {
    if (!next.tracks.some((track) => track.name === name)) {
      next.tracks.push({
        ...structuredClone(template),
        id: `tr_${name.toLowerCase()}`,
        index: next.tracks.length,
        name,
        clips: [],
        takes: [],
        sends: [],
        automation: [],
        plugins: [],
      });
    }
  }
  return next;
}

class FakeSurface implements VoiceTakeSurface {
  connectedFlag = true;
  sessionState: SessionState = withMicrophoneTrack();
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

  async execute(operation: Operation, _signal?: AbortSignal): Promise<AdapterExecutionResult> {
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

class DeferredSurface extends FakeSurface {
  release: ((status: "committed" | "refused" | "cancelled") => void) | undefined;
  lastSignal: AbortSignal | undefined;

  override async execute(operation: Operation, signal?: AbortSignal): Promise<AdapterExecutionResult> {
    this.operations.push(operation);
    this.lastSignal = signal;
    return await new Promise<AdapterExecutionResult>((resolve) => {
      let settled = false;
      const finish = (status: "committed" | "refused" | "cancelled") => {
        if (settled) return;
        settled = true;
        resolve({
          operationId: operation.id,
          status,
          completedChanges: status === "committed" ? operation.changes.length : 0,
          totalChanges: operation.changes.length,
          message:
            status === "committed"
              ? "Pro Tools confirmed HUI record-arm, transport record, and play."
              : status === "cancelled"
                ? "Execution cancelled before HUI dispatch."
                : "Pro Tools did not confirm record-arm.",
        });
      };
      this.release = (status = "committed") => finish(status);
      if (signal?.aborted) {
        finish("cancelled");
        return;
      }
      signal?.addEventListener("abort", () => finish("cancelled"), { once: true });
    });
  }
}

class FakeMover implements VoiceTakeMover {
  readonly calls: VoiceTakeMoveRequest[] = [];
  readonly results: VoiceTakeMoveResult[] = [];

  async moveTakeClip(request: VoiceTakeMoveRequest): Promise<VoiceTakeMoveResult> {
    this.calls.push(request);
    const queued = this.results.shift();
    if (queued) return queued;
    return {
      ok: true,
      fromTrack: request.fromTrack,
      toTrack: request.toTrack,
      message: `Clip moved from ${request.fromTrack} to ${request.toTrack}.`,
    };
  }
}

class FakeTimeline implements VoiceTakeTimeline {
  position = 48_000;
  clips: VoiceTakeClip[] = [];
  recordMode = "RMode_Normal";
  failRecordMode = false;
  positionsSet: number[] = [];
  modesSet: string[] = [];
  transportState = "TState_TransportPlaying";

  private ok<T>(value: T, message = "Fake PTSL ok."): VoiceTakeTimelineResult<T> {
    return { ok: true, value, message };
  }

  async readPosition(): Promise<VoiceTakeTimelineResult<number>> {
    return this.ok(this.position);
  }

  async setPosition(position: number): Promise<VoiceTakeTimelineResult<number>> {
    this.positionsSet.push(position);
    this.position = position;
    return this.ok(position);
  }

  async listClips(): Promise<VoiceTakeTimelineResult<VoiceTakeClip[]>> {
    return this.ok(this.clips.map((clip) => ({ ...clip })));
  }

  async getRecordMode(): Promise<VoiceTakeTimelineResult<string>> {
    return this.ok(this.recordMode);
  }

  async setRecordMode(mode: string): Promise<VoiceTakeTimelineResult<string>> {
    this.modesSet.push(mode);
    if (this.failRecordMode) {
      return { ok: false, message: "Record mode change refused.", error: "Record mode change refused." };
    }
    this.recordMode = mode;
    return this.ok(mode);
  }

  async getTransportState(): Promise<VoiceTakeTimelineResult<string>> {
    return this.ok(this.transportState);
  }
}

function setup(
  now = 1_000,
  mover: VoiceTakeMover | null = new FakeMover(),
  timeline?: FakeTimeline,
  logs?: string[],
) {
  const surface = new FakeSurface();
  const controller = createVoiceTakeController({
    surface,
    now: () => now,
    mover: mover ?? undefined,
    timeline,
    onLog: (message) => logs?.push(message),
  });
  return { surface, controller, mover: mover as FakeMover | null };
}

test("voice command parser requires the Helix wake prefix and known phrases", () => {
  assert.deepEqual(parseVoiceCommand("Helix, record take"), {
    kind: "start_take",
    action: "record",
    phrase: "record take",
    object: { kind: "take" },
    modifiers: [],
  });
  assert.deepEqual(parseVoiceCommand("helix record"), {
    kind: "start_take",
    action: "record",
    phrase: "record",
    modifiers: [],
  });
  assert.deepEqual(parseVoiceCommand("HELIX, new take!"), {
    kind: "new_take",
    action: "new_take",
    phrase: "new take",
    modifiers: [],
  });
  assert.deepEqual(parseVoiceCommand("Helix, stop"), {
    kind: "stop_take",
    action: "stop",
    phrase: "stop",
    modifiers: [],
  });
  assert.equal(parseVoiceCommand("Helix, stop recording.")?.kind, "stop_take");
  assert.deepEqual(parseVoiceCommand("Helix, stop recording."), {
    kind: "stop_take",
    action: "stop",
    phrase: "stop recording",
    object: { kind: "take" },
    modifiers: [],
  });
  assert.deepEqual(parseVoiceCommand("Helix, keep take."), {
    kind: "keep_take",
    action: "keep",
    phrase: "keep take",
    object: { kind: "take" },
    modifiers: [],
  });
  assert.deepEqual(parseVoiceCommand("HELIX, scrap take!"), {
    kind: "scrap_take",
    action: "scrap",
    phrase: "scrap take",
    object: { kind: "take" },
    modifiers: [],
  });

  assert.equal(parseVoiceCommand("record take"), null);
  assert.equal(parseVoiceCommand("Helix"), null);
  assert.equal(parseVoiceCommand("Helix, record take now"), null);
  assert.equal(parseVoiceCommand("Helix, mute the vocal"), null);
  assert.equal(parseVoiceCommand(""), null);
});

test("voice command parser accepts narrow mishearings of take after record", () => {
  for (const phrase of ["take", "takes", "taken", "takin'", "cake", "tape", "dake", "tech"]) {
    const command = parseVoiceCommand(`Helix, record ${phrase}.`);
    assert.equal(command?.kind, "start_take", phrase);
    assert.equal(command?.phrase, `record ${phrase.replace("'", "")}`, phrase);
    assert.deepEqual(command?.object, { kind: "take" }, phrase);
  }
  assert.equal(parseVoiceCommand("Helix, record")?.kind, "start_take");
});

test("voice command parser rejects extra words after record and keeps the wake word strict", () => {
  for (const text of [
    "Helix, record cake now",
    "Helix, record take please",
    "Helix, record tech support",
    "Helix, record plate",
    "Felix, record cake",
    "record cake",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
});

test("record action accepts a destination track as its object or on/to modifier", () => {
  for (const text of [
    "Helix, record take on Instrumental",
    "Helix, record on Instrumental",
    "Helix, record to the double",
    "Helix, record instrumental",
    "Helix, record the instrumental",
    "Helix, record take on lead vocal",
    "Helix, record take on vocal",
  ]) {
    const command = parseVoiceCommand(text);
    assert.equal(command?.kind, "start_take", text);
    assert.ok(command?.destinationTrack, text);
  }
  assert.equal(parseVoiceCommand("Helix, record take on Instrumental")?.destinationTrack, "Instrumental");
  assert.equal(parseVoiceCommand("Helix, record take on vocal")?.destinationTrack, "Lead Vocal");
  assert.equal(parseVoiceCommand("Helix, record take on Microphone"), null);
  assert.equal(parseVoiceCommand("Helix, record take on Banana"), null);
  assert.equal(parseVoiceCommand("Helix, record take on Instrumental on AdLibs"), null);
});

test("voice command parser accepts close stop variants and rejects unrelated stop words", () => {
  for (const phrase of ["stop", "stop take", "stop recording", "finish take", "stop it", "stoppit"]) {
    assert.equal(parseVoiceCommand(`Helix, ${phrase}.`)?.kind, "stop_take", phrase);
  }
  for (const text of [
    "Helix, stop the instrumental",
    "Helix, stop instrumental",
    "Helix, stop on Instrumental",
    "Helix, stop again",
    "Helix, stop from the top",
    "Helix, stop it now",
    "Helix, stopper",
    "Helix, stop and go",
    "Felix, stop",
    "stop",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
});

test("keep and scrap accept take objects, and keep accepts a destination track", () => {
  assert.deepEqual(parseVoiceCommand("Helix, keep"), {
    kind: "keep_take",
    action: "keep",
    phrase: "keep",
    modifiers: [],
  });
  assert.equal(parseVoiceCommand("Helix, scrap")?.kind, "scrap_take");
  assert.equal(parseVoiceCommand("Helix, keep take to Double")?.destinationTrack, "Double");
  assert.equal(parseVoiceCommand("Helix, keep the take on harmony")?.destinationTrack, "Harmony");
  assert.equal(parseVoiceCommand("Helix, keep to vocal")?.destinationTrack, "Lead Vocal");
  assert.equal(parseVoiceCommand("Helix, keep the instrumental")?.destinationTrack, "Instrumental");
  assert.equal(parseVoiceCommand("Helix, keep take to Microphone"), null);
  assert.equal(parseVoiceCommand("Helix, keep take to Narnia"), null);
  for (const text of [
    "Helix, keep take again",
    "Helix, keep take from the top",
    "Helix, scrap take on Instrumental",
    "Helix, scrap the instrumental",
    "Helix, scrap take to Double",
    "Helix, scrap take again",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
  for (const text of [
    "keep take",
    "scrap take",
    "Felix, keep take",
    "Felix, scrap take",
    "Helix, keep the",
    "Helix, keep taking",
    "Helix, scrap booking",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
});

test("voice command parser accepts relaxed and slurred phrase variants after a clear wake word", () => {
  const cases: Array<[string, string]> = [
    ["start_take", "Helix, record take."],
    ["start_take", "Hey Helix, record."],
    ["start_take", "Okay Helix, recor take."],
    ["start_take", "Um Helix, record a take."],
    ["start_take", "Helix, record the take."],
    ["start_take", "Helix, record tape."],
    ["new_take", "Helix, nu take."],
    ["new_take", "Helix, new tape."],
    ["stop_take", "Helix, stoppit."],
    ["stop_take", "Helix, stop the take."],
    ["stop_take", "Helix, finish take."],
    ["stop_take", "Helix, stop recording."],
    ["keep_take", "Helix, keep the take."],
    ["keep_take", "Helix, keep it."],
    ["keep_take", "Helix, keep that."],
    ["keep_take", "Helix, keep takes."],
    ["scrap_take", "Helix, scrap the take."],
    ["scrap_take", "Helix, scrap a take."],
    ["scrap_take", "Helix, scrap it."],
    ["scrap_take", "Helix, scrap that."],
    ["retry_take", "Helix, punchit."],
    ["retry_take", "Helix, punchin."],
    ["retry_take", "Helix, punch it in."],
    ["retry_take", "Helix, one more time."],
    ["retry_take", "Helix, one more tim."],
    ["retry_take", "Helix, run that back."],
    ["retry_take", "Helix, one more try."],
    ["play_take", "Helix, play it back."],
    ["play_take", "Helix, playback."],
    ["play_take", "Helix, playing it back."],
    ["play_take", "Helix, play that back."],
    ["play_take", "Helix, lemme hear it."],
    ["play_take", "Helix, let me here that."],
    ["play_take", "Helix, let me hear it."],
  ];
  const fillers = new Set(["hey", "ok", "okay", "uh", "um", "so", "yo"]);
  for (const [kind, text] of cases) {
    const tokens = text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ");
    while (fillers.has(tokens[0]!)) tokens.shift();
    assert.equal(tokens.shift(), "helix", text);
    const command = parseVoiceCommand(text);
    assert.equal(command?.kind, kind, text);
    assert.equal(command?.phrase, tokens.join(" "), text);
  }
});

test("plain conversation and lyrics containing command words without a leading Helix wake must not fire", () => {
  for (const text of [
    "I think we should punch it one more time.",
    "Can you play that back for me?",
    "Let me hear it again.",
    "We need to record the instrumental tomorrow.",
    "Stop the car at the corner.",
    "One more time and then we go.",
    "He said let me hear it.",
    "Punch in at nine.",
    "Record take two after lunch.",
    "Keep take out of this conversation.",
    "Scrap that idea.",
    "She said Helix, record take.",
    "I told him Helix, punch it was the phrase.",
    "Felix, record take.",
    "Felix, let me hear it.",
    "[BLANK_AUDIO]",
    "(laughs) stop stop stop",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
});

test("Pro Tools playback transcript noise with command words must not fire", () => {
  for (const text of [
    "Play that back, play it back, let me hear it.",
    "One more time, one more try, run it back.",
    "Punch it, punch in, keep take, scrap take.",
    "Record take, new take, stop, stop recording.",
    "I keep the take and let me hear that song again.",
    "Well, stop the take and play it back, one more time.",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
});

test("record take uses only the Microphone track and sends record-arm, transport record, and play", async () => {
  const { surface, controller, mover } = setup();
  const result = await controller.handleText("Helix, record take");

  assert.equal(result.outcome, "started");
  assert.equal(result.state.recording, true);
  assert.equal(result.state.takeNumber, 1);
  assert.equal(result.state.active?.trackId, "tr_microphone");
  assert.equal(result.state.active?.trackName, "Microphone");
  assert.equal(result.state.active?.startedAt, 1_000);
  assert.deepEqual(surface.banks, []);
  assert.equal(surface.offset, 0);
  assert.equal(surface.operations.length, 1);
  assert.equal(surface.operations[0]?.trackId, "tr_microphone");
  assert.match(result.message, /on Microphone/);
  assert.deepEqual(surface.operations[0]?.changes, [
    { kind: "arm", trackId: "tr_microphone", enabled: true },
    { kind: "transport", command: "record" },
    { kind: "transport", command: "play" },
  ]);
  assert.equal(mover?.calls.length, 0);
});

test("record commands while recording are ignored until new take, stop, keep, or scrap", async () => {
  const { surface, controller } = setup();
  await controller.handleText("Helix, record take");
  const again = await controller.handleText("Helix, record");
  assert.equal(again.outcome, "ignored");
  assert.equal(again.state.recording, true);
  assert.equal(surface.operations.length, 1);
  assert.match(again.message, /already recording/i);
});

test("new take stops the current take and starts a fresh take on the Microphone track", async () => {
  const { surface, controller, mover } = setup(2_000);
  await controller.handleText("Helix, record take");
  const result = await controller.handleText("Helix, new take");

  assert.equal(result.outcome, "started");
  assert.equal(result.state.recording, true);
  assert.equal(result.state.takeNumber, 2);
  assert.equal(result.state.active?.number, 2);
  assert.equal(result.state.active?.trackId, "tr_microphone");
  assert.equal(result.state.active?.trackName, "Microphone");
  assert.equal(result.state.finished.length, 1);
  assert.equal(result.state.finished[0]?.number, 1);
  assert.equal(result.state.finished[0]?.status, "finished");
  assert.equal(result.state.finished[0]?.endReason, "new_take");
  assert.equal(result.state.finished[0]?.trackId, "tr_microphone");
  assert.equal(result.state.finished[0]?.endedAt, 2_000);
  assert.equal(surface.operations.length, 3);
  assert.deepEqual(surface.operations[1]?.changes, [{ kind: "transport", command: "stop" }]);
  assert.deepEqual(surface.operations[2]?.changes, [
    { kind: "arm", trackId: "tr_microphone", enabled: true },
    { kind: "transport", command: "record" },
    { kind: "transport", command: "play" },
  ]);
  assert.equal(mover?.calls.length, 0);
});

test("stop finishes the active take on Microphone and leaves it waiting for approval", async () => {
  const { surface, controller, mover } = setup(3_000);
  await controller.handleText("Helix, record take");
  const result = await controller.handleText("Helix, stop");

  assert.equal(result.outcome, "finished");
  assert.equal(result.state.recording, false);
  assert.equal(result.state.active, undefined);
  assert.equal(result.state.finished.length, 1);
  assert.equal(result.state.finished[0]?.trackId, "tr_microphone");
  assert.equal(result.state.finished[0]?.trackName, "Microphone");
  assert.equal(result.state.finished[0]?.endReason, "stop");
  assert.equal(result.state.finished[0]?.decision, undefined);
  assert.equal(result.state.finished[0]?.movedTo, undefined);
  assert.equal(surface.operations.length, 2);
  assert.deepEqual(surface.operations[1]?.changes, [{ kind: "transport", command: "stop" }]);
  assert.equal(mover?.calls.length, 0);

  const again = await controller.handleText("Helix, stop");
  assert.equal(again.outcome, "ignored");
  assert.equal(surface.operations.length, 2);
});

test("keep take while recording stops transport, marks the take accepted, and moves its clip to Lead Vocal", async () => {
  const { surface, controller, mover } = setup(4_000);
  await controller.handleText("Helix, record take");
  const result = await controller.handleText("Helix, keep take");

  assert.equal(result.outcome, "finished");
  assert.equal(result.state.recording, false);
  assert.equal(result.state.finished.length, 1);
  const record = result.state.finished[0];
  assert.equal(record?.decision, "accepted");
  assert.equal(record?.destinationTrack, "Lead Vocal");
  assert.equal(record?.movedTo, "Lead Vocal");
  assert.equal(record?.moveError, undefined);
  assert.equal(record?.endReason, "keep");
  assert.deepEqual(mover?.calls, [{ fromTrack: "Microphone", toTrack: "Lead Vocal" }]);
  assert.equal(surface.operations.length, 2);
  assert.deepEqual(surface.operations[1]?.changes, [{ kind: "transport", command: "stop" }]);
  assert.match(result.message, /accepted/i);
  assert.match(result.message, /moved from Microphone to Lead Vocal/i);
  assert.equal(result.state.lastMessage, result.message);
  assert.equal(result.move?.ok, true);
});

test("keep take after stop approves the finished take and moves the clip from Microphone to Lead Vocal", async () => {
  const { surface, controller, mover } = setup(5_000);
  await controller.handleText("Helix, record take");
  await controller.handleText("Helix, stop");
  const result = await controller.handleText("Helix, keep take");

  assert.equal(result.outcome, "finished");
  assert.equal(result.state.recording, false);
  assert.equal(result.state.finished[0]?.endReason, "stop");
  assert.equal(result.state.finished[0]?.decision, "accepted");
  assert.equal(result.state.finished[0]?.movedTo, "Lead Vocal");
  assert.deepEqual(mover?.calls, [{ fromTrack: "Microphone", toTrack: "Lead Vocal" }]);
  assert.equal(surface.operations.length, 2, "keep after stop must not send another HUI operation");
  assert.match(result.message, /accepted/i);
  assert.match(result.message, /moved from Microphone to Lead Vocal/i);

  const again = await controller.handleText("Helix, keep take");
  assert.equal(again.outcome, "ignored");
  assert.match(again.message, /already accepted/i);
  assert.deepEqual(mover?.calls, [{ fromTrack: "Microphone", toTrack: "Lead Vocal" }]);
  assert.equal(surface.operations.length, 2);
});

test("scrap take while recording stops transport, marks the take rejected, and never moves the clip", async () => {
  const { surface, controller, mover } = setup(6_000);
  await controller.handleText("Helix, record take");
  const result = await controller.handleText("Helix, scrap take");

  assert.equal(result.outcome, "finished");
  assert.equal(result.state.recording, false);
  const record = result.state.finished[0];
  assert.equal(record?.decision, "rejected");
  assert.equal(record?.destinationTrack, undefined);
  assert.equal(record?.movedTo, undefined);
  assert.equal(record?.moveError, undefined);
  assert.equal(record?.endReason, "scrap");
  assert.equal(mover?.calls.length, 0);
  assert.equal(surface.operations.length, 2);
  assert.deepEqual(surface.operations[1]?.changes, [{ kind: "transport", command: "stop" }]);
  assert.match(result.message, /rejected/i);
  assert.match(result.message, /remains on Microphone/i);
  assert.equal(result.state.lastMessage, result.message);

  const again = await controller.handleText("Helix, scrap take");
  assert.equal(again.outcome, "ignored");
  assert.match(again.message, /already rejected/i);
});

test("scrap take after stop marks the finished take rejected without moving it", async () => {
  const { surface, controller, mover } = setup(7_000);
  await controller.handleText("Helix, record take");
  await controller.handleText("Helix, stop");
  const result = await controller.handleText("Helix, scrap take");

  assert.equal(result.outcome, "finished");
  assert.equal(result.state.finished[0]?.decision, "rejected");
  assert.equal(result.state.finished[0]?.movedTo, undefined);
  assert.equal(mover?.calls.length, 0);
  assert.equal(surface.operations.length, 2);
  assert.match(result.message, /rejected/i);
  assert.match(result.message, /remains on Microphone/i);
});

test("keep take marks the take accepted but reports a failed SDK move and leaves it on Microphone", async () => {
  const { controller, mover } = setup();
  mover?.results.push({
    ok: false,
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
    message: "Pro Tools Scripting server unavailable.",
    error: "Pro Tools Scripting server unavailable.",
  });
  await controller.handleText("Helix, record take");
  const result = await controller.handleText("Helix, keep take");

  assert.equal(result.outcome, "finished");
  const record = result.state.finished[0];
  assert.equal(record?.decision, "accepted");
  assert.equal(record?.destinationTrack, "Lead Vocal");
  assert.equal(record?.movedTo, undefined);
  assert.equal(record?.moveError, "Pro Tools Scripting server unavailable.");
  assert.equal(result.move?.ok, false);
  assert.match(result.message, /accepted/i);
  assert.match(result.message, /clip move to Lead Vocal failed/i);
  assert.match(result.message, /Clip remains on Microphone/i);
  assert.equal(result.state.lastMessage, result.message);
});

test("keep take without an SDK mover marks the take accepted and reports that the move is unavailable", async () => {
  const { controller, mover } = setup(1_000, null);
  await controller.handleText("Helix, record take");
  const result = await controller.handleText("Helix, keep take");

  assert.equal(result.outcome, "finished");
  assert.equal(mover, null);
  const record = result.state.finished[0];
  assert.equal(record?.decision, "accepted");
  assert.equal(record?.movedTo, undefined);
  assert.match(record?.moveError ?? "", /Scripting client is not available/i);
  assert.match(result.message, /accepted/i);
  assert.match(result.message, /failed/i);
  assert.match(result.message, /Clip remains on Microphone/i);
});

test("keep take and scrap take without a take or pending decision are ignored", async () => {
  const { surface, controller, mover } = setup();
  const keep = await controller.handleText("Helix, keep take");
  assert.equal(keep.outcome, "ignored");
  assert.match(keep.message, /No take is recording or waiting for approval/i);
  const scrap = await controller.handleText("Helix, scrap take");
  assert.equal(scrap.outcome, "ignored");
  assert.equal(surface.operations.length, 0);
  assert.equal(mover?.calls.length, 0);
});

test("keep take during the record-arm wait cancels the start and does not move anything", async () => {
  const surface = new DeferredSurface();
  const mover = new FakeMover();
  const controller = createVoiceTakeController({ surface, now: () => 1_000, mover });
  const startPromise = controller.handleText("Helix, record take");
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  const keep = await controller.handleText("Helix, keep take");
  assert.equal(surface.lastSignal?.aborted, true);
  assert.equal(keep.outcome, "cancelled");
  assert.match(keep.message, /cancelled before recording began/i);
  const start = await startPromise;
  assert.equal(start.outcome, "cancelled");
  assert.equal(mover.calls.length, 0);
  assert.equal(controller.state().finished.length, 0);
});

test("no wake prefix and unknown phrases never touch the HUI surface", async () => {
  const { surface, controller } = setup();
  const result = await controller.handleText("record take");
  assert.equal(result.handled, false);
  assert.equal(result.outcome, "ignored");
  assert.equal(surface.operations.length, 0);
  assert.equal(surface.banks.length, 0);
});

test("take start is refused without HUI bytes when there is no Microphone track, even if Lead Vocal exists", async () => {
  const { surface, controller } = setup();
  surface.sessionState = withMicrophoneTrack();
  surface.sessionState.tracks = surface.sessionState.tracks.filter(
    (track) => track.name !== "Microphone",
  );
  assert.ok(surface.sessionState.tracks.some((track) => track.name === "Lead Vocal"));

  const result = await controller.handleText("Helix, record take");
  assert.equal(result.outcome, "refused");
  assert.equal(result.state.recording, false);
  assert.equal(surface.operations.length, 0);
  assert.equal(surface.banks.length, 0);
  assert.match(result.message, /No audio track named Microphone/i);
  assert.match(result.message, /6-track session model/i);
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

test("take stays in starting until HUI confirms and a stop during arm wait cancels cleanly", async () => {
  const surface = new DeferredSurface();
  const controller = createVoiceTakeController({ surface, now: () => 1_000 });
  const startPromise = controller.handleText("Helix, record take");
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  const midway = controller.state();
  assert.equal(midway.recording, false);
  assert.equal(midway.starting?.number, 1);
  assert.equal(midway.starting?.trackName, "Microphone");
  assert.equal(midway.takeNumber, 0);
  assert.equal(midway.active, undefined);
  assert.equal(surface.operations.length, 1);
  assert.ok(surface.lastSignal);
  assert.equal(surface.lastSignal?.aborted, false);

  const stopResult = await controller.handleText("Helix, stop");
  assert.equal(surface.lastSignal?.aborted, true);
  assert.equal(stopResult.outcome, "cancelled");
  assert.match(stopResult.message, /cancelled before recording began/i);
  const startResult = await startPromise;
  assert.equal(startResult.outcome, "cancelled");

  const settled = controller.state();
  assert.equal(settled.recording, false);
  assert.equal(settled.starting, undefined);
  assert.equal(settled.active, undefined);
  assert.equal(settled.finished.length, 0);
  assert.equal(settled.takeNumber, 0);
  assert.equal(surface.operations.length, 1, "stop during arm wait must not send another operation");
});

test("take is marked recording only after HUI feedback confirms record-arm, record, and play", async () => {
  const surface = new DeferredSurface();
  const controller = createVoiceTakeController({ surface, now: () => 2_000 });
  const startPromise = controller.handleText("Helix, record take");
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(controller.state().recording, false);
  assert.equal(controller.state().starting?.number, 1);

  surface.release?.("committed");
  const result = await startPromise;
  assert.equal(result.outcome, "started");
  assert.equal(result.state.recording, true);
  assert.equal(result.state.starting, undefined);
  assert.equal(result.state.takeNumber, 1);
  assert.equal(result.state.active?.status, "recording");
  assert.equal(result.state.active?.trackId, "tr_microphone");
  assert.equal(result.state.active?.startedAt, 2_000);
  assert.match(result.message, /confirmed record-arm/i);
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

test("voice command parser accepts punch and playback phrases with near misses and a strict wake word", () => {
  for (const phrase of [
    "punch",
    "punch it",
    "punch in",
    "punched",
    "punch it in",
    "run it back",
    "one more time",
    "one more try",
    "one more",
    "1 more time",
  ]) {
    const command = parseVoiceCommand(`Helix, ${phrase}.`);
    assert.equal(command?.kind, "retry_take", phrase);
    assert.equal(command?.phrase, phrase, phrase);
  }
  for (const phrase of [
    "play it back",
    "let me hear it",
    "let me hear that",
    "let me here it",
    "play back",
    "play that back",
    "play it",
    "play that",
    "playback",
    "playing back",
    "playing it back",
  ]) {
    const command = parseVoiceCommand(`Helix, ${phrase}.`);
    assert.equal(command?.kind, "play_take", phrase);
    assert.equal(command?.phrase, phrase, phrase);
  }
  for (const text of [
    "punch it",
    "Felix, punch it",
    "Helix, punch the vocal",
    "Helix, punch on Instrumental",
    "Helix, punch again on Instrumental",
    "Helix, let me hear",
    "Helix, let me hear now",
    "Felix, let me hear it",
    "play it back",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
});

test("grammar formulas cover every action with and without object and modifier", () => {
  const cases: Array<[string, string, Partial<NonNullable<ReturnType<typeof parseVoiceCommand>>>]> = [
    ["Helix, record", "start_take", {}],
    ["Helix, record take", "start_take", {}],
    ["Helix, record take on Instrumental", "start_take", { destinationTrack: "Instrumental" }],
    ["Helix, record the take to Harmony", "start_take", { destinationTrack: "Harmony" }],
    ["Helix, new take", "new_take", {}],
    ["Helix, new take on AdLibs", "new_take", { destinationTrack: "AdLibs" }],
    ["Helix, new take to Double", "new_take", { destinationTrack: "Double" }],
    ["Helix, stop", "stop_take", {}],
    ["Helix, stop take", "stop_take", {}],
    ["Helix, stop it", "stop_take", {}],
    ["Helix, stop recording", "stop_take", {}],
    ["Helix, stop the take", "stop_take", {}],
    ["Helix, keep", "keep_take", {}],
    ["Helix, keep it", "keep_take", {}],
    ["Helix, keep take to Harmony", "keep_take", { destinationTrack: "Harmony" }],
    ["Helix, keep the take on Double", "keep_take", { destinationTrack: "Double" }],
    ["Helix, keep the vocal", "keep_take", { destinationTrack: "Lead Vocal" }],
    ["Helix, scrap", "scrap_take", {}],
    ["Helix, scrap take", "scrap_take", {}],
    ["Helix, scrap it", "scrap_take", {}],
    ["Helix, scrap that", "scrap_take", {}],
    ["Helix, punch", "retry_take", {}],
    ["Helix, punch it", "retry_take", {}],
    ["Helix, punch again", "retry_take", {}],
    ["Helix, punch it one more time", "retry_take", {}],
    ["Helix, punch in", "retry_take", {}],
    ["Helix, punch the take again", "retry_take", {}],
    ["Helix, play", "play_take", {}],
    ["Helix, play it", "play_take", {}],
    ["Helix, play it back", "play_take", {}],
    ["Helix, play back", "play_take", {}],
    ["Helix, play the instrumental", "play_take", { track: "Instrumental" }],
    ["Helix, play take on AdLibs", "play_take", { track: "AdLibs" }],
    ["Helix, play it back from the top", "play_take", {}],
    ["Helix, play the take on Harmony", "play_take", { track: "Harmony" }],
    ["Helix, play from the top", "play_take", {}],
    ["Helix, play take from the top", "play_take", {}],
    ["Helix, let me hear it from the top", "play_take", {}],
  ];
  for (const [text, kind, extra] of cases) {
    const command = parseVoiceCommand(text);
    assert.ok(command, text);
    assert.equal(command.kind, kind, text);
    for (const [key, value] of Object.entries(extra)) {
      assert.equal((command as unknown as Record<string, unknown>)[key], value, text);
    }
  }
});

test("AdLibs and libz resolve to the AdLibs track in every track slot", () => {
  for (const alias of ["AdLibs", "libz", "ad libs"]) {
    assert.equal(parseVoiceCommand(`Helix, record take on ${alias}`)?.destinationTrack, "AdLibs");
    assert.equal(parseVoiceCommand(`Helix, new take to ${alias}`)?.destinationTrack, "AdLibs");
    assert.equal(parseVoiceCommand(`Helix, keep take on ${alias}`)?.destinationTrack, "AdLibs");
    assert.equal(parseVoiceCommand(`Helix, keep ${alias}`)?.destinationTrack, "AdLibs");
    assert.equal(parseVoiceCommand(`Helix, play ${alias}`)?.track, "AdLibs");
    assert.equal(
      parseVoiceCommand(`Helix, play take on ${alias} from the top`)?.track,
      "AdLibs",
    );
  }
  const detail = parseVoiceCommandDetailed("Helix, stop the libz");
  assert.equal(detail.ok, false);
  if (!detail.ok) assert.match(detail.message, /Stop does not take a track/i);
});

test("Microphone is the recording track and Input and mic are aliases for it", () => {
  for (const alias of ["Microphone", "Input", "mic"]) {
    assert.equal(parseVoiceCommand(`Helix, play ${alias}`)?.track, "Microphone");
    assert.equal(
      parseVoiceCommand(`Helix, play take on ${alias} from the top`)?.track,
      "Microphone",
    );
    const record = parseVoiceCommandDetailed(`Helix, record take on ${alias}`);
    assert.equal(record.ok, false);
    if (!record.ok) assert.match(record.message, /Microphone is always the take recording track/i);
    const keep = parseVoiceCommandDetailed(`Helix, keep take to ${alias}`);
    assert.equal(keep.ok, false);
    if (!keep.ok) assert.match(keep.message, /Microphone is always the take recording track/i);
    const keepOn = parseVoiceCommandDetailed(`Helix, keep take on ${alias}`);
    assert.equal(keepOn.ok, false);
    if (!keepOn.ok) assert.match(keepOn.message, /Microphone is always the take recording track/i);
  }
});

test("grammar refuses unknown actions, unknown objects, unknown tracks and stray words", () => {
  for (const text of [
    "Helix, mute the vocal",
    "Helix, banana",
    "Helix, keep take banana",
    "Helix, keep take to Banana",
    "Helix, keep take on Narnia",
    "Helix, play the banana",
    "Helix, play take to Narnia",
    "Helix, record take to nowhere",
    "Helix, record take now",
    "Helix, record take on",
    "Helix, stop the instrumental",
    "Helix, stop take on Instrumental",
    "Helix, stop again",
    "Helix, stop from the top",
    "Helix, stop back",
    "Helix, scrap take on Instrumental",
    "Helix, scrap take to Double",
    "Helix, scrap again",
    "Helix, keep again",
    "Helix, keep take from the top",
    "Helix, keep take back",
    "Helix, punch the instrumental",
    "Helix, punch the vocal",
    "Helix, punch on Instrumental",
    "Helix, punch from the top",
    "Helix, record again",
    "Helix, record from the top",
    "Helix, new take again",
    "Helix, play again",
    "Helix, play the instrumental on AdLibs",
    "Helix, stop the instrumental",
    "Helix, stop the instrumental and play it back",
    "Helix, record take please now",
    "Helix, keep the",
    "Helix, stop the",
    "Helix, let me hear",
    "Helix, finish",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
});

test("grammar keeps the wake word strict and refuses command words inside sentences", () => {
  for (const text of [
    "record take on Instrumental",
    "keep take to Double",
    "Felix, record take on Instrumental",
    "Hey Felix, keep take to Double",
    "Please Helix, record take",
    "I said Helix, record take on Instrumental",
    "She told me Helix, play it back",
    "Oh hey Helix, record take",
    "Hey there Helix, record take",
  ]) {
    assert.equal(parseVoiceCommand(text), null, text);
  }
});

test("punch refuses with no previous take and sends no record presses", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller } = setup(1_000, new FakeMover(), timeline);

  const result = await controller.handleText("Helix, punch it");
  assert.equal(result.outcome, "refused");
  assert.match(result.message, /No finished take to punch/i);
  assert.equal(surface.operations.length, 0);
  assert.deepEqual(timeline.positionsSet, []);
  assert.deepEqual(timeline.modesSet, []);
});

test("punch returns to the previous take start, supersedes it, and only the kept replacement moves", async () => {
  const timeline = new FakeTimeline();
  timeline.position = 48_000;
  timeline.clips = [{ id: "c1", name: "Input_01", start: 48_000, end: 144_000 }];
  const { surface, controller, mover } = setup(1_000, new FakeMover(), timeline);

  await controller.handleText("Helix, record take");
  assert.equal(controller.state().active?.startPosition, 48_000);
  timeline.position = 144_000;
  const firstStop = await controller.handleText("Helix, stop");
  assert.equal(firstStop.state.finished[0]?.clipStart, 48_000);
  assert.equal(firstStop.state.finished[0]?.clipEnd, 144_000);
  assert.equal(surface.operations.length, 2);

  const punched = await controller.handleText("Helix, punch it");
  assert.equal(punched.outcome, "started");
  assert.equal(punched.state.takeNumber, 2);
  assert.equal(punched.state.active?.number, 2);
  assert.equal(punched.state.active?.retryOf, 1);
  assert.equal(punched.state.active?.startPosition, 48_000);
  assert.equal(punched.state.active?.destinationTrack, "Lead Vocal");
  assert.equal(punched.state.finished[0]?.decision, "superseded");
  assert.equal(punched.state.finished[0]?.supersededBy, 2);
  assert.equal(punched.state.finished[0]?.movedTo, undefined);
  assert.deepEqual(timeline.positionsSet, [48_000]);
  assert.deepEqual(timeline.modesSet, ["RM_Destructive"]);
  assert.equal(timeline.recordMode, "RM_Destructive");
  assert.equal(surface.operations.length, 3, "punch sends one arm/record/play operation");
  assert.deepEqual(surface.operations[2]?.changes, [
    { kind: "arm", trackId: "tr_microphone", enabled: true },
    { kind: "transport", command: "record" },
    { kind: "transport", command: "play" },
  ]);
  assert.match(punched.message, /superseded/i);
  assert.match(punched.message, /same start as take 1/i);
  assert.match(punched.message, /Destructive/i);

  timeline.position = 120_000;
  const secondStop = await controller.handleText("Helix, stop");
  assert.equal(secondStop.state.finished[1]?.clipStart, 48_000);
  assert.equal(secondStop.state.finished[1]?.clipEnd, 120_000);
  assert.equal(secondStop.state.finished[0]?.decision, "superseded");
  assert.deepEqual(timeline.modesSet, ["RM_Destructive", "RMode_Normal"]);
  assert.equal(timeline.recordMode, "RMode_Normal");

  const kept = await controller.handleText("Helix, keep take");
  assert.equal(kept.outcome, "finished");
  assert.deepEqual(mover?.calls, [
    {
      fromTrack: "Microphone",
      toTrack: "Lead Vocal",
      range: { start: 48_000, end: 120_000 },
    },
  ]);
  assert.equal(kept.state.finished[0]?.decision, "superseded");
  assert.equal(kept.state.finished[0]?.movedTo, undefined);
  assert.equal(kept.state.finished[1]?.decision, "accepted");
  assert.equal(kept.state.finished[1]?.movedTo, "Lead Vocal");

  const again = await controller.handleText("Helix, keep take");
  assert.equal(again.outcome, "ignored");
  assert.equal(mover?.calls.length, 1);
  assert.equal(again.state.finished[0]?.movedTo, undefined);
});

test("punch says plainly that the new take layers when Destructive record mode cannot be set", async () => {
  const timeline = new FakeTimeline();
  timeline.failRecordMode = true;
  timeline.clips = [{ id: "c1", name: "Input_01", start: 48_000, end: 96_000 }];
  const { controller, mover } = setup(1_000, new FakeMover(), timeline);
  await controller.handleText("Helix, record take");
  timeline.position = 96_000;
  await controller.handleText("Helix, stop");

  const punched = await controller.handleText("Helix, punch");
  assert.equal(punched.outcome, "started");
  assert.match(punched.message, /layers over the old clip on Microphone/i);
  assert.equal(punched.state.finished[0]?.decision, "superseded");
  assert.equal(punched.state.finished[0]?.movedTo, undefined);

  timeline.position = 96_000;
  await controller.handleText("Helix, stop");
  await controller.handleText("Helix, keep take");
  assert.equal(mover?.calls.length, 1);
  assert.equal(mover?.calls[0]?.toTrack, "Lead Vocal");
  assert.equal(controller.state().finished[0]?.movedTo, undefined);
});

test("playback refuses with nothing finished and refuses while recording", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller } = setup(1_000, new FakeMover(), timeline);
  const empty = await controller.handleText("Helix, play it back");
  assert.equal(empty.outcome, "refused");
  assert.match(empty.message, /No finished take to play back/i);
  assert.equal(surface.operations.length, 0);

  await controller.handleText("Helix, record take");
  const whileRecording = await controller.handleText("Helix, let me hear it");
  assert.equal(whileRecording.outcome, "ignored");
  assert.match(whileRecording.message, /is recording/i);
  assert.equal(surface.operations.length, 1);
});

test("playback starts at the clip start, reports the take and track, ignores bleed, and stops on stop", async () => {
  const timeline = new FakeTimeline();
  timeline.clips = [{ id: "c0", name: "Input_01", start: 0, end: 1_000 }];
  const { surface, controller } = setup(1_000, new FakeMover(), timeline);
  await controller.handleText("Helix, record take");
  timeline.position = 528_000;
  await controller.handleText("Helix, stop");
  const operationsBeforePlay = surface.operations.length;

  const play = await controller.handleText("Helix, play it back");
  assert.equal(play.outcome, "playing");
  assert.deepEqual(timeline.positionsSet, [48_000]);
  assert.equal(surface.operations.length, operationsBeforePlay + 1);
  assert.deepEqual(surface.operations.at(-1)?.changes, [{ kind: "transport", command: "play" }]);
  assert.equal(play.state.playback?.takeNumber, 1);
  assert.equal(play.state.playback?.trackName, "Microphone");
  assert.equal(play.state.playback?.clipStart, 48_000);
  assert.equal(play.state.playback?.clipEnd, 528_000);
  assert.match(play.message, /Playing take 1 from Microphone/i);
  assert.match(play.message, /sample 48000 to 528000/i);

  const bleed = await controller.handleText("Helix, record take");
  assert.equal(bleed.outcome, "ignored");
  assert.equal(bleed.state.recording, false);
  assert.equal(bleed.state.takeNumber, 1);
  assert.equal(surface.operations.length, operationsBeforePlay + 1, "bleed must not start a take or press record");
  assert.match(bleed.message, /Playback of take 1 from Microphone is active; ignored/i);

  const stopped = await controller.handleText("Helix, stop");
  assert.equal(stopped.outcome, "finished");
  assert.equal(stopped.state.playback, undefined);
  assert.deepEqual(surface.operations.at(-1)?.changes, [{ kind: "transport", command: "stop" }]);
  assert.match(stopped.message, /Playback of take 1 from Microphone stopped; transport stopped/i);
});

test("playback stops transport at the clip end", async () => {
  const timeline = new FakeTimeline();
  // 4800 samples at 48 kHz is 100 ms.
  const logs: string[] = [];
  const { surface, controller } = setup(1_000, new FakeMover(), timeline, logs);
  await controller.handleText("Helix, record take");
  timeline.position = 52_800;
  await controller.handleText("Helix, stop");
  const play = await controller.handleText("Helix, let me hear that");
  assert.equal(play.outcome, "playing");
  assert.ok(play.state.playback);

  await new Promise<void>((resolve) => setTimeout(resolve, 160));
  assert.equal(controller.state().playback, undefined);
  assert.deepEqual(surface.operations.at(-1)?.changes, [{ kind: "transport", command: "stop" }]);
  assert.ok(logs.some((line) => /Playback of take 1 from Microphone finished at clip end; transport stopped/i.test(line)));
});

test("playback of the latest accepted take uses its destination track and clip start", async () => {
  const timeline = new FakeTimeline();
  const { controller, mover } = setup(1_000, new FakeMover(), timeline);
  await controller.handleText("Helix, record take");
  timeline.position = 528_000;
  await controller.handleText("Helix, stop");
  await controller.handleText("Helix, keep take");
  assert.equal(mover?.calls[0]?.toTrack, "Lead Vocal");

  const play = await controller.handleText("Helix, let me hear it");
  assert.equal(play.outcome, "playing");
  assert.equal(play.state.playback?.trackName, "Lead Vocal");
  assert.equal(play.state.playback?.clipStart, 48_000);
  assert.deepEqual(timeline.positionsSet, [48_000]);
  assert.match(play.message, /Playing take 1 from Lead Vocal/i);
  await controller.handleText("Helix, stop");
  assert.equal(controller.state().playback, undefined);
});

test("record with a destination track carries it to keep, and keep moves only to the spoken track", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller, mover } = setup(1_000, new FakeMover(), timeline);
  surface.sessionState = withSixTrackModel();

  const started = await controller.handleText("Helix, record take on Instrumental");
  assert.equal(started.outcome, "started");
  assert.equal(started.state.active?.destinationTrack, "Instrumental");
  timeline.position = 144_000;
  await controller.handleText("Helix, stop");
  const kept = await controller.handleText("Helix, keep take");
  assert.equal(kept.outcome, "finished");
  assert.equal(kept.state.finished[0]?.decision, "accepted");
  assert.equal(kept.state.finished[0]?.destinationTrack, "Instrumental");
  assert.equal(kept.state.finished[0]?.movedTo, "Instrumental");
  assert.deepEqual(mover?.calls, [
    { fromTrack: "Microphone", toTrack: "Instrumental", range: { start: 48_000, end: 144_000 } },
  ]);
});

test("keep with a track object or to modifier moves the accepted take to that track", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller, mover } = setup(1_000, new FakeMover(), timeline);
  surface.sessionState = withSixTrackModel();

  await controller.handleText("Helix, record take to Harmony");
  timeline.position = 96_000;
  await controller.handleText("Helix, stop");
  const kept = await controller.handleText("Helix, keep take to Double");
  assert.equal(kept.outcome, "finished");
  assert.equal(kept.state.finished[0]?.destinationTrack, "Double");
  assert.equal(kept.state.finished[0]?.movedTo, "Double");
  assert.equal(kept.state.finished[0]?.moveError, undefined);
  assert.deepEqual(mover?.calls, [
    { fromTrack: "Microphone", toTrack: "Double", range: { start: 48_000, end: 96_000 } },
  ]);
  assert.match(kept.message, /moved from Microphone to Double/i);

  const again = await controller.handleText("Helix, keep take to Instrumental");
  assert.equal(again.outcome, "ignored");
  assert.match(again.message, /already accepted/i);
  assert.equal(mover?.calls.length, 1);
});

test("keep to a track that is not in the session model is refused without accepting or moving", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller, mover } = setup(1_000, new FakeMover(), timeline);
  const session = withMicrophoneTrack();
  session.tracks = session.tracks.filter((track) => track.name !== "Double");
  surface.sessionState = session;
  await controller.handleText("Helix, record take");
  timeline.position = 96_000;
  await controller.handleText("Helix, stop");

  const ref = await controller.handleText("Helix, keep take to Double");
  assert.equal(ref.outcome, "refused");
  assert.match(ref.message, /Double is not in the Helix session model/i);
  assert.equal(ref.state.finished[0]?.decision, undefined);
  assert.equal(ref.state.finished[0]?.movedTo, undefined);
  assert.equal(mover?.calls.length, 0);
});

test("play with a track object or on modifier plays the latest finished take on that track", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller, mover } = setup(1_000, new FakeMover(), timeline);
  surface.sessionState = withSixTrackModel();

  await controller.handleText("Helix, record take");
  timeline.position = 100_000;
  await controller.handleText("Helix, stop");
  await controller.handleText("Helix, keep take to Instrumental");

  timeline.position = 48_000;
  await controller.handleText("Helix, record take");
  timeline.position = 148_000;
  await controller.handleText("Helix, stop");
  await controller.handleText("Helix, keep to Double");
  assert.deepEqual(
    mover?.calls.map((call) => call.toTrack),
    ["Instrumental", "Double"],
  );

  const onInstrumental = await controller.handleText("Helix, play the instrumental from the top");
  assert.equal(onInstrumental.outcome, "playing");
  assert.equal(onInstrumental.state.playback?.takeNumber, 1);
  assert.equal(onInstrumental.state.playback?.trackName, "Instrumental");
  assert.equal(onInstrumental.state.playback?.clipStart, 48_000);
  await controller.handleText("Helix, stop");

  const onDouble = await controller.handleText("Helix, play take on Double");
  assert.equal(onDouble.outcome, "playing");
  assert.equal(onDouble.state.playback?.takeNumber, 2);
  assert.equal(onDouble.state.playback?.trackName, "Double");
  await controller.handleText("Helix, stop");

  const onAdLibs = await controller.handleText("Helix, play the adlibs");
  assert.equal(onAdLibs.outcome, "refused");
  assert.match(onAdLibs.message, /No finished take on AdLibs to play back/i);
});

test("punch and new take accept retry and destination modifiers from the grammar", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller } = setup(1_000, new FakeMover(), timeline);
  surface.sessionState = withSixTrackModel();

  await controller.handleText("Helix, record take");
  timeline.position = 96_000;
  await controller.handleText("Helix, stop");
  const punched = await controller.handleText("Helix, punch it one more time");
  assert.equal(punched.outcome, "started");
  assert.equal(punched.state.active?.retryOf, 1);
  assert.equal(punched.state.finished[0]?.decision, "superseded");

  const fresh = await controller.handleText("Helix, new take to AdLibs");
  assert.equal(fresh.outcome, "started");
  assert.equal(fresh.state.active?.destinationTrack, "AdLibs");
  assert.equal(fresh.state.finished[1]?.endReason, "new_take");
});

test("keep to Microphone and record take on Microphone refuse clearly without HUI actions", async () => {
  const { surface, controller } = setup();
  for (const phrase of [
    "Helix, record take on Microphone",
    "Helix, record take on Input",
    "Helix, record take on mic",
    "Helix, keep take to Microphone",
    "Helix, keep take on Input",
    "Helix, keep to mic",
  ]) {
    const result = await controller.handleText(phrase);
    assert.equal(result.outcome, "ignored", phrase);
    assert.match(result.message, /Microphone is always the take recording track/i, phrase);
    assert.match(result.message, /No action was sent to Pro Tools/i, phrase);
  }
  assert.equal(surface.operations.length, 0);
  assert.equal(surface.banks.length, 0);
});

test("AdLibs and libz work in keep and play with the 6-track model", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller, mover } = setup(1_000, new FakeMover(), timeline);
  surface.sessionState = withSixTrackModel();

  const started = await controller.handleText("Helix, record take on libz");
  assert.equal(started.outcome, "started");
  assert.equal(started.state.active?.destinationTrack, "AdLibs");
  timeline.position = 96_000;
  await controller.handleText("Helix, stop");
  const kept = await controller.handleText("Helix, keep it to AdLibs");
  assert.equal(kept.outcome, "finished");
  assert.equal(kept.state.finished[0]?.movedTo, "AdLibs");
  assert.deepEqual(mover?.calls, [
    { fromTrack: "Microphone", toTrack: "AdLibs", range: { start: 48_000, end: 96_000 } },
  ]);
  const play = await controller.handleText("Helix, play libz from the top");
  assert.equal(play.outcome, "playing");
  assert.equal(play.state.playback?.trackName, "AdLibs");
  await controller.handleText("Helix, stop");
});

test("grammar refusals return a clear message and never touch the HUI surface", async () => {
  const { surface, controller } = setup();
  const stopTrack = await controller.handleText("Helix, stop the instrumental");
  assert.equal(stopTrack.handled, false);
  assert.equal(stopTrack.outcome, "ignored");
  assert.match(stopTrack.message, /Stop does not take a track/i);
  assert.match(stopTrack.message, /No action was sent to Pro Tools/i);

  const keepRetry = await controller.handleText("Helix, keep again");
  assert.equal(keepRetry.handled, false);
  assert.match(keepRetry.message, /only applies to punch/i);

  const stray = await controller.handleText("Helix, record take now");
  assert.equal(stray.handled, false);
  assert.match(stray.message, /Unknown word "now"/i);

  const noWake = await controller.handleText("play it back on Instrumental");
  assert.equal(noWake.handled, false);
  assert.match(noWake.message, /No Helix wake command found/i);
  assert.equal(surface.operations.length, 0);
});

test("VOICE_TRACKS lists the 6-track Pro Tools model in order", () => {
  assert.deepEqual([...VOICE_TRACKS], [
    "Microphone",
    "Lead Vocal",
    "Double",
    "AdLibs",
    "Harmony",
    "Instrumental",
  ]);
});

test("Instrumental and Inst resolve in every track slot", () => {
  for (const alias of ["Instrumental", "Inst"]) {
    assert.equal(parseVoiceCommand(`Helix, record take on ${alias}`)?.destinationTrack, "Instrumental");
    assert.equal(parseVoiceCommand(`Helix, new take to ${alias}`)?.destinationTrack, "Instrumental");
    assert.equal(parseVoiceCommand(`Helix, keep take on ${alias}`)?.destinationTrack, "Instrumental");
    assert.equal(parseVoiceCommand(`Helix, keep ${alias}`)?.destinationTrack, "Instrumental");
    assert.equal(parseVoiceCommand(`Helix, play ${alias}`)?.track, "Instrumental");
    assert.equal(parseVoiceCommand(`Helix, play the ${alias} from the top`)?.track, "Instrumental");
  }
  assert.equal(parseVoiceCommand("Helix, keep take to Inst")?.destinationTrack, "Instrumental");
  assert.equal(parseVoiceCommand("Helix, play Inst back")?.track, "Instrumental");
});

test("tracks removed from Pro Tools are no longer accepted by the grammar", () => {
  for (const phrase of [
    "Helix, record take on Guitar",
    "Helix, keep take to Bass",
    "Helix, play Drums",
    "Helix, new take on Guitar",
  ]) {
    const parsed = parseVoiceCommandDetailed(phrase);
    assert.equal(parsed.ok, false, phrase);
    assert.match(parsed.ok ? "" : parsed.message, /Unknown track after|Unknown word/i, phrase);
  }
});

test("Instrumental and Inst work in a record and keep flow with the 6-track model", async () => {
  const timeline = new FakeTimeline();
  const { surface, controller, mover } = setup(1_000, new FakeMover(), timeline);
  surface.sessionState = withSixTrackModel();

  const started = await controller.handleText("Helix, record take on Inst");
  assert.equal(started.outcome, "started");
  assert.equal(started.state.active?.destinationTrack, "Instrumental");
  timeline.position = 72_000;
  await controller.handleText("Helix, stop");
  const kept = await controller.handleText("Helix, keep take to Instrumental");
  assert.equal(kept.outcome, "finished");
  assert.equal(kept.state.finished[0]?.movedTo, "Instrumental");
  assert.deepEqual(mover?.calls, [
    { fromTrack: "Microphone", toTrack: "Instrumental", range: { start: 48_000, end: 72_000 } },
  ]);
});

test("Microphone is recorded by name when Instrumental is the first track", async () => {
  const { surface, controller } = setup();
  surface.sessionState = withSixTrackModel();
  assert.equal(surface.sessionState.tracks[0]?.name, "Instrumental");
  assert.equal(surface.sessionState.tracks[1]?.name, "Microphone");

  const started = await controller.handleText("Helix, record take on Inst");
  assert.equal(started.outcome, "started");
  assert.equal(started.state.active?.trackName, "Microphone");
  assert.equal(started.state.active?.trackId, "tr_microphone");
  assert.equal(started.state.active?.destinationTrack, "Instrumental");
  assert.deepEqual(surface.operations[0]?.changes[0], {
    kind: "arm",
    trackId: "tr_microphone",
    enabled: true,
  });
  assert.deepEqual(surface.banks, []);
  assert.equal(surface.offset, 0);
});
