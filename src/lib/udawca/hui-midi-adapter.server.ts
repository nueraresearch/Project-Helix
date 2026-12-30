import type { Change, Operation, SessionState, Track } from "../helix/types.ts";
import { cloneSession, createDemoSession, findTrack } from "../helix/session.ts";
import { hostById, muteStatusText } from "../helix/hosts.ts";
import {
  HUI,
  HuiDecoder,
  encodeHuiButtonPress,
  encodeHuiFaderGesture,
  encodeHuiPing,
  encodeHuiPingReply,
  encodeHuiRelativeKnob,
  encodeHuiSendMode,
  fader14FromNormalized,
  isHuiPing,
  normalizedFromDb,
  type MidiMessage,
} from "./hui-protocol.ts";
import type {
  AdapterDescriptor,
  AdapterExecutionResult,
  AdapterHealth,
  AdapterVerificationResult,
  HelixAdapter,
} from "./adapter.ts";
import { createNodeMidiPort, type NativeMidiPort } from "./native-midi.server.ts";

export type HuiMidiPort = NativeMidiPort;
export { createNodeMidiPort as createNodeHuiMidiPort } from "./native-midi.server.ts";

export interface HuiTakeStateControlResult {
  ok: boolean;
  message: string;
}

export interface HuiTakeStateVerifier {
  /** True when Pro Tools reports the named track as record-enabled. */
  isTrackRecordEnabled(trackName: string): Promise<boolean>;
  /** True when Pro Tools reports the transport record button as latched. */
  isTransportRecordArmed(): Promise<boolean>;
  /** Direct PTSL arm/transport control with state confirmation, when available. */
  setTrackRecordEnabled?(trackName: string, enabled: boolean): Promise<HuiTakeStateControlResult>;
  setTransportRecordArmed?(armed: boolean): Promise<HuiTakeStateControlResult>;
  setTransportPlaying?(playing: boolean): Promise<HuiTakeStateControlResult>;
}

export interface ProToolsHuiConfig {
  inputPort: string;
  outputPort: string;
  pingIntervalMs?: number;
  staleAfterMs?: number;
  bankOffset?: number;
  sendStepDb?: number;
  recordSettleMs?: number;
  /** How long to wait for Pro Tools LED feedback after an arm press. */
  armConfirmMs?: number;
  /** How long to wait for the transport record LED after a record press. */
  recordConfirmMs?: number;
  /** How long to wait for the transport play LED after a play press. */
  playConfirmMs?: number;
  /** How long to wait for Pro Tools mute feedback before reporting the request as sent. */
  muteConfirmMs?: number;
  /** Grace period for Pro Tools' blinking record-ready/record LEDs. */
  ledHoldMs?: number;
  /** Fast Pro Tools state check for the take start gates. Falls back to HUI LEDs when omitted. */
  takeState?: HuiTakeStateVerifier;
  /** Optional timing log hook for the take start stages. */
  onTiming?: (message: string) => void;
  onFeedback?: (session: SessionState) => void;
}

export interface ProToolsHuiAdapter extends HelixAdapter {
  readonly config: ProToolsHuiConfig & {
    pingIntervalMs: number;
    staleAfterMs: number;
    bankOffset: number;
    sendStepDb: number;
    recordSettleMs: number;
    armConfirmMs: number;
    recordConfirmMs: number;
    playConfirmMs: number;
    ledHoldMs: number;
  };
  bank(delta: -1 | 1): void;
}

export const protoolsHuiDescriptor: AdapterDescriptor = {
  id: "protools-hui-native",
  label: "Pro Tools · native HUI",
  version: "0.4.0-dev",
  host: "protools",
  protocol: "HUI",
  platforms: ["windows", "macos", "linux"],
};

