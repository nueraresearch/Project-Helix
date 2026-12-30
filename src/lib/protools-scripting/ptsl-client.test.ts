import test from "node:test";
import assert from "node:assert/strict";
import {
  createPtslTakeState,
  createPtslTakeTimeline,
  moveClipWithTransport,
  PTSL_COMMANDS,
  type PtslResponse,
  type PtslTransport,
} from "./ptsl-client.server.ts";

function ok(body: Record<string, unknown> | null = null): PtslResponse {
  return {
    httpStatus: 200,
    status: 3,
    body,
    error: null,
    bodyJson: body ? JSON.stringify(body) : "",
    errorJson: "",
  };
}

function failed(message: string): PtslResponse {
  return {
    httpStatus: 200,
    status: 4,
    body: null,
    error: { errors: [{ command_error_message: message, command_error_type: "PT_CommandFailed" }] },
    bodyJson: "",
    errorJson: JSON.stringify({ errors: [{ command_error_message: message }] }),
  };
}

function trackList(inputClips: boolean, leadClips: boolean): Record<string, unknown> {
  return {
    track_list: [
      {
        name: "Microphone",
        index: 1,
        track_attributes: { contains_clips: inputClips },
      },
      {
        name: "Lead Vocal",
        index: 2,
        track_attributes: { contains_clips: leadClips },
      },
    ],
  };
}

class FakeTransport implements PtslTransport {
  readonly commands: number[] = [];
  readonly bodies: Array<Record<string, unknown>> = [];
  readonly queue: PtslResponse[];
  connectCount = 0;
  closed = false;

  constructor(queue: PtslResponse[]) {
    this.queue = [...queue];
  }

  async connect(): Promise<void> {
    this.connectCount += 1;
  }

  async call(command: number, body: Record<string, unknown> = {}): Promise<PtslResponse> {
    this.commands.push(command);
    this.bodies.push(body);
    const next = this.queue.shift();
    if (!next) throw new Error(`Unexpected PTSL command ${command}.`);
    return next;
  }

  close(): void {
    this.closed = true;
  }
}

const successQueue = (): PtslResponse[] => [
  ok(trackList(true, false)), // initial GetTrackList
  ok(), // SelectAllClipsOnTrack
  ok({ in_time: "1000", out_time: "5000", location_type: "TLType_Samples" }), // GetTimelineSelection
  ok(), // Cut
  ok(trackList(false, false)), // GetTrackList after Cut
  ok(), // SelectTracksByName(Lead Vocal)
  ok(), // SetTimelineSelection
  ok(), // Paste
  ok(trackList(false, true)), // GetTrackList after Paste
];

test("moveClipWithTransport composes a real cut and paste move from Microphone to Lead Vocal", async () => {
  const transport = new FakeTransport(successQueue());
  const result = await moveClipWithTransport(transport, {
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
  });

  assert.equal(result.ok, true);
  assert.equal(result.fromTrack, "Microphone");
  assert.equal(result.toTrack, "Lead Vocal");
  assert.match(result.message, /moved from Microphone to Lead Vocal/i);
  assert.equal(transport.connectCount, 1);
  assert.equal(transport.closed, true);
  assert.deepEqual(transport.commands, [
    PTSL_COMMANDS.GetTrackList,
    PTSL_COMMANDS.SelectAllClipsOnTrack,
    PTSL_COMMANDS.GetTimelineSelection,
    PTSL_COMMANDS.Cut,
    PTSL_COMMANDS.GetTrackList,
    PTSL_COMMANDS.SelectTracksByName,
    PTSL_COMMANDS.SetTimelineSelection,
    PTSL_COMMANDS.Paste,
    PTSL_COMMANDS.GetTrackList,
  ]);
  assert.deepEqual(transport.bodies[1], { track_name: "Microphone" });
  assert.equal(transport.bodies[2]?.time_scale, "TOO_Samples");
  assert.equal(transport.bodies[2]?.location_type, "TLType_Samples");
  assert.deepEqual(transport.bodies[5]?.track_names, ["Lead Vocal"]);
  assert.equal(transport.bodies[5]?.selection_mode, "SM_Replace");
  assert.deepEqual(transport.bodies[6], {
    in_time: "1000",
    out_time: "5000",
    location_type: "TLType_Samples",
  });
});

