import type { AdapterExecutionResult } from "../udawca/adapter.ts";
import type { Change, Operation, SessionState, Track } from "./types.ts";
import { parseVoiceCommandDetailed, type VoiceCommand } from "./voice-commands.ts";

export type TakeEndReason = "stop" | "new_take" | "keep" | "scrap";
export type TakeDecision = "accepted" | "rejected" | "superseded";

export interface VoiceTakeMoveRequest {
  fromTrack: string;
  toTrack: string;
  /** Limit the move to this timeline range (samples). Omit to move every clip on the source track. */
  range?: { start: number; end: number };
}

export interface VoiceTakeMoveResult {
  ok: boolean;
  fromTrack: string;
  toTrack: string;
  message: string;
  error?: string;
}

/**
 * Moves the recorded take clip from the input track to its destination.
 * The local host implements this with the Pro Tools Scripting SDK; tests use
 * an in-memory fake.
 */
export interface VoiceTakeMover {
  moveTakeClip(request: VoiceTakeMoveRequest): Promise<VoiceTakeMoveResult>;
}

export interface VoiceTakeClip {
  id: string;
  name: string;
  start: number;
  end: number;
}

export type VoiceTakeTimelineResult<T> =
  | { ok: true; value: T; message: string }
  | { ok: false; message: string; error: string };

/**
 * Pro Tools timeline and record-mode actions needed for punch and playback.
 * The local host implements this with PTSL; tests use an in-memory fake.
 */
export interface VoiceTakeTimeline {
  readPosition(): Promise<VoiceTakeTimelineResult<number>>;
  setPosition(position: number): Promise<VoiceTakeTimelineResult<number>>;
  listClips(): Promise<VoiceTakeTimelineResult<VoiceTakeClip[]>>;
  getRecordMode(): Promise<VoiceTakeTimelineResult<string>>;
  setRecordMode(mode: string): Promise<VoiceTakeTimelineResult<string>>;
  getTransportState(): Promise<VoiceTakeTimelineResult<string>>;
}

export interface VoiceTakeRecord {
  number: number;
  trackId: string;
  trackName: string;
  startedAt: number;
  endedAt?: number;
  endReason?: TakeEndReason;
  status: "recording" | "finished";
  decision?: TakeDecision;
  destinationTrack?: string;
  movedTo?: string;
  moveError?: string;
  /** Timeline position in samples when the take started. */
  startPosition?: number;
  /** Timeline range of the recorded clip in samples, read after stop. */
  clipStart?: number;
  clipEnd?: number;
  /** Take number this take replaces, when started with punch / retry. */
  retryOf?: number;
  /** Take number that replaced this take with punch / retry. */
  supersededBy?: number;
  /** Pro Tools record mode used for this take. */
  recordMode?: string;
  /** Internal: Pro Tools record mode to restore when this take stops. */
  restoreRecordMode?: string;
}

export interface VoiceTakePlayback {
  takeNumber: number;
  trackName: string;
  clipStart: number;
  clipEnd: number;
  startedAt: number;
  durationMs: number;
}

export interface VoiceTakeStarting {
  number: number;
  trackId: string;
  trackName: string;
  startedAt: number;
  startPosition?: number;
}

export interface VoiceTakeState {
  recording: boolean;
  starting?: VoiceTakeStarting;
  takeNumber: number;
  active?: VoiceTakeRecord;
  finished: VoiceTakeRecord[];
  playback?: VoiceTakePlayback;
  lastMessage?: string;
}

export type VoiceTakeOutcome =
  | "ignored"
  | "starting"
  | "started"
  | "finished"
  | "playing"
  | "refused"
  | "cancelled";

export interface VoiceTakeResult {
  handled: boolean;
  command?: VoiceCommand;
  outcome: VoiceTakeOutcome;
  message: string;
  operation?: AdapterExecutionResult;
  move?: VoiceTakeMoveResult;
  playback?: VoiceTakePlayback;
  state: VoiceTakeState;
}

/**
 * Narrow surface used by the take controller. The local host implements it
 * with the existing Pro Tools HUI adapter; tests use an in-memory fake.
 */
export interface VoiceTakeSurface {
  connected(): boolean;
  session(): SessionState;
  bankOffset(): number;
  bank(delta: -1 | 1): void;
  execute(operation: Operation, signal?: AbortSignal): Promise<AdapterExecutionResult>;
}

export interface VoiceTakeControllerOptions {
  surface: VoiceTakeSurface;
  now?: () => number;
  mover?: VoiceTakeMover;
  timeline?: VoiceTakeTimeline;
  destinationTrack?: string;
  onLog?: (message: string) => void;
  onChange?: () => void;
}

