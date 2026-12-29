import type { AdapterExecutionResult } from "../udawca/adapter.ts";
import type { Change, Operation, SessionState, Track } from "./types.ts";
import { parseVoiceCommand, type VoiceCommand } from "./voice-commands.ts";

export type TakeEndReason = "stop" | "new_take";

export interface VoiceTakeRecord {
  number: number;
  trackId: string;
  trackName: string;
  startedAt: number;
  endedAt?: number;
  endReason?: TakeEndReason;
  status: "recording" | "finished";
}

export interface VoiceTakeState {
  recording: boolean;
  takeNumber: number;
  active?: VoiceTakeRecord;
  finished: VoiceTakeRecord[];
  lastMessage?: string;
}

export type VoiceTakeOutcome = "ignored" | "started" | "finished" | "refused";

export interface VoiceTakeResult {
  handled: boolean;
  command?: VoiceCommand;
  outcome: VoiceTakeOutcome;
  message: string;
  operation?: AdapterExecutionResult;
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
  execute(operation: Operation): Promise<AdapterExecutionResult>;
}

export interface VoiceTakeControllerOptions {
  surface: VoiceTakeSurface;
  now?: () => number;
}

export interface VoiceTakeController {
  handleText(text: string): Promise<VoiceTakeResult>;
  state(): VoiceTakeState;
}

function isVocalTrack(track: Track): boolean {
  return track.kind === "audio" && /vocal|vox/i.test(track.name);
}

function cloneRecord(record: VoiceTakeRecord): VoiceTakeRecord {
  return { ...record };
}

/**
 * Voice take state machine.
 *
 * - A take starts when the HUI adapter successfully sends record-arm for the
 *   vocal track, the transport record button, and transport play. Pro Tools
 *   arms transport record on its own; play makes the transport roll.
 * - A take is finished when the stop command succeeds (transport stop), when
 *   "new take" stops the current take before starting a fresh one, or when the
 *   host reports the command was refused (nothing is started in that case).
 * - HUI cannot create or rename a track. The vocal track is the first audio
 *   track in the Helix session model whose name contains "Vocal" or "Vox".
 *   The controller banks the HUI surface to that track if it is outside the
 *   current eight-fader bank.
 */
export function createVoiceTakeController(
  options: VoiceTakeControllerOptions,
): VoiceTakeController {
  const { surface } = options;
  const now = options.now ?? (() => Date.now());
  let active: VoiceTakeRecord | undefined;
  let finished: VoiceTakeRecord[] = [];
  let takeNumber = 0;
  let operationCounter = 0;
  let lastMessage: string | undefined;

  function snapshot(): VoiceTakeState {
    return {
      recording: Boolean(active),
      takeNumber,
      active: active ? cloneRecord(active) : undefined,
      finished: finished.map(cloneRecord),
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

  function findVocalTrack(): Track | undefined {
    return surface.session().tracks.find(isVocalTrack);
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

  async function stopActive(reason: TakeEndReason): Promise<VoiceTakeResult> {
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
    const finishedRecord: VoiceTakeRecord = {
      ...active,
      status: "finished",
      endedAt: now(),
      endReason: reason,
    };
    finished = [...finished, finishedRecord];
    active = undefined;
    lastMessage =
      reason === "new_take"
        ? `Take ${finishedRecord.number} finished on ${finishedRecord.trackName}.`
        : `Take ${finishedRecord.number} finished on ${finishedRecord.trackName}; transport stopped.`;
    return result("finished", lastMessage, { handled: true, operation: execution });
  }

  async function startTake(): Promise<VoiceTakeResult> {
    if (active) {
      return result(
        "ignored",
        `Take ${active.number} is already recording on ${active.trackName}. Say "Helix, new take" for a fresh take or "Helix, stop" to finish it.`,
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
    const track = findVocalTrack();
    if (!track) {
      return result(
        "refused",
        "No audio track named Vocal is in the Helix session model. HUI cannot create or name a track; create the vocal track in Pro Tools and use a matching session model.",
        { handled: true },
      );
    }
    const zone = bankToTrack(track);
    if (!zone.ok) {
      return result("refused", zone.message, { handled: true });
    }
    const candidateNumber = takeNumber + 1;
    const operation = nextOperation(`Record take ${candidateNumber} on ${track.name}`, track.id, [
      { kind: "arm", trackId: track.id, enabled: true },
      { kind: "transport", command: "record" },
      { kind: "transport", command: "play" },
    ]);
    const execution = await surface.execute(operation);
    if (execution.status !== "committed") {
      return result(
        "refused",
        `Pro Tools did not accept record arm and transport record: ${execution.message}`,
        { handled: true, operation: execution },
      );
    }
    takeNumber = candidateNumber;
    active = {
      number: candidateNumber,
      trackId: track.id,
      trackName: track.name,
      startedAt: now(),
      status: "recording",
    };
    return result(
      "started",
      `Take ${candidateNumber} recording started on ${track.name} (HUI record-arm, transport record, and play sent).`,
      { handled: true, operation: execution },
    );
  }

  async function handleText(text: string): Promise<VoiceTakeResult> {
    const command = parseVoiceCommand(text);
    if (!command) {
      return result(
        "ignored",
        'No Helix wake command found. Say "Helix, record take", "Helix, new take", or "Helix, stop".',
        { handled: false },
      );
    }
    if (command.kind === "start_take") {
      return await startTake();
    }
    if (command.kind === "stop_take") {
      return await stopActive("stop");
    }
    if (!active) {
      return await startTake();
    }
    const stopped = await stopActive("new_take");
    if (stopped.outcome !== "finished") return stopped;
    const started = await startTake();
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