test("moveClipWithTransport refuses when the source or destination track is missing", async () => {
  const missingSource = new FakeTransport([
    ok({
      track_list: [
        { name: "Lead Vocal", index: 2, track_attributes: { contains_clips: false } },
      ],
    }),
  ]);
  const sourceResult = await moveClipWithTransport(missingSource, {
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
  });
  assert.equal(sourceResult.ok, false);
  assert.match(sourceResult.message, /Track Microphone was not found/i);
  assert.equal(missingSource.closed, true);
  assert.deepEqual(missingSource.commands, [PTSL_COMMANDS.GetTrackList]);

  const missingDestination = new FakeTransport([
    ok({ track_list: [{ name: "Microphone", index: 1, track_attributes: { contains_clips: true } }] }),
  ]);
  const destinationResult = await moveClipWithTransport(missingDestination, {
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
  });
  assert.equal(destinationResult.ok, false);
  assert.match(destinationResult.message, /Track Lead Vocal was not found/i);
  assert.equal(missingDestination.closed, true);
  assert.deepEqual(missingDestination.commands, [PTSL_COMMANDS.GetTrackList]);
});

test("moveClipWithTransport refuses when Input has no clip to move", async () => {
  const transport = new FakeTransport([ok(trackList(false, false))]);
  const result = await moveClipWithTransport(transport, {
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
  });

  assert.equal(result.ok, false);
  assert.match(result.message, /No clip was found on Microphone/i);
  assert.deepEqual(transport.commands, [PTSL_COMMANDS.GetTrackList]);
  assert.equal(transport.closed, true);
});

test("moveClipWithTransport reports a Cut failure and does not paste", async () => {
  const transport = new FakeTransport([
    ok(trackList(true, false)),
    ok(),
    ok({ in_time: "1000", out_time: "5000", location_type: "TLType_Samples" }),
    failed("Cut is not available."),
  ]);
  const result = await moveClipWithTransport(transport, {
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
  });

  assert.equal(result.ok, false);
  assert.match(result.message, /Cut failed: Cut is not available/i);
  assert.equal(transport.commands.includes(PTSL_COMMANDS.Paste), false);
  assert.equal(transport.closed, true);
});

test("moveClipWithTransport attempts to restore the clip to Microphone when Paste fails", async () => {
  const transport = new FakeTransport([
    ok(trackList(true, false)),
    ok(),
    ok({ in_time: "1000", out_time: "5000", location_type: "TLType_Samples" }),
    ok(),
    ok(trackList(false, false)),
    ok(), // SelectTracksByName(Lead Vocal)
    ok(), // SetTimelineSelection
    failed("Paste failed."),
    ok(), // recovery SelectTracksByName(Microphone)
    ok(), // recovery SetTimelineSelection
    ok(), // recovery Paste
  ]);
  const result = await moveClipWithTransport(transport, {
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
  });

  assert.equal(result.ok, false);
  assert.match(result.message, /Move failed: Paste failed/i);
  assert.match(result.message, /Clip restored to Microphone/i);
  assert.equal(transport.closed, true);
  assert.equal(transport.commands.filter((command) => command === PTSL_COMMANDS.Paste).length, 2);
  const recoverySelect = transport.bodies[transport.commands.length - 3];
  assert.deepEqual(recoverySelect?.track_names, ["Microphone"]);
});