export interface VoiceTakeController {
  handleText(text: string): Promise<VoiceTakeResult>;
  state(): VoiceTakeState;
}

export const DEFAULT_TAKE_DESTINATION = "Lead Vocal";
// PTSL 26.4.1 accepts the legacy RM_ name, but on this build GetRecordMode
// reads back RMode_Loop and the new take layers over the old clip.
const DESTRUCTIVE_RECORD_MODE = "RM_Destructive";

interface StartTakeOptions {
  position?: number;
  positionReady?: boolean;
  destinationTrack?: string;
  retryOf?: number;
  recordMode?: string;
  restoreRecordMode?: string;
}

function isInputTrack(track: Track): boolean {
  return track.kind === "audio" && track.name.trim().toLowerCase() === "microphone";
}

function cloneRecord(record: VoiceTakeRecord): VoiceTakeRecord {
  const copy = { ...record };
  delete copy.restoreRecordMode;
  return copy;
}

function clonePlayback(playback: VoiceTakePlayback): VoiceTakePlayback {
  return { ...playback };
}

function isClipOnTrack(clipName: string, trackName: string): boolean {
  return clipName === trackName || clipName.startsWith(`${trackName}_`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Voice take state machine.
 *
 * - A take starts when the HUI adapter successfully sends record-arm for the
 *   Microphone track, the transport record button, and transport play. Pro Tools
 *   arms transport record on its own; play makes the transport roll.
 * - Recording uses only the Microphone track. HUI cannot create or rename a track,
 *   and Lead Vocal is never armed or recorded by voice commands.
 * - A take is finished when stop succeeds (transport stop), when "new take"
 *   stops the current take before starting a fresh one, when "keep take" or
 *   "scrap take" stops it, or when the host reports a refusal.
 * - "keep take" marks the take accepted and moves its clip from Microphone to the
 *   destination track (Lead Vocal by default) through the injected SDK mover.
 *   "scrap take" marks it rejected and leaves the clip on Microphone. Both also
 *   work on the latest finished take that is still waiting for a decision.
 * - Punch / retry marks the previous finished take superseded, returns to the
 *   previous take's start position, and records a new take on Microphone. The old
 *   take cannot be accepted later. The new take keeps the same destination.
 * - Playback plays the latest finished take from its clip start for its clip
 *   length and stops transport at the clip end or on a stop command. Any
 *   other transcript heard during playback is ignored so speaker bleed cannot
 *   start or change a take.
 */
export function createVoiceTakeController(
  options: VoiceTakeControllerOptions,
): VoiceTakeController {
  const { surface, mover, timeline } = options;
  const now = options.now ?? (() => Date.now());
  const destinationTrack = options.destinationTrack ?? DEFAULT_TAKE_DESTINATION;
  let active: VoiceTakeRecord | undefined;
  let starting:
    | {
        number: number;
        trackId: string;
        trackName: string;
        startedAt: number;
        startPosition?: number;
        destinationTrack?: string;
        retryOf?: number;
        recordMode?: string;
        restoreRecordMode?: string;
        abort: AbortController;
        settled: Promise<void>;
        resolveSettled: () => void;
      }
    | undefined;
  let finished: VoiceTakeRecord[] = [];
  let takeNumber = 0;
  let operationCounter = 0;
  let lastMessage: string | undefined;
  let playback: VoiceTakePlayback | undefined;
  let playbackTimer: ReturnType<typeof setTimeout> | undefined;
  let playbackGeneration = 0;

  function snapshot(): VoiceTakeState {
    return {
      recording: Boolean(active),
      starting: starting
        ? {
            number: starting.number,
            trackId: starting.trackId,
            trackName: starting.trackName,
            startedAt: starting.startedAt,
            startPosition: starting.startPosition,
          }
        : undefined,
      takeNumber,
      active: active ? cloneRecord(active) : undefined,
      finished: finished.map(cloneRecord),
      playback: playback ? clonePlayback(playback) : undefined,
      lastMessage,
    };
  }

  function result(
    outcome: VoiceTakeOutcome,
    message: string,
    extra: Partial<VoiceTakeResult> = {},
  ): VoiceTakeResult {
    lastMessage = message;
    return {
      handled: extra.handled ?? (outcome !== "ignored" || Boolean(extra.command)),
      outcome,
      message,
      state: snapshot(),
      ...extra,
    };
  }

  function nextOperation(
    summary: string,
    trackId: string | undefined,
    changes: Change[],
  ): Operation {
    operationCounter += 1;
    return {
      id: `op_voice_take_${operationCounter}`,
      intent: summary,
      summary,
      trackId,
      mechanism: "control_surface",
      cap: 2,
      precision: "COARSE",
      verifyClass: "V1",
      changes,
      preconditions: [
        "Pro Tools is open and the HUI controller is connected.",
        "The Helix session model order matches the Pro Tools track bank.",
      ],
      toleranceDb: 0,
      reversibility: true,
      approval: "user",
      autoSafe: false,
      phase: "execute",
    };
  }

  function findInputTrack(): Track | undefined {
    return surface.session().tracks.find(isInputTrack);
  }

  function markRecord(number: number, patch: Partial<VoiceTakeRecord>): VoiceTakeRecord | undefined {
    finished = finished.map((record) =>
      record.number === number ? { ...record, ...patch } : record,
    );
    return finished.find((record) => record.number === number);
  }

  function bankToTrack(track: Track): { ok: true; zone: number } | { ok: false; message: string } {
    const session = surface.session();
    const limit = Math.ceil(session.tracks.length / 8) + 2;
    let steps = 0;
    while (steps <= limit) {
      const index = session.tracks.findIndex((candidate) => candidate.id === track.id);
      if (index < 0) {
        return {
          ok: false,
          message: `Track ${track.name} is no longer in the Helix session model.`,
        };
      }
      const zone = index - surface.bankOffset();
      if (zone >= 0 && zone < 8) return { ok: true, zone };
      surface.bank(zone < 0 ? -1 : 1);
      steps += 1;
    }
    return {
      ok: false,
      message: `Could not bank the HUI surface to ${track.name}.`,
    };
  }

  async function readStartPosition(): Promise<number | undefined> {
    if (!timeline) return undefined;
    try {
      const position = await timeline.readPosition();
      return position.ok ? position.value : undefined;
    } catch {
      return undefined;
    }
  }

  async function attachClipRange(record: VoiceTakeRecord): Promise<VoiceTakeRecord> {
    if (!timeline || record.startPosition === undefined) return record;
    // Pro Tools moves the edit cursor to the transport stop point. The clip
    // starts where the take began, so this gives its timeline range without
    // relying on the delayed clip-list refresh.
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
      try {
        const end = await timeline.readPosition();
        if (end.ok && end.value > record.startPosition) {
          return { ...record, clipStart: record.startPosition, clipEnd: end.value };
        }
      } catch {
        /* retry until the deadline */
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    return record;
  }

  async function restoreRecordMode(mode: string): Promise<boolean> {
    if (!timeline) return false;
    try {
      const restored = await timeline.setRecordMode(mode);
      return restored.ok;
    } catch {
      return false;
    }
  }

  function clearPlaybackTimer(): void {
    if (playbackTimer) clearTimeout(playbackTimer);
    playbackTimer = undefined;
  }

  async function stopPlayback(reason: "clip_end" | "stop"): Promise<VoiceTakeResult> {
    const current = playback;
    if (!current) {
      return result("ignored", "No playback is active.", { handled: true });
    }
    clearPlaybackTimer();
    playbackGeneration += 1;
    if (!surface.connected()) {
      playback = undefined;
      const message = `Pro Tools is not connected; playback of take ${current.takeNumber} from ${current.trackName} could not be stopped by Helix.`;
      if (reason === "clip_end") {
        options.onLog?.(message);
        options.onChange?.();
      }
      return result("refused", message, { handled: true });
    }
    const operation = nextOperation(`Stop playback of take ${current.takeNumber}`, undefined, [
      { kind: "transport", command: "stop" },
    ]);
    let execution: AdapterExecutionResult;
    try {
      execution = await surface.execute(operation);
    } catch (error) {
      return result(
        "refused",
        `Pro Tools did not accept transport stop for playback: ${errorMessage(error)}`,
        { handled: true },
      );
    }
    if (execution.status !== "committed") {
      const message = `Pro Tools did not accept transport stop for playback: ${execution.message}`;
      if (reason === "clip_end") {
        playback = undefined;
        options.onLog?.(message);
        options.onChange?.();
      }
      return result("refused", message, { handled: true, operation: execution });
    }
    playback = undefined;
    const message =
      reason === "clip_end"
        ? `Playback of take ${current.takeNumber} from ${current.trackName} finished at clip end; transport stopped.`
        : `Playback of take ${current.takeNumber} from ${current.trackName} stopped; transport stopped.`;
    if (reason === "clip_end") {
      options.onLog?.(message);
      options.onChange?.();
    }
    return result("finished", message, { handled: true, operation: execution });
  }

  async function stopActive(reason: TakeEndReason): Promise<VoiceTakeResult> {
    if (starting) {
      const pending = starting;
      pending.abort.abort();
      await pending.settled;
      if (!active) {
        return result(
          "cancelled",
          `Take ${pending.number} start cancelled before recording began on ${pending.trackName}.`,
          { handled: true },
        );
      }
      // The start committed just before the cancel landed; stop that take too.
    }
    if (!active) {
      return result("ignored", "No take is recording.", { handled: true });
    }
    if (!surface.connected()) {
      return result(
        "refused",
        "HUI adapter is not connected. The take is still marked active; reconnect before stopping it.",
        { handled: true },
      );
    }
    const operation = nextOperation("Stop voice take", active.trackId, [
      { kind: "transport", command: "stop" },
    ]);
    const execution = await surface.execute(operation);
    if (execution.status !== "committed") {
      return result(
        "refused",
        `Pro Tools did not accept transport stop: ${execution.message}`,
        { handled: true, operation: execution },
      );
    }
    const modeToRestore = active.restoreRecordMode;
    const finishedBase: VoiceTakeRecord = {
      ...active,
      status: "finished",
      endedAt: now(),
    endReason: reason,
    };
    delete finishedBase.restoreRecordMode;
    let restoreMessage = "";
    if (modeToRestore) {
      let restored = false;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        restored = await restoreRecordMode(modeToRestore);
        if (restored) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 120));
      }
      restoreMessage = restored
        ? ` Pro Tools record mode restored to ${modeToRestore}.`
        : ` Could not restore Pro Tools record mode to ${modeToRestore}.`;
    }
    const finishedRecord = await attachClipRange(finishedBase);
    finished = [...finished, finishedRecord];
    active = undefined;
    const baseMessage =
      reason === "new_take"
        ? `Take ${finishedRecord.number} finished on ${finishedRecord.trackName}.`
        : `Take ${finishedRecord.number} finished on ${finishedRecord.trackName}; transport stopped.`;
    lastMessage = `${baseMessage}${restoreMessage}`;
    return result("finished", lastMessage, { handled: true, operation: execution });
  }

  async function decideTake(
    decision: TakeDecision,
    destinationOverride?: string,
  ): Promise<VoiceTakeResult> {
    if (decision === "accepted" && destinationOverride) {
      const wanted = destinationOverride.trim().toLowerCase();
      const exists = surface
        .session()
        .tracks.some((track) => track.name.trim().toLowerCase() === wanted);
      if (!exists) {
        return result(
          "refused",
          `Track ${destinationOverride} is not in the Helix session model. The take was not accepted or moved.`,
          { handled: true },
        );
      }
      if (wanted === "input") {
        return result(
          "refused",
          "Microphone is the take recording track. Keep moves the clip to another track.",
          { handled: true },
        );
      }
    }
    let operation: AdapterExecutionResult | undefined;
    if (starting || active) {
      const stopped = await stopActive(decision === "accepted" ? "keep" : "scrap");
      if (stopped.outcome !== "finished") return stopped;
      operation = stopped.operation;
    }
    const target = finished[finished.length - 1];
    if (!target) {
      return result("ignored", "No take is recording or waiting for approval.", {
        handled: true,
      });
    }
    if (target.decision) {
      const label =
        target.decision === "accepted"
          ? "accepted"
          : target.decision === "superseded"
            ? "superseded"
            : "rejected";
      return result("ignored", `Take ${target.number} was already ${label}.`, {
        handled: true,
      });
    }
    const base = `Take ${target.number} finished on ${target.trackName}.`;
    if (decision === "rejected") {
      markRecord(target.number, { decision: "rejected" });
      return result(
        "finished",
        `${base} Take rejected; clip remains on ${target.trackName}.`,
        { handled: true, operation },
      );
    }

    const moveDestination = destinationOverride ?? target.destinationTrack ?? destinationTrack;
    markRecord(target.number, { decision: "accepted", destinationTrack: moveDestination });
    if (
      timeline &&
      (target.clipStart === undefined || target.clipEnd === undefined)
    ) {
      const error =
        "the clip range is not known in Pro Tools, so Helix will not move every clip on Microphone.";
      markRecord(target.number, { moveError: error });
      return result(
        "finished",
        `${base} Take accepted, but clip move to ${moveDestination} failed: ${error} Clip remains on ${target.trackName}.`,
        { handled: true, operation },
      );
    }
    if (!mover) {
      const error = "Pro Tools Scripting client is not available.";
      markRecord(target.number, { moveError: error });
      return result(
        "finished",
        `${base} Take accepted, but clip move to ${moveDestination} failed: ${error} Clip remains on ${target.trackName}.`,
        { handled: true, operation },
      );
    }
    const request: VoiceTakeMoveRequest = {
      fromTrack: target.trackName,
      toTrack: moveDestination,
    };
    if (target.clipStart !== undefined && target.clipEnd !== undefined) {
      request.range = { start: target.clipStart, end: target.clipEnd };
    }
    let move: VoiceTakeMoveResult;
    try {
      move = await mover.moveTakeClip(request);
    } catch (error) {
      const message = errorMessage(error);
      move = {
        ok: false,
        fromTrack: target.trackName,
        toTrack: moveDestination,
        message,
        error: message,
      };
    }
    if (move.ok) {
      markRecord(target.number, { movedTo: moveDestination, moveError: undefined });
      return result(
        "finished",
        `${base} Take accepted; clip moved from ${target.trackName} to ${moveDestination}.`,
        { handled: true, move, operation },
      );
    }
    const error = move.error ?? move.message;
    markRecord(target.number, { moveError: error });
    return result(
      "finished",
      `${base} Take accepted, but clip move to ${moveDestination} failed: ${move.message} Clip remains on ${target.trackName}.`,
      { handled: true, move, operation },
    );
  }

  async function startTake(startOptions: StartTakeOptions = {}): Promise<VoiceTakeResult> {
    if (active) {
      return result(
        "ignored",
        `Take ${active.number} is already recording on ${active.trackName}. Say "Helix, new take" for a fresh take, "Helix, stop" to finish it, or "Helix, keep take" / "Helix, scrap take" to approve it.`,
        { handled: true },
      );
    }
    if (starting) {
      return result(
        "ignored",
        `Take ${starting.number} is already starting on ${starting.trackName}. Wait for record-arm confirmation or say "Helix, stop" to cancel it.`,
        { handled: true },
      );
    }
    if (!surface.connected()) {
      return result(
        "refused",
        "HUI adapter is not connected. Start Pro Tools and connect the local host HUI ports first.",
        { handled: true },
      );
    }
    const track = findInputTrack();
    if (!track) {
      return result(
        "refused",
        "No audio track named Microphone is in the Helix session model. Add a mono audio track named Microphone in Pro Tools and apply the 6-track session model.",
        { handled: true },
      );
    }
    const zone = bankToTrack(track);
    if (!zone.ok) {
      return result("refused", zone.message, { handled: true });
    }
    const startPosition = startOptions.positionReady
      ? startOptions.position
      : await readStartPosition();
    const candidateNumber = takeNumber + 1;
    const operation = nextOperation(`Record take ${candidateNumber} on ${track.name}`, track.id, [
      { kind: "arm", trackId: track.id, enabled: true },
      { kind: "transport", command: "record" },
      { kind: "transport", command: "play" },
    ]);
    let resolveSettled: () => void = () => {};
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const pending = {
      number: candidateNumber,
      trackId: track.id,
      trackName: track.name,
      startedAt: now(),
      startPosition,
      destinationTrack: startOptions.destinationTrack,
      retryOf: startOptions.retryOf,
      recordMode: startOptions.recordMode,
      restoreRecordMode: startOptions.restoreRecordMode,
      abort: new AbortController(),
      settled,
      resolveSettled,
    };
    starting = pending;
    let execution: AdapterExecutionResult;
    try {
      execution = await surface.execute(operation, pending.abort.signal);
    } catch (error) {
      if (starting === pending) starting = undefined;
      pending.resolveSettled();
      return result(
        "refused",
        `Pro Tools did not accept record arm and transport record: ${errorMessage(error)}`,
        { handled: true },
      );
    }
    if (execution.status === "committed") {
      takeNumber = candidateNumber;
      active = {
        number: candidateNumber,
        trackId: track.id,
        trackName: track.name,
        startedAt: pending.startedAt,
        status: "recording",
        startPosition,
        destinationTrack: startOptions.destinationTrack,
        retryOf: startOptions.retryOf,
        recordMode: startOptions.recordMode,
        restoreRecordMode: startOptions.restoreRecordMode,
      };
      if (starting === pending) starting = undefined;
      pending.resolveSettled();
      return result(
        "started",
        `Take ${candidateNumber} recording started on ${track.name} (Pro Tools confirmed record-arm, transport record, and play).`,
        { handled: true, operation: execution },
      );
    }
    if (starting === pending) starting = undefined;
    pending.resolveSettled();
    if (pending.abort.signal.aborted || execution.status === "cancelled") {
      return result(
        "cancelled",
        `Take ${pending.number} start cancelled before recording began on ${pending.trackName}.`,
        { handled: true, operation: execution },
      );
    }
    return result(
      "refused",
      `Pro Tools did not accept record arm and transport record: ${execution.message}`,
      { handled: true, operation: execution },
    );
  }

  async function retryTake(): Promise<VoiceTakeResult> {
    if (starting || active) {
      return result(
        "ignored",
        `Take ${active?.number ?? starting?.number} is recording. Say "Helix, stop" or "Helix, keep take" before punch.`,
        { handled: true },
      );
    }
    if (playback) {
      return result(
        "ignored",
        `Playback of take ${playback.takeNumber} from ${playback.trackName} is active. Say "Helix, stop" before punch.`,
        { handled: true },
      );
    }
    if (!surface.connected()) {
      return result(
        "refused",
        "HUI adapter is not connected. Start Pro Tools and connect the local host HUI ports first.",
        { handled: true },
      );
    }
    const track = findInputTrack();
    if (!track) {
      return result(
        "refused",
        "No audio track named Microphone is in the Helix session model. Add a mono audio track named Microphone in Pro Tools and apply the 6-track session model.",
        { handled: true },
      );
    }
    const zone = bankToTrack(track);
    if (!zone.ok) {
      return result("refused", zone.message, { handled: true });
    }
    const previous = finished[finished.length - 1];
    if (!previous) {
      return result(
        "refused",
        "No finished take to punch. Record a take, stop it, then say punch.",
        { handled: true },
      );
    }
    if (previous.decision === "accepted" || previous.movedTo) {
      return result(
        "refused",
        `Take ${previous.number} was already accepted${previous.movedTo ? ` and moved to ${previous.movedTo}` : ""}. Punch can only replace a take that is still on ${previous.trackName}.`,
        { handled: true },
      );
    }
    if (previous.decision === "superseded") {
      return result("refused", `Take ${previous.number} was already superseded.`, {
        handled: true,
      });
    }
    if (previous.startPosition === undefined) {
      return result(
        "refused",
        `Take ${previous.number} has no saved start position in Pro Tools, so punch cannot return to the same position. Record a new take.`,
        { handled: true },
      );
    }
    if (!timeline) {
      return result(
        "refused",
        "Pro Tools Scripting timeline is not available, so punch cannot set the take position. Start Pro Tools scripting and retry.",
        { handled: true },
      );
    }
    const punchPosition = previous.startPosition;
    let recordMode: string | undefined;
    let restoreMode: string | undefined;
    let modeNote =
      "Pro Tools record mode could not be checked; the new take layers over the old clip on Microphone.";
    try {
      const currentMode = await timeline.getRecordMode();
      if (currentMode.ok) {
        recordMode = currentMode.value;
        if (
          currentMode.value === DESTRUCTIVE_RECORD_MODE ||
          currentMode.value === "RMode_Destructive"
        ) {
          modeNote = "Pro Tools record mode is Destructive.";
        } else {
          const changed = await timeline.setRecordMode(DESTRUCTIVE_RECORD_MODE);
          if (changed.ok) {
            recordMode = DESTRUCTIVE_RECORD_MODE;
            restoreMode = currentMode.value;
            modeNote = "Pro Tools record mode set to Destructive.";
          } else {
            modeNote = `Pro Tools did not switch to Destructive record mode (${changed.message}); the new take layers over the old clip on Microphone.`;
            // The rejected request can still change Pro Tools' mode; restore it.
            await timeline.setRecordMode(currentMode.value);
          }
        }
      } else {
        modeNote = `Pro Tools record mode could not be read (${currentMode.message}); the new take layers over the old clip on Microphone.`;
      }
    } catch (error) {
      modeNote = `Could not set Destructive record mode (${errorMessage(error)}); the new take layers over the old clip on Microphone.`;
    }
    let positioned: VoiceTakeTimelineResult<number>;
    try {
      positioned = await timeline.setPosition(punchPosition);
    } catch (error) {
      positioned = { ok: false, message: errorMessage(error), error: errorMessage(error) };
    }
    if (!positioned.ok) {
      if (restoreMode) await restoreRecordMode(restoreMode);
      return result(
        "refused",
        `Could not set the punch position at sample ${punchPosition}: ${positioned.message}. No record press was sent.`,
        { handled: true },
      );
    }
    const started = await startTake({
      position: punchPosition,
      positionReady: true,
      destinationTrack: previous.destinationTrack ?? destinationTrack,
      retryOf: previous.number,
      recordMode,
      restoreRecordMode: restoreMode,
    });
    if (started.outcome !== "started") {
      if (restoreMode) await restoreRecordMode(restoreMode);
      return started;
    }
    const newNumber = snapshot().active?.number;
    markRecord(previous.number, {
      decision: "superseded",
      supersededBy: newNumber,
    });
    const message = `Take ${previous.number} superseded. Take ${newNumber} recording started on ${track.name} at sample ${punchPosition} (same start as take ${previous.number}) (Pro Tools confirmed record-arm, transport record, and play). ${modeNote}`;
    return result("started", message, { handled: true, operation: started.operation });
  }

  async function playLatestTake(trackFilter?: string): Promise<VoiceTakeResult> {
    if (starting || active) {
      return result(
        "ignored",
        `Take ${active?.number ?? starting?.number} is recording. Finish it before playback.`,
        { handled: true },
      );
    }
    if (playback) {
      return result(
        "ignored",
        `Playback of take ${playback.takeNumber} from ${playback.trackName} is already active. Say "Helix, stop" to stop it.`,
        { handled: true },
      );
    }
    if (!surface.connected()) {
      return result(
        "refused",
        "HUI adapter is not connected. Start Pro Tools and connect the local host HUI ports first.",
        { handled: true },
      );
    }
    let target: VoiceTakeRecord | undefined;
    if (trackFilter) {
      const wanted = trackFilter.trim().toLowerCase();
      const exists = surface
        .session()
        .tracks.some((track) => track.name.trim().toLowerCase() === wanted);
      if (!exists) {
        return result("refused", `Track ${trackFilter} is not in the Helix session model.`, {
          handled: true,
        });
      }
      target = [...finished]
        .reverse()
        .find(
          (record) => (record.movedTo ?? record.trackName).trim().toLowerCase() === wanted,
        );
      if (!target) {
        return result(
          "refused",
          `No finished take on ${trackFilter} to play back. Record and stop a take first, or keep a take to ${trackFilter}.`,
          { handled: true },
        );
      }
      if (target.decision === "superseded") {
        return result(
          "refused",
          `Take ${target.number} on ${trackFilter} was superseded. Record or finish the replacement take before playback.`,
          { handled: true },
        );
      }
    } else {
      target = finished[finished.length - 1];
      if (!target) {
        return result("refused", "No finished take to play back. Record and stop a take first.", {
          handled: true,
        });
      }
      if (target.decision === "superseded") {
        return result(
          "refused",
          `Take ${target.number} was superseded. Record or finish the replacement take before playback.`,
          { handled: true },
        );
      }
    }
    const { clipStart, clipEnd } = target;
    if (clipStart === undefined || clipEnd === undefined || clipEnd <= clipStart) {
      return result(
        "refused",
        `Take ${target.number} has no saved clip range in Pro Tools, so it cannot be played back.`,
        { handled: true },
      );
    }
    if (!timeline) {
      return result(
        "refused",
        "Pro Tools Scripting timeline is not available, so playback cannot start from the clip start.",
        { handled: true },
      );
    }
    const playTrack = target.movedTo ?? target.trackName;
    let positioned: VoiceTakeTimelineResult<number>;
    try {
      positioned = await timeline.setPosition(clipStart);
    } catch (error) {
      positioned = { ok: false, message: errorMessage(error), error: errorMessage(error) };
    }
    if (!positioned.ok) {
      return result(
        "refused",
        `Could not set the playback start at sample ${clipStart}: ${positioned.message}.`,
        { handled: true },
      );
    }
    const operation = nextOperation(`Play back take ${target.number} from ${playTrack}`, target.trackId, [
      { kind: "transport", command: "play" },
    ]);
    const wallStart = Date.now();
    let execution: AdapterExecutionResult;
    try {
      execution = await surface.execute(operation);
    } catch (error) {
      return result(
        "refused",
        `Pro Tools did not accept transport play: ${errorMessage(error)}`,
        { handled: true },
      );
    }
    if (execution.status !== "committed") {
      return result(
        "refused",
        `Pro Tools did not accept transport play: ${execution.message}`,
        { handled: true, operation: execution },
      );
    }
    let playingConfirmed = false;
    const deadline = Date.now() + 1_200;
    while (Date.now() < deadline) {
      try {
        const state = await timeline.getTransportState();
        if (!state.ok) {
          playingConfirmed = true;
          break;
        }
        if (state.value.includes("Playing")) {
          playingConfirmed = true;
          break;
        }
      } catch {
        playingConfirmed = true;
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
    if (!playingConfirmed) {
      try {
        await surface.execute(
          nextOperation("Stop playback after failed start", undefined, [
            { kind: "transport", command: "stop" },
          ]),
        );
      } catch {
        /* stop is best effort */
      }
      return result("refused", "Pro Tools did not confirm transport play.", {
        handled: true,
        operation: execution,
      });
    }
    const sampleRate = surface.session().sampleRate || 48_000;
    const durationMs = ((clipEnd - clipStart) / sampleRate) * 1_000;
    const startedAt = now();
    const elapsed = Math.max(0, Date.now() - wallStart);
    const remaining = Math.max(0, durationMs - elapsed);
    playback = {
      takeNumber: target.number,
      trackName: playTrack,
      clipStart,
      clipEnd,
      startedAt,
      durationMs,
    };
    clearPlaybackTimer();
    playbackGeneration += 1;
    const generation = playbackGeneration;
    playbackTimer = setTimeout(() => {
      if (playbackGeneration === generation && playback) {
        void stopPlayback("clip_end");
      }
    }, remaining);
    playbackTimer.unref?.();
    const seconds = (durationMs / 1_000).toFixed(2);
    const message = `Playing take ${target.number} from ${playTrack} at sample ${clipStart} to ${clipEnd} (${seconds} s). Say "Helix, stop" to stop playback.`;
    return result("playing", message, {
      handled: true,
      operation: execution,
      playback: snapshot().playback,
    });
  }

  async function handleText(text: string): Promise<VoiceTakeResult> {
    const parsed = parseVoiceCommandDetailed(text);
    const command = parsed.ok ? parsed.command : undefined;
    if (playback) {
      if (command?.kind === "stop_take") {
        return await stopPlayback("stop");
      }
      const heard = command ? `"${command.phrase}"` : JSON.stringify(text);
      return result(
        "ignored",
        `Playback of take ${playback.takeNumber} from ${playback.trackName} is active; ignored ${heard} so playback audio cannot start or change a take. Say "Helix, stop" to stop playback.`,
        { handled: Boolean(command) },
      );
    }
    if (!command) {
      const message =
        !parsed.ok && parsed.reason === "invalid"
          ? `${parsed.message} No action was sent to Pro Tools.`
          : 'No Helix wake command found. Say "Helix" then an action: record, new take, stop, keep, scrap, punch, or play. Add an optional object or modifier, for example "Helix, record take on Instrumental" or "Helix, keep take to Double".';
      return result("ignored", message, { handled: false });
    }
    if (command.kind === "start_take") {
      return await startTake({ destinationTrack: command.destinationTrack });
    }
    if (command.kind === "stop_take") {
      return await stopActive("stop");
    }
    if (command.kind === "keep_take") {
      return await decideTake("accepted", command.destinationTrack);
    }
    if (command.kind === "scrap_take") {
      return await decideTake("rejected");
    }
    if (command.kind === "retry_take") {
      return await retryTake();
    }
    if (command.kind === "play_take") {
      return await playLatestTake(command.track);
    }
    if (starting) {
      const stopped = await stopActive("new_take");
      if (stopped.outcome === "refused") return stopped;
      if (stopped.outcome !== "cancelled") {
        const started = await startTake({ destinationTrack: command.destinationTrack });
        if (started.outcome !== "started") {
          return result("refused", `${stopped.message} ${started.message}`, {
            operation: started.operation,
          });
        }
        return result("started", `${stopped.message} ${started.message}`, {
          operation: started.operation,
        });
      }
      return await startTake({ destinationTrack: command.destinationTrack });
    }
    if (!active) {
      return await startTake({ destinationTrack: command.destinationTrack });
    }
    const stopped = await stopActive("new_take");
    if (stopped.outcome !== "finished") return stopped;
    const started = await startTake({ destinationTrack: command.destinationTrack });
    if (started.outcome !== "started") {
      return result(
        "refused",
        `${stopped.message} ${started.message}`,
        { operation: started.operation },
      );
    }
    return result(
      "started",
      `${stopped.message} ${started.message}`,
      { operation: started.operation },
    );
  }

  return {
    handleText,
    state: snapshot,
  };
}