export function createProToolsHuiAdapter(
  config: ProToolsHuiConfig,
  port: HuiMidiPort,
  initial: SessionState = createDemoSession(),
): ProToolsHuiAdapter {
  const settings = {
    pingIntervalMs: 1_000,
    staleAfterMs: 2_000,
    bankOffset: 0,
    sendStepDb: 0.5,
    // Generic record+play operations have no LED gate, so they wait before play.
    // The take start path waits for the record LED instead and sends play at once.
    recordSettleMs: 300,
    armConfirmMs: 1_500,
    recordConfirmMs: 1_500,
    playConfirmMs: 1_500,
    muteConfirmMs: 250,
    // Pro Tools blinks record-ready and record LEDs while they are active.
    // Keep the LED state between blink pulses and clear it after this hold.
    ledHoldMs: 1_600,
    onFeedback: undefined,
    ...config,
  };
  const caps = hostById("protools");
  const decoder = new HuiDecoder();
  let state: AdapterHealth["state"] = "disconnected";
  let permission: AdapterHealth["permission"] = "unknown";
  const session = cloneSession(initial);
  let lastSeenAt: number | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let lastError: string | undefined;
  let activeSendIndex = 0;
  const feedbackWaiters = new Set<() => void>();
  const armLedOnAt = new Map<string, number>();
  const armLedVersion = new Map<string, number>();
  const armClearTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let recordLedOnAt: number | undefined;
  let recordLedVersion = 0;
  let recordLedTimer: ReturnType<typeof setTimeout> | undefined;
  let playLedOnAt: number | undefined;
  let playLedVersion = 0;
  let feedbackVersion = 0;

  function health(): AdapterHealth {
    const stale =
      state === "connected" &&
      lastSeenAt !== undefined &&
      Date.now() - lastSeenAt > settings.staleAfterMs;
    const effectiveState = stale ? "stale" : state;
    return {
      state: effectiveState,
      permission,
      lastSeenAt,
      staleAfterMs: settings.staleAfterMs,
      message:
        lastError ??
        (effectiveState === "connected"
          ? `HUI connected to ${settings.inputPort} ↔ ${settings.outputPort}.`
          : effectiveState === "stale"
            ? "HUI input has gone stale; reconnect before committing more work."
            : "Native HUI adapter is disconnected."),
    };
  }

  function sendAll(messages: MidiMessage[]): void {
    for (const message of messages) port.send(message);
  }

  function notifyFeedback(): void {
    for (const waiter of [...feedbackWaiters]) waiter();
  }

  function clearArmTimer(trackId: string): void {
    const timer = armClearTimers.get(trackId);
    if (timer) clearTimeout(timer);
    armClearTimers.delete(trackId);
  }

  function recordArmLedOn(track: Track, at: number): void {
    track.arm = true;
    track.feedbackAt = at;
    armLedOnAt.set(track.id, at);
    armLedVersion.set(track.id, (armLedVersion.get(track.id) ?? 0) + 1);
    clearArmTimer(track.id);
    const timer = setTimeout(() => {
      if (armLedOnAt.get(track.id) !== at) return;
      armLedOnAt.delete(track.id);
      armClearTimers.delete(track.id);
      track.arm = false;
      track.feedbackAt = Date.now();
      settings.onFeedback?.(cloneSession(session));
      notifyFeedback();
    }, settings.ledHoldMs);
    timer.unref?.();
    armClearTimers.set(track.id, timer);
  }

  function recordTransportRecordOn(at: number): void {
    recordLedOnAt = at;
    recordLedVersion += 1;
    if (recordLedTimer) clearTimeout(recordLedTimer);
    const timer = setTimeout(() => {
      if (recordLedOnAt !== at) return;
      recordLedOnAt = undefined;
      recordLedTimer = undefined;
      notifyFeedback();
    }, settings.ledHoldMs);
    timer.unref?.();
    recordLedTimer = timer;
  }

  function clearRecordLed(): void {
    recordLedOnAt = undefined;
    if (recordLedTimer) clearTimeout(recordLedTimer);
    recordLedTimer = undefined;
  }

  function sendButtonPress(cc: number): void {
    sendAll(encodeHuiButtonPress(cc));
  }

  function onMessage(message: number[]): void {
    lastSeenAt = Date.now();
    if (state === "connected" && isHuiPing(message)) port.send(encodeHuiPingReply());
    const event = decoder.decode(message);
    if (event.kind === "fader") {
      const track = session.tracks[settings.bankOffset + event.zone];
      if (track) {
        track.volumeDb = (event.value14 / 16383) * 72 - 60;
        track.feedbackAt = Date.now();
      }
    }
    if (event.kind === "meter") {
      const track = session.tracks[settings.bankOffset + event.zone];
      if (track) {
        const db = -60 + (event.value / 15) * 60;
        if (event.side === "left") track.meterLeftDb = db;
        else track.meterRightDb = db;
        track.feedbackAt = Date.now();
      }
    }
    if (event.kind === "knob_feedback") {
      const track = session.tracks[settings.bankOffset + event.zone];
      const send = track?.sends[activeSendIndex];
      if (send) {
        send.db = -60 + (event.value / 127) * 72;
        track.feedbackAt = Date.now();
      }
    }
    if (event.kind === "button") {
      feedbackVersion += 1;
      const now = Date.now();
      if (event.zone < 8) {
        const track = session.tracks[settings.bankOffset + event.zone];
        if (track) {
          if (event.port === 2) {
            track.mute = event.down;
            track.feedbackAt = now;
          }
          if (event.port === 3) {
            track.solo = event.down;
            track.feedbackAt = now;
          }
          if (event.port === 7) {
            if (event.down) recordArmLedOn(track, now);
            else track.feedbackAt = now;
          }
        }
      } else if (event.zone === 14 && event.port === 5) {
        // Transport record LED. Pro Tools blinks it while record is latched.
        if (event.down) recordTransportRecordOn(now);
      } else if (event.zone === 14 && event.port === 4) {
        // Transport play LED.
        if (event.down) {
          playLedOnAt = now;
          playLedVersion += 1;
          session.playing = true;
        } else {
          playLedOnAt = undefined;
          session.playing = false;
        }
      } else if (event.zone === 14 && event.port === 3 && event.down) {
        session.playing = false;
        playLedOnAt = undefined;
        clearRecordLed();
      }
    }
    settings.onFeedback?.(cloneSession(session));
    notifyFeedback();
  }

  function connect(): Promise<AdapterHealth> {
    try {
      lastError = undefined;
      port.open(settings.inputPort, settings.outputPort, onMessage, (error) => {
        lastError = error.message;
        state = "error";
      });
      state = "connected";
      permission = "granted";
      lastSeenAt = Date.now();
      pingTimer = setInterval(() => {
        if (state === "connected") port.send(encodeHuiPing());
      }, settings.pingIntervalMs);
      return Promise.resolve(health());
    } catch (error) {
      state = "error";
      permission = "unknown";
      lastError = error instanceof Error ? error.message : String(error);
      return Promise.reject(new Error(lastError));
    }
  }

  function trackZone(trackId: string): number | undefined {
    const index = session.tracks.findIndex((track) => track.id === trackId);
    const zone = index - settings.bankOffset;
    return zone >= 0 && zone < 8 ? zone : undefined;
  }

  function changeMessages(change: Change): MidiMessage[] | undefined {
    if (change.kind === "transport") {
      const cc = {
        play: HUI.button.play,
        stop: HUI.button.stop,
        return: HUI.button.returnToZero,
        record: HUI.button.record,
      }[change.command];
      return encodeHuiButtonPress(cc);
    }
    const zone = trackZone(change.trackId);
    if (zone === undefined) return undefined;
    if (change.kind === "mute") return encodeHuiButtonPress(zone * 8 + HUI.button.mute);
    if (change.kind === "solo") return encodeHuiButtonPress(zone * 8 + HUI.button.solo);
    if (change.kind === "arm") return encodeHuiButtonPress(zone * 8 + HUI.button.arm);
    if (change.kind === "volume") {
      const track = findTrack(session, change.trackId);
      const db = change.absDb ?? (track?.volumeDb ?? 0) + (change.deltaDb ?? 0);
      return encodeHuiFaderGesture(zone, fader14FromNormalized(normalizedFromDb(db)));
    }
    if (change.kind === "send") {
      const track = findTrack(session, change.trackId);
      const sendIndex =
        change.sendIndex ?? track?.sends.findIndex((send) => send.dest === change.dest) ?? -1;
      const send = track?.sends[sendIndex];
      if (!track || sendIndex < 0 || !send || send.dest !== change.dest) return undefined;
      activeSendIndex = sendIndex;
      return [
        ...encodeHuiSendMode(sendIndex),
        encodeHuiRelativeKnob(zone, (change.db - send.db) / settings.sendStepDb),
      ];
    }
    return undefined;
  }

  function applyOptimistic(change: Change): void {
    if (change.kind === "transport") {
      if (change.command === "play") session.playing = true;
      if (change.command === "stop") session.playing = false;
      if (change.command === "return") session.playhead = 0;
      return;
    }
    const track = findTrack(session, change.trackId);
    if (!track) return;
    if (change.kind === "mute" || change.kind === "solo" || change.kind === "arm")
      track[change.kind] = change.enabled;
    if (change.kind === "volume")
      track.volumeDb = change.absDb ?? track.volumeDb + (change.deltaDb ?? 0);
    if (change.kind === "send") {
      const send = track.sends.find((candidate) => candidate.dest === change.dest);
      if (send) send.db = change.db;
    }
  }

  function waitForFeedback(
    predicate: () => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
    verify?: () => Promise<boolean>,
  ): Promise<"confirmed" | "timeout" | "aborted"> {
    if (signal?.aborted) return Promise.resolve("aborted");
    if (predicate()) return Promise.resolve("confirmed");
    return new Promise((resolve) => {
      let done = false;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      let polling = false;
      const finish = (value: "confirmed" | "timeout" | "aborted") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (pollTimer) clearTimeout(pollTimer);
        feedbackWaiters.delete(check);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const check = () => {
        if (predicate()) finish("confirmed");
      };
      const onAbort = () => finish("aborted");
      const timer = setTimeout(() => finish("timeout"), Math.max(1, timeoutMs));
      feedbackWaiters.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (verify) {
        const poll = async () => {
          if (done || polling) return;
          polling = true;
          try {
            if (await verify()) finish("confirmed");
          } catch {
            /* fall back to HUI LED feedback */
          } finally {
            polling = false;
          }
          if (!done) pollTimer = setTimeout(() => void poll(), 20);
        };
        pollTimer = setTimeout(() => void poll(), 0);
      }
    });
  }

  function delayUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const finish = (completed: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(completed);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(true), Math.max(0, ms));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function stopTransport(): Promise<void> {
    clearRecordLed();
    if (settings.takeState?.setTransportPlaying) {
      try {
        const stopped = await settings.takeState.setTransportPlaying(false);
        if (stopped.ok) return;
      } catch {
        /* fall back to the HUI stop press */
      }
    }
    sendButtonPress(HUI.button.stop);
  }

  async function confirmArm(
    track: Track,
    zone: number,
    signal?: AbortSignal,
    onPress?: () => void,
  ): Promise<"confirmed" | "direct" | "timeout" | "aborted"> {
    if (signal?.aborted) return "aborted";
    // A track that is already armed is known from LED feedback or Pro Tools
    // state. Never press arm blindly: one press would disarm it. The HUI arm
    // LED blinks, so its hold timer can expire while Input stays armed.
    if (track.arm && (armLedOnAt.get(track.id) ?? 0) > 0) return "confirmed";
    if (settings.takeState) {
      try {
        if (await settings.takeState.isTrackRecordEnabled(track.name)) {
          if (!track.arm) {
            track.arm = true;
            track.feedbackAt = Date.now();
            settings.onFeedback?.(cloneSession(session));
          }
          return "confirmed";
        }
        // HUI record-arm buttons can be ignored by Pro Tools, while PTSL
        // reports and sets the same track state. Prefer PTSL when present.
        if (settings.takeState.setTrackRecordEnabled) {
          onPress?.();
          const armed = await settings.takeState.setTrackRecordEnabled(track.name, true);
          if (armed.ok && (await settings.takeState.isTrackRecordEnabled(track.name))) {
            track.arm = true;
            track.feedbackAt = Date.now();
            settings.onFeedback?.(cloneSession(session));
            return "direct";
          }
        }
      } catch {
        /* fall back to the HUI arm press */
      }
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted) return "aborted";
      const baseline = armLedVersion.get(track.id) ?? 0;
      onPress?.();
      sendButtonPress(zone * 8 + HUI.button.arm);
      const result = await waitForFeedback(
        () => (armLedVersion.get(track.id) ?? 0) > baseline,
        settings.armConfirmMs,
        signal,
        settings.takeState
          ? async () => await settings.takeState!.isTrackRecordEnabled(track.name)
          : undefined,
      );
      if (result !== "timeout") return result;
    }
    return "timeout";
  }

  async function executeTakeStart(
    operation: Operation,
    armChange: Extract<Change, { kind: "arm" }>,
    supportedCount: number,
    signal?: AbortSignal,
  ): Promise<AdapterExecutionResult> {
    const track = findTrack(session, armChange.trackId);
    const zone = trackZone(armChange.trackId);
    if (!track || zone === undefined)
      return refused(operation, "Track is outside the current HUI bank; cannot record-arm.");

    let armPressAt = 0;
    const armed = await confirmArm(track, zone, signal, () => {
      armPressAt = Date.now();
    });
    if (armed === "aborted") return cancelled(operation);
    if (armed !== "confirmed" && armed !== "direct") {
      return refused(
        operation,
        `Pro Tools did not confirm record-arm on ${track.name}: the track arm LED stayed off after two HUI presses.`,
      );
    }
    let directTransport = armed === "direct";
    settings.onTiming?.(
      armPressAt
        ? `arm command -> arm confirm: ${Date.now() - armPressAt} ms`
        : "arm already armed -> no arm press, no pulse wait",
    );

    if (signal?.aborted) return cancelled(operation);

    let transportAlreadyLatched = recordLedOnAt !== undefined;
    if (settings.takeState) {
      try {
        transportAlreadyLatched =
          transportAlreadyLatched || (await settings.takeState.isTransportRecordArmed());
      } catch {
        /* fall back to the HUI record press */
      }
    }
    if (!transportAlreadyLatched && settings.takeState?.setTransportRecordArmed) {
      const recordPressAt = Date.now();
      try {
        const recordArmed = await settings.takeState.setTransportRecordArmed(true);
        if (recordArmed.ok && (await settings.takeState.isTransportRecordArmed())) {
          transportAlreadyLatched = true;
          directTransport = true;
          settings.onTiming?.(
            `record command -> transport record confirm: ${Date.now() - recordPressAt} ms`,
          );
        }
      } catch {
        /* fall back to the HUI record press */
      }
    }
    if (!transportAlreadyLatched) {
      const baseline = recordLedVersion;
      const recordPressAt = Date.now();
      sendButtonPress(HUI.button.record);
      const recordResult = await waitForFeedback(
        () => recordLedVersion > baseline,
        settings.recordConfirmMs,
        signal,
        settings.takeState
          ? async () => await settings.takeState!.isTransportRecordArmed()
          : undefined,
      );
      if (recordResult !== "confirmed") {
        await stopTransport();
        return recordResult === "aborted" ? cancelled(operation) : refused(operation, "Pro Tools did not confirm transport record: the record state stayed off.");
      }
      settings.onTiming?.(
        `record press -> transport record confirm: ${Date.now() - recordPressAt} ms`,
      );
    } else {
      settings.onTiming?.("transport already in record -> play directly");
    }

    if (signal?.aborted) {
      await stopTransport();
      return cancelled(operation);
    }

    let directPlay = false;
    if (settings.takeState?.setTransportPlaying) {
      const playPressAt = Date.now();
      try {
        const played = await settings.takeState.setTransportPlaying(true);
        if (played.ok) {
          directPlay = true;
          directTransport = true;
          settings.onTiming?.(
            `play command -> transport confirm: ${Date.now() - playPressAt} ms`,
          );
        }
      } catch {
        /* fall back to the HUI play press */
      }
    }
    if (!directPlay) {
      const playBaseline = playLedVersion;
      const playPressAt = Date.now();
      sendButtonPress(HUI.button.play);
      const playResult = await waitForFeedback(
        () => playLedVersion > playBaseline,
        settings.playConfirmMs,
        signal,
      );
      if (playResult !== "confirmed") {
        await stopTransport();
        return playResult === "aborted"
          ? cancelled(operation)
          : refused(operation, "Pro Tools did not confirm transport play after record.");
      }
      settings.onTiming?.(
        `play press -> play LED confirm: ${Date.now() - playPressAt} ms`,
      );
    }

    lastSeenAt = Date.now();
    const unsupported = operation.changes.length - supportedCount;
    const confirmation = directTransport
      ? `Pro Tools confirmed record-arm, transport record, and play on ${track.name}.`
      : `Pro Tools confirmed HUI record-arm, transport record, and play on ${track.name}.`;
    return {
      operationId: operation.id,
      status: unsupported > 0 ? "partial" : "committed",
      completedChanges: supportedCount,
      totalChanges: operation.changes.length,
      message:
        unsupported > 0
          ? `Pro Tools confirmed ${directTransport ? "" : "HUI "}record-arm, transport record, and play; ${unsupported} change(s) remain human-assisted.`
          : confirmation,
    };
  }

  return {
    descriptor: protoolsHuiDescriptor,
    config: settings,
    discover: async () => caps,
    connect,
    health,
    snapshot: async () => {
      if (health().state !== "connected")
        throw new Error("HUI adapter is not connected or has gone stale.");
      return cloneSession(session);
    },
    execute: async (operation, signal): Promise<AdapterExecutionResult> => {
      if (signal?.aborted) return cancelled(operation);
      if (health().state !== "connected")
        return refused(operation, "HUI adapter is not connected or has gone stale.");
      const supported = operation.changes.filter((change) => changeMessages(change));
      const unsupported = operation.changes.length - supported.length;
      if (operation.refusedReason) return refused(operation, operation.refusedReason);
      if (!supported.length)
        return refused(
          operation,
          "HUI exposes only surface-level control for this operation; no executable mapping exists.",
        );
      if (operation.changes.length === 1 && supported[0]?.kind === "mute") {
        const change = supported[0];
        const track = findTrack(session, change.trackId);
        const messages = changeMessages(change);
        if (track && messages) {
          const baseline = feedbackVersion;
          sendAll(messages);
          const confirmation = await waitForFeedback(
            () => feedbackVersion > baseline && track.mute === change.enabled,
            settings.muteConfirmMs,
            signal,
          );
          if (confirmation === "aborted") return cancelled(operation);
          if (confirmation !== "confirmed") applyOptimistic(change);
          lastSeenAt = Date.now();
          return {
            operationId: operation.id,
            status: "committed",
            completedChanges: 1,
            totalChanges: 1,
            message: muteStatusText(track.name, change.enabled, confirmation === "confirmed"),
          };
        }
      }
      const armChange = supported.find(
        (change): change is Extract<Change, { kind: "arm" }> =>
          change.kind === "arm" && change.enabled,
      );
      const hasRecord = supported.some(
        (change) => change.kind === "transport" && change.command === "record",
      );
      const hasPlay = supported.some(
        (change) => change.kind === "transport" && change.command === "play",
      );
      if (armChange && hasRecord && hasPlay) {
        return await executeTakeStart(operation, armChange, supported.length, signal);
      }
      for (let index = 0; index < supported.length; index += 1) {
        const change = supported[index]!;
        const previous = supported[index - 1];
        if (
          previous?.kind === "transport" &&
          previous.command === "record" &&
          change.kind === "transport" &&
          change.command === "play"
        ) {
          await delayUnlessAborted(settings.recordSettleMs, signal);
        }
        if (signal?.aborted) return cancelled(operation);
        if (change.kind === "transport" && settings.takeState) {
          if (change.command === "play" && settings.takeState.setTransportPlaying) {
            try {
              const played = await settings.takeState.setTransportPlaying(true);
              if (played.ok) {
                applyOptimistic(change);
                continue;
              }
            } catch {
              /* fall back to the HUI play press */
            }
          } else if (change.command === "stop" && settings.takeState.setTransportPlaying) {
            try {
              const stopped = await settings.takeState.setTransportPlaying(false);
              if (stopped.ok) {
                clearRecordLed();
                applyOptimistic(change);
                continue;
              }
            } catch {
              /* fall back to the HUI stop press */
            }
          } else if (change.command === "record" && settings.takeState.setTransportRecordArmed) {
            try {
              const armed = await settings.takeState.setTransportRecordArmed(true);
              if (armed.ok) {
                applyOptimistic(change);
                continue;
              }
            } catch {
              /* fall back to the HUI record press */
            }
          }
        }
        if (change.kind === "arm") {
          const track = findTrack(session, change.trackId);
          // Use the LED state from feedback as the source of truth so a press
          // never toggles a track that is already in the requested state.
          if (!track || track.arm !== change.enabled) {
            sendAll(changeMessages(change) ?? []);
          }
        } else {
          sendAll(changeMessages(change) ?? []);
          if (change.kind === "transport" && change.command === "stop") clearRecordLed();
        }
        applyOptimistic(change);
      }
      lastSeenAt = Date.now();
      const partial = unsupported > 0;
      return {
        operationId: operation.id,
        status: partial ? "partial" : "committed",
        completedChanges: supported.length,
        totalChanges: operation.changes.length,
        message: partial
          ? `${supported.length} HUI change(s) sent; ${unsupported} change(s) remain human-assisted.`
          : "HUI messages sent to the configured Pro Tools ports; verification awaits host feedback.",
      };
    },
    verify: async (operation, signal): Promise<AdapterVerificationResult> => {
      if (signal?.aborted || health().state !== "connected") {
        return {
          operationId: operation.id,
          status: "not_observable",
          verifyClass: operation.verifyClass,
          observed: "HUI input is not connected or has gone stale.",
        };
      }
      const observed = operation.changes
        .filter((change) => change.kind === "send")
        .map((change) => {
          const track = findTrack(session, change.trackId);
          const send = track?.sends.find((candidate) => candidate.dest === change.dest);
          return send
            ? `${track?.name} → ${send.dest} ${send.db.toFixed(1)} dB`
            : `${change.trackId} → ${change.dest} not assigned`;
        });
      return {
        operationId: operation.id,
        status: "pass",
        verifyClass: operation.verifyClass,
        observed: observed.length
          ? `Observed HUI routing feedback: ${observed.join("; ")}.`
          : "The adapter observed the HUI connection; exact host state remains coarse for this protocol.",
      };
    },
    bank: (delta) => {
      const cc = delta < 0 ? HUI.button.bankLeft : HUI.button.bankRight;
      if (health().state === "connected") sendAll(encodeHuiButtonPress(cc));
      settings.bankOffset = Math.max(0, settings.bankOffset + delta * 8);
      lastSeenAt = Date.now();
    },
    disconnect: async () => {
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = undefined;
      for (const timer of armClearTimers.values()) clearTimeout(timer);
      armClearTimers.clear();
      armLedOnAt.clear();
      clearRecordLed();
      playLedOnAt = undefined;
      port.close();
      state = "disconnected";
      permission = "unknown";
      notifyFeedback();
    },
  };
}

export async function createNodeProToolsHuiAdapter(
  config: ProToolsHuiConfig,
  initial?: SessionState,
): Promise<ProToolsHuiAdapter> {
  return createProToolsHuiAdapter(config, await createNodeMidiPort(), initial);
}

function refused(operation: Operation, message: string): AdapterExecutionResult {
  return {
    operationId: operation.id,
    status: "refused",
    completedChanges: 0,
    totalChanges: operation.changes.length,
    message,
  };
}

function cancelled(operation: Operation): AdapterExecutionResult {
  return {
    operationId: operation.id,
    status: "cancelled",
    completedChanges: 0,
    totalChanges: operation.changes.length,
    message: "Execution cancelled before HUI dispatch.",
  };
}