test("moveClipWithTransport fails when Paste completes but the destination still has no clip", async () => {
  const transport = new FakeTransport([
    ok(trackList(true, false)),
    ok(),
    ok({ in_time: "1000", out_time: "5000", location_type: "TLType_Samples" }),
    ok(),
    ok(trackList(false, false)),
    ok(),
    ok(),
    ok(),
    ok(trackList(false, false)), // destination still empty after paste
    ok(), // recovery SelectTracksByName(Microphone)
    ok(), // recovery SetTimelineSelection
    ok(), // recovery Paste
  ]);
  const result = await moveClipWithTransport(transport, {
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
  });

  assert.equal(result.ok, false);
  assert.match(result.message, /Paste did not place the clip on Lead Vocal/i);
  assert.match(result.message, /Clip restored to Microphone/i);
  assert.equal(transport.closed, true);
});

test("createPtslTakeState reads track record-enable and transport armed state from PTSL", async () => {
  const transport = new FakeTransport([
    ok({
      track_list: [
        { name: "Microphone", track_attributes: { is_record_enabled: true } },
      ],
    }),
    ok({ is_transport_armed: true }),
    ok({
      track_list: [
        { name: "Microphone", track_attributes: { is_record_enabled: false } },
      ],
    }),
  ]);
  const state = createPtslTakeState({ createTransport: () => transport });

  assert.equal(await state.isTrackRecordEnabled("Microphone"), true);
  assert.equal(await state.isTransportRecordArmed(), true);
  assert.equal(await state.isTrackRecordEnabled("Microphone"), false);
  assert.equal(transport.connectCount, 1, "the script client is reused across checks");
  assert.deepEqual(transport.commands, [
    PTSL_COMMANDS.GetTrackList,
    PTSL_COMMANDS.GetTransportArmed,
    PTSL_COMMANDS.GetTrackList,
  ]);
});

test("createPtslTakeState returns false on PTSL errors so the LED gate stays in control", async () => {
  const transport = new FakeTransport([
    failed("GetTrackList failed."),
    failed("GetTransportArmed failed."),
  ]);
  const state = createPtslTakeState({ createTransport: () => transport });

  assert.equal(await state.isTrackRecordEnabled("Microphone"), false);
  assert.equal(await state.isTransportRecordArmed(), false);
});

test("createPtslTakeTimeline reads position, clips, record mode, and transport state and sets position and mode", async () => {
  const transport = new FakeTransport([
    ok({ in_time: "48000", out_time: "48000" }), // GetEditSelection
    ok(), // SetTimelineSelection
    ok({
      clip_list: [
        {
          clip_id: "c1",
          clip_full_name: "Input_01",
          start_point: { position: 48000 },
          end_point: { position: 144000 },
        },
        {
          clip_id: "bad",
          clip_full_name: "Input_02",
          start_point: { position: 1000000000000 },
          end_point: { position: 1000000004800 },
        },
      ],
      pagination_response: {},
    }), // GetClipList
    ok({ current_setting: "RMode_Normal", possible_settings: ["RMode_Normal", "RMode_Destructive"] }), // GetRecordMode
    ok({ current_record_mode: "RMode_Destructive", record_mode_list: ["RMode_Destructive"] }), // SetRecordMode
    ok({ current_setting: "RMode_Loop", possible_settings: ["RMode_Normal", "RMode_Loop"] }), // GetRecordMode read-back
    ok({ current_setting: "TState_TransportPlaying" }), // GetTransportState
  ]);
  const timeline = createPtslTakeTimeline({ createTransport: () => transport });

  const position = await timeline.readPosition();
  assert.equal(position.ok, true);
  assert.equal(position.ok ? position.value : -1, 48_000);

  const setPosition = await timeline.setPosition(48_000);
  assert.equal(setPosition.ok, true);

  const clips = await timeline.listClips();
  assert.equal(clips.ok, true);
  assert.deepEqual(clips.ok ? clips.value : [], [
    { id: "c1", name: "Input_01", start: 48_000, end: 144_000 },
    { id: "bad", name: "Input_02", start: 1_000_000_000_000, end: 1_000_000_004_800 },
  ]);

  const mode = await timeline.getRecordMode();
  assert.equal(mode.ok ? mode.value : "", "RMode_Normal");
  const setMode = await timeline.setRecordMode("RM_Destructive");
  assert.equal(setMode.ok, false);
  assert.match(setMode.message, /stayed in record mode RMode_Loop/i);
  const transportState = await timeline.getTransportState();
  assert.equal(transportState.ok ? transportState.value : "", "TState_TransportPlaying");

  assert.deepEqual(transport.commands, [
    PTSL_COMMANDS.GetEditSelection,
    PTSL_COMMANDS.SetTimelineSelection,
    PTSL_COMMANDS.GetClipList,
    PTSL_COMMANDS.GetRecordMode,
    PTSL_COMMANDS.SetRecordMode,
    PTSL_COMMANDS.GetRecordMode,
    PTSL_COMMANDS.GetTransportState,
  ]);
  assert.deepEqual(transport.bodies[1], {
    in_time: "48000",
    out_time: "48000",
    location_type: "TLType_Samples",
  });
  assert.deepEqual(transport.bodies[3], {});
  assert.deepEqual(transport.bodies[4], { record_mode: "RM_Destructive" });
  assert.equal(transport.connectCount, 1);
});

test("createPtslTakeTimeline reports SetRecordMode and GetTransportState failures plainly", async () => {
  const transport = new FakeTransport([
    failed("Record mode is locked."),
    failed("Transport state is unavailable."),
    ok({ in_time: "not-a-number" }),
  ]);
  const timeline = createPtslTakeTimeline({ createTransport: () => transport });
  const mode = await timeline.setRecordMode("RM_Destructive");
  assert.equal(mode.ok, false);
  assert.match(mode.message, /SetRecordMode failed: Record mode is locked/i);
  const state = await timeline.getTransportState();
  assert.equal(state.ok, false);
  assert.match(state.message, /GetTransportState failed: Transport state is unavailable/i);
  const position = await timeline.readPosition();
  assert.equal(position.ok, false);
});

test("moveClipWithTransport range mode cuts and pastes only the selected take range", async () => {
  const transport = new FakeTransport([
    ok(trackList(true, false)), // GetTrackList
    ok(), // SelectTracksByName(Microphone)
    ok(), // SetTimelineSelection(source range)
    ok(), // Cut
    ok(), // SelectTracksByName(Lead Vocal)
    ok(), // SetTimelineSelection(destination range)
    ok(), // Paste
    ok(trackList(true, true)), // GetTrackList after Paste
  ]);
  const result = await moveClipWithTransport(transport, {
    fromTrack: "Microphone",
    toTrack: "Lead Vocal",
    range: { start: 48_000, end: 120_000 },
  });

  assert.equal(result.ok, true);
  assert.deepEqual(transport.commands, [
    PTSL_COMMANDS.GetTrackList,
    PTSL_COMMANDS.SelectTracksByName,
    PTSL_COMMANDS.SetTimelineSelection,
    PTSL_COMMANDS.Cut,
    PTSL_COMMANDS.SelectTracksByName,
    PTSL_COMMANDS.SetTimelineSelection,
    PTSL_COMMANDS.Paste,
    PTSL_COMMANDS.GetTrackList,
  ]);
  assert.equal(
    transport.commands.some((command: number) => command === PTSL_COMMANDS.SelectAllClipsOnTrack),
    false,
  );
  assert.deepEqual(transport.bodies[2], {
    in_time: "48000",
    out_time: "120000",
    location_type: "TLType_Samples",
  });
  assert.deepEqual(transport.bodies[1]?.track_names, ["Microphone"]);
  assert.deepEqual(transport.bodies[4]?.track_names, ["Lead Vocal"]);
  assert.deepEqual(transport.bodies[5], {
    in_time: "48000",
    out_time: "120000",
    location_type: "TLType_Samples",
  });
});
