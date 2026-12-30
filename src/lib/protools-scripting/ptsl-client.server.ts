import http2 from "node:http2";
import type {
  VoiceTakeClip,
  VoiceTakeMoveRequest,
  VoiceTakeMoveResult,
  VoiceTakeMover,
  VoiceTakeTimeline,
  VoiceTakeTimelineResult,
} from "../helix/voice-take-controller.ts";

export const PTSL_DEFAULT_URL = "http://127.0.0.1:31416";

export const PTSL_COMMANDS = {
  GetTrackList: 3,
  GetTransportArmed: 58,
  SelectAllClipsOnTrack: 4,
  SaveSession: 18,
  Cut: 20,
  Copy: 21,
  Paste: 22,
  Clear: 23,
  SetRecordMode: 33,
  GetSessionName: 42,
  GetPTSLVersion: 55,
  GetRecordMode: 57,
  GetTransportState: 59,
  TogglePlayState: 64,
  ToggleRecordEnable: 65,
  RenameSelectedClip: 62,
  RenameTargetClip: 63,
  RegisterConnection: 70,
  CreateNewTracks: 72,
  SelectTracksByName: 73,
  SetTimelineSelection: 81,
  GetTimelineSelection: 82,
  SetTrackRecordEnableState: 88,
  GetClipList: 125,
  GetEditSelection: 131,
  DeleteTracks: 157,
} as const;

export type PtslCommand = (typeof PTSL_COMMANDS)[keyof typeof PTSL_COMMANDS];

export interface PtslResponse {
  httpStatus: number;
  status: number;
  body: Record<string, unknown> | null;
  error: unknown;
  bodyJson: string;
  errorJson: string;
}

export interface PtslTransport {
  connect(): Promise<void>;
  call(command: number, body?: Record<string, unknown>): Promise<PtslResponse>;
  close(): void;
}

function varint(value: number): Buffer {
  const out: number[] = [];
  let v = BigInt(value);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function fieldVarint(no: number, value: number): Buffer {
  return Buffer.concat([varint(no * 8), varint(value)]);
}

function fieldBytes(no: number, bytes: Buffer): Buffer {
  return Buffer.concat([varint(no * 8 + 2), varint(bytes.length), bytes]);
}

function fieldString(no: number, value: string): Buffer {
  return fieldBytes(no, Buffer.from(value, "utf8"));
}

function readVarint(buf: Buffer, start: number): [number, number] {
  let shift = 0n;
  let value = 0n;
  let pos = start;
  while (pos < buf.length) {
    const byte = buf[pos++]!;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
  }
  return [Number(value), pos];
}

interface ProtoField {
  no: number;
  wt: number;
  v?: number;
  buf?: Buffer;
}

function decodeFields(buf: Buffer): ProtoField[] {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let key: number;
    [key, pos] = readVarint(buf, pos);
    const no = key >> 3;
    const wt = key & 7;
    if (wt === 0) {
      let value: number;
      [value, pos] = readVarint(buf, pos);
      fields.push({ no, wt, v: value });
    } else if (wt === 2) {
      let len: number;
      [len, pos] = readVarint(buf, pos);
      fields.push({ no, wt, buf: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wt === 5) {
      fields.push({ no, wt, buf: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else if (wt === 1) {
      fields.push({ no, wt, buf: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wt}.`);
    }
  }
  return fields;
}

function decodeResponse(buf: Buffer): Omit<PtslResponse, "httpStatus" | "body" | "error"> {
  const header: Record<number, string | number> = {};
  let bodyJson = "";
  let errorJson = "";
  for (const field of decodeFields(buf)) {
    if (field.no === 1 && field.buf) {
      for (const h of decodeFields(field.buf)) {
        if (h.wt === 0 && h.v !== undefined) header[h.no] = h.v;
        else if (h.wt === 2 && h.buf && h.no === 1) header[h.no] = h.buf.toString("utf8");
      }
    } else if (field.no === 2 && field.buf) {
      bodyJson = field.buf.toString("utf8");
    } else if (field.no === 3 && field.buf) {
      errorJson = field.buf.toString("utf8");
    }
  }
  return {
    status: typeof header[3] === "number" ? header[3] : 0,
    bodyJson,
    errorJson,
  };
}

function parseJson(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type Http2Module = typeof http2;

/**
 * Minimal Pro Tools Scripting SDK (PTSL) gRPC client over Node's HTTP/2
 * module. Pro Tools 26.4.1 exposes the PTSL service on 127.0.0.1:31416.
 */
export class PtslClient implements PtslTransport {
  readonly url: string;
  readonly timeoutMs: number;
  private sessionId = "";
  private client: http2.ClientHttp2Session | undefined;
  private readonly http2Module: Http2Module;

  constructor(options: { url?: string; timeoutMs?: number; http2Module?: Http2Module } = {}) {
    this.url = options.url ?? PTSL_DEFAULT_URL;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.http2Module = options.http2Module ?? http2;
  }

  async connect(): Promise<void> {
    this.close();
    const session = this.http2Module.connect(this.url);
    this.client = session;
    session.on("error", () => {
      /* surfaced through the pending request */
    });
    const registration = await this.call(PTSL_COMMANDS.RegisterConnection, {
      company_name: "Nuera",
      application_name: "Helix",
    });
    if (registration.status !== 3) {
      const detail = responseError(registration);
      this.close();
      throw new Error(`Could not register with the Pro Tools Scripting server: ${detail}`);
    }
    const sessionId = registration.body?.session_id;
    if (typeof sessionId !== "string" || !sessionId) {
      this.close();
      throw new Error("Pro Tools did not return a scripting session id.");
    }
    this.sessionId = sessionId;
  }

  async call(command: number, body: Record<string, unknown> = {}): Promise<PtslResponse> {
    const client = this.client;
    if (!client) throw new Error("PTSL client is not connected.");
    const bodyJson = JSON.stringify(body);
    const headerParts = [
      fieldString(1, ""),
      fieldVarint(2, command),
      fieldVarint(3, 5),
    ];
    if (this.sessionId) headerParts.push(fieldString(4, this.sessionId));
    const request = Buffer.concat([
      fieldBytes(1, Buffer.concat(headerParts)),
      fieldString(2, bodyJson),
    ]);
    const frame = Buffer.alloc(5 + request.length);
    frame.writeUInt8(0, 0);
    frame.writeUInt32BE(request.length, 1);
    request.copy(frame, 5);

    return await new Promise<PtslResponse>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      const req = client.request({
        ":method": "POST",
        ":path": "/ptsl.PTSL/SendGrpcRequest",
        "content-type": "application/grpc",
        te: "trailers",
      });
      const chunks: Buffer[] = [];
      let httpStatus = 0;
      let grpcStatus = "";
      let grpcMessage = "";
      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new Error(
              `Pro Tools Scripting request timed out after ${this.timeoutMs} ms. Check Pro Tools for a one-time scripting allow dialog, then retry.`,
            ),
          ),
        );
        req.close();
      }, this.timeoutMs);
      timer.unref?.();
      req.on("response", (headers) => {
        httpStatus = Number(headers[":status"] ?? 0);
      });
      req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      req.on("trailers", (trailers) => {
        grpcStatus = String(trailers["grpc-status"] ?? "");
        grpcMessage = String(trailers["grpc-message"] ?? "");
      });
      req.on("end", () => {
        clearTimeout(timer);
        if (grpcStatus && grpcStatus !== "0") {
          finish(() =>
            reject(
              new Error(
                `Pro Tools Scripting gRPC error ${grpcStatus}: ${decodeURIComponent(grpcMessage || "unknown error")}`,
              ),
            ),
          );
          return;
        }
        const raw = Buffer.concat(chunks);
        if (raw.length < 5) {
          finish(() =>
            resolve({
              httpStatus,
              status: 0,
              body: null,
              error: null,
              bodyJson: "",
              errorJson: "",
            }),
          );
          return;
        }
        const length = raw.readUInt32BE(1);
        let decoded: ReturnType<typeof decodeResponse>;
        try {
          decoded = decodeResponse(raw.subarray(5, 5 + length));
        } catch (error) {
          finish(() => reject(error));
          return;
        }
        finish(() =>
          resolve({
            httpStatus,
            ...decoded,
            body: parseJson(decoded.bodyJson) as Record<string, unknown> | null,
            error: parseJson(decoded.errorJson),
          }),
        );
      });
      req.on("error", (error) => {
        clearTimeout(timer);
        finish(() =>
          reject(
            new Error(
              `Could not reach the Pro Tools Scripting server at ${this.url}: ${error.message}. Check that Pro Tools is open with scripting enabled.`,
            ),
          ),
        );
      });
      req.end(frame);
    });
  }

  close(): void {
    const client = this.client;
    this.client = undefined;
    this.sessionId = "";
    try {
      client?.close();
    } catch {
      /* already closed */
    }
  }
}

function responseError(response: PtslResponse): string {
  const error = response.error as
    | { errors?: Array<{ command_error_message?: string; command_error_type?: string }> }
    | null;
  if (error?.errors?.length) {
    return error.errors
      .map((entry) => entry.command_error_message ?? entry.command_error_type ?? "unknown error")
      .join("; ");
  }
  if (response.error) return JSON.stringify(response.error);
  if (response.errorJson) return response.errorJson;
  return `PTSL command failed with status ${response.status}.`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ensureCompleted(response: PtslResponse, label: string): void {
  if (response.status !== 3) {
    throw new Error(`${label} failed: ${responseError(response)}`);
  }
}

interface TrackInfo {
  name?: string;
  index?: number;
  track_attributes?: { contains_clips?: boolean; is_record_enabled?: boolean };
}

function findTrack(body: Record<string, unknown> | null, name: string): TrackInfo | undefined {
  const list = body?.track_list;
  if (!Array.isArray(list)) return undefined;
  return (list as TrackInfo[]).find((track) => track?.name === name);
}

function readTime(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return Number.NaN;
}

/**
 * Moves the whole clip selection on one track to another track by composing
 * real PTSL edit commands: select clips on the source track, read the timeline
 * selection, cut, select the destination track, set the same timeline
 * selection, and paste. PTSL 26.4.1 has no single MoveClip command.
 */
export async function moveClipWithTransport(
  transport: PtslTransport,
  request: VoiceTakeMoveRequest,
): Promise<VoiceTakeMoveResult> {
  const { fromTrack, toTrack } = request;
  const fail = (message: string, error?: string): VoiceTakeMoveResult => ({
    ok: false,
    fromTrack,
    toTrack,
    message,
    error: error ?? message,
  });
  if (!fromTrack || !toTrack) return fail("Source and destination tracks are required.");
  if (fromTrack === toTrack) return fail("Source and destination tracks are the same.");

  const pagination = { pagination_request: { limit: 100, offset: 0 } };
  try {
    await transport.connect();
    const before = await transport.call(PTSL_COMMANDS.GetTrackList, pagination);
    ensureCompleted(before, "GetTrackList");
    const sourceBefore = findTrack(before.body, fromTrack);
    if (!sourceBefore) return fail(`Track ${fromTrack} was not found in Pro Tools.`);
    if (!findTrack(before.body, toTrack)) return fail(`Track ${toTrack} was not found in Pro Tools.`);
    if (!sourceBefore.track_attributes?.contains_clips) {
      return fail(`No clip was found on ${fromTrack} to move.`);
    }

    const range =
      request.range &&
      Number.isFinite(request.range.start) &&
      Number.isFinite(request.range.end) &&
      request.range.end > request.range.start
        ? request.range
        : undefined;
    let inTimeText: string;
    let outTimeText: string;
    if (range) {
      // Range move: cut only the selected take range so older takes left on
      // Input are not moved with the kept take.
      inTimeText = String(range.start);
      outTimeText = String(range.end);
      const selectSource = await transport.call(PTSL_COMMANDS.SelectTracksByName, {
        track_names: [fromTrack],
        selection_mode: "SM_Replace",
        ...pagination,
      });
      ensureCompleted(selectSource, `SelectTracksByName(${fromTrack})`);
      const setSourceRange = await transport.call(PTSL_COMMANDS.SetTimelineSelection, {
        in_time: inTimeText,
        out_time: outTimeText,
        location_type: "TLType_Samples",
      });
      ensureCompleted(setSourceRange, "SetTimelineSelection");
      const cut = await transport.call(PTSL_COMMANDS.Cut, {});
      ensureCompleted(cut, "Cut");
    } else {
      const select = await transport.call(PTSL_COMMANDS.SelectAllClipsOnTrack, {
        track_name: fromTrack,
      });
      ensureCompleted(select, `SelectAllClipsOnTrack(${fromTrack})`);
      const timeline = await transport.call(PTSL_COMMANDS.GetTimelineSelection, {
        time_scale: "TOO_Samples",
        location_type: "TLType_Samples",
      });
      ensureCompleted(timeline, "GetTimelineSelection");
      const inTime = readTime(timeline.body?.in_time);
      const outTime = readTime(timeline.body?.out_time);
      if (!Number.isFinite(inTime) || !Number.isFinite(outTime) || outTime <= inTime) {
        return fail(`Could not read the take time range on ${fromTrack}.`);
      }
      inTimeText = String(inTime);
      outTimeText = String(outTime);

      const cut = await transport.call(PTSL_COMMANDS.Cut, {});
      ensureCompleted(cut, "Cut");
      const afterCut = await transport.call(PTSL_COMMANDS.GetTrackList, pagination);
      ensureCompleted(afterCut, "GetTrackList after Cut");
      if (findTrack(afterCut.body, fromTrack)?.track_attributes?.contains_clips) {
        return fail(`Pro Tools did not clear the clip from ${fromTrack} after Cut.`);
      }
    }

    try {
      const selectDestination = await transport.call(PTSL_COMMANDS.SelectTracksByName, {
        track_names: [toTrack],
        selection_mode: "SM_Replace",
        ...pagination,
      });
      ensureCompleted(selectDestination, `SelectTracksByName(${toTrack})`);
      const setSelection = await transport.call(PTSL_COMMANDS.SetTimelineSelection, {
        in_time: inTimeText,
        out_time: outTimeText,
        location_type: "TLType_Samples",
      });
      ensureCompleted(setSelection, "SetTimelineSelection");
      const paste = await transport.call(PTSL_COMMANDS.Paste, {});
      ensureCompleted(paste, "Paste");
      const afterPaste = await transport.call(PTSL_COMMANDS.GetTrackList, pagination);
      ensureCompleted(afterPaste, "GetTrackList after Paste");
      if (!findTrack(afterPaste.body, toTrack)?.track_attributes?.contains_clips) {
        throw new Error(`Paste did not place the clip on ${toTrack}.`);
      }
      return {
        ok: true,
        fromTrack,
        toTrack,
        message: `Clip moved from ${fromTrack} to ${toTrack}.`,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let recovery = " The clip is on the Pro Tools clipboard; restore it manually if needed.";
      try {
        const selectSource = await transport.call(PTSL_COMMANDS.SelectTracksByName, {
          track_names: [fromTrack],
          selection_mode: "SM_Replace",
          ...pagination,
        });
        const setSelection = await transport.call(PTSL_COMMANDS.SetTimelineSelection, {
          in_time: inTimeText,
          out_time: outTimeText,
          location_type: "TLType_Samples",
        });
        if (selectSource.status === 3 && setSelection.status === 3) {
          const restore = await transport.call(PTSL_COMMANDS.Paste, {});
          recovery =
            restore.status === 3
              ? ` Clip restored to ${fromTrack}.`
              : ` Could not confirm restore to ${fromTrack}; check Pro Tools.`;
        } else {
          recovery = ` Could not confirm restore to ${fromTrack}; check Pro Tools.`;
        }
      } catch {
        recovery = ` Could not confirm restore to ${fromTrack}; check Pro Tools.`;
      }
      return fail(`Move failed: ${message}${recovery}`, message);
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  } finally {
    transport.close();
  }
}

export interface ProToolsTakeStateControlResult {
  ok: boolean;
  message: string;
}

export interface ProToolsTakeState {
  isTrackRecordEnabled(trackName: string): Promise<boolean>;
  isTransportRecordArmed(): Promise<boolean>;
  /** Direct PTSL arm/transport control with state confirmation. */
  setTrackRecordEnabled?(trackName: string, enabled: boolean): Promise<ProToolsTakeStateControlResult>;
  setTransportRecordArmed?(armed: boolean): Promise<ProToolsTakeStateControlResult>;
  setTransportPlaying?(playing: boolean): Promise<ProToolsTakeStateControlResult>;
}

/**
 * Fast read-back of Pro Tools take state through PTSL. HUI LED feedback arrives
 * only on Pro Tools' blink cycle (about every 780 ms); these calls report the
 * changed state at once. Any failure returns false so the HUI LED gate remains
 * the fallback confirmation.
 */
export function createPtslTakeState(
  options: {
    url?: string;
    timeoutMs?: number;
    createTransport?: () => PtslTransport;
  } = {},
): ProToolsTakeState {
  const createTransport =
    options.createTransport ??
    (() => new PtslClient({ url: options.url, timeoutMs: options.timeoutMs ?? 800 }));
  let transport: PtslTransport | undefined;
  let retryAfter = 0;

  async function call(command: number, body: Record<string, unknown>): Promise<PtslResponse> {
    if (Date.now() < retryAfter) throw new Error("Pro Tools scripting server is unavailable.");
    if (!transport) {
      const next = createTransport();
      await next.connect();
      transport = next;
      retryAfter = 0;
    }
    try {
      return await transport.call(command, body);
    } catch (error) {
      try {
        transport.close();
      } catch {
        /* already closed */
      }
      transport = undefined;
      retryAfter = Date.now() + 1000;
      throw error;
    }
  }

  return {
    async isTrackRecordEnabled(trackName: string): Promise<boolean> {
      try {
        const response = await call(PTSL_COMMANDS.GetTrackList, {
          pagination_request: { limit: 100, offset: 0 },
        });
        if (response.status !== 3) return false;
        const list = response.body?.track_list;
        if (!Array.isArray(list)) return false;
        const track = (list as TrackInfo[]).find((candidate) => candidate?.name === trackName);
        return track?.track_attributes?.is_record_enabled === true;
      } catch {
        return false;
      }
    },
    async isTransportRecordArmed(): Promise<boolean> {
      try {
        const response = await call(PTSL_COMMANDS.GetTransportArmed, {});
        return response.status === 3 && response.body?.is_transport_armed === true;
      } catch {
        return false;
      }
    },
    async setTrackRecordEnabled(trackName: string, enabled: boolean) {
      const label = `SetTrackRecordEnableState(${trackName}, ${enabled})`;
      try {
        if ((await this.isTrackRecordEnabled(trackName)) === enabled) {
          return { ok: true, message: `${trackName} record-enable is already ${enabled}.` };
        }
        const response = await call(PTSL_COMMANDS.SetTrackRecordEnableState, {
          track_names: [trackName],
          enabled,
        });
        if (response.status !== 3) {
          return { ok: false, message: `${label} failed: ${responseError(response)}` };
        }
        const deadline = Date.now() + 800;
        while (Date.now() < deadline) {
          if ((await this.isTrackRecordEnabled(trackName)) === enabled) {
            return { ok: true, message: `${trackName} record-enable confirmed ${enabled}.` };
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 40));
        }
        return { ok: false, message: `${label} did not confirm in Pro Tools.` };
      } catch (error) {
        return { ok: false, message: `${label} failed: ${errorMessage(error)}` };
      }
    },
    async setTransportRecordArmed(armed: boolean) {
      const label = `ToggleRecordEnable(${armed})`;
      try {
        if ((await this.isTransportRecordArmed()) === armed) {
          return { ok: true, message: `Transport record arm is already ${armed}.` };
        }
        const response = await call(PTSL_COMMANDS.ToggleRecordEnable, {});
        if (response.status !== 3) {
          return { ok: false, message: `${label} failed: ${responseError(response)}` };
        }
        const deadline = Date.now() + 800;
        while (Date.now() < deadline) {
          if ((await this.isTransportRecordArmed()) === armed) {
            return { ok: true, message: `Transport record arm confirmed ${armed}.` };
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 40));
        }
        return { ok: false, message: `${label} did not confirm in Pro Tools.` };
      } catch (error) {
        return { ok: false, message: `${label} failed: ${errorMessage(error)}` };
      }
    },
    async setTransportPlaying(playing: boolean) {
      const label = `TogglePlayState(${playing ? "play" : "stop"})`;
      try {
        const current = await readTransportState();
        const playingNow =
          current === "TState_TransportPlaying" || current === "TState_TransportRecording";
        if (playingNow === playing) {
          return { ok: true, message: `Transport is already ${playing ? "playing" : "stopped"}.` };
        }
        const response = await call(PTSL_COMMANDS.TogglePlayState, {});
        if (response.status !== 3) {
          return { ok: false, message: `${label} failed: ${responseError(response)}` };
        }
        const deadline = Date.now() + 1_200;
        while (Date.now() < deadline) {
          const state = await readTransportState();
          const nowPlaying =
            state === "TState_TransportPlaying" || state === "TState_TransportRecording";
          if (playing ? nowPlaying : state === "TState_TransportStopped") {
            return {
              ok: true,
              message: `Transport confirmed ${playing ? state : "stopped"}.`,
            };
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 40));
        }
        return { ok: false, message: `${label} did not confirm in Pro Tools.` };
      } catch (error) {
        return { ok: false, message: `${label} failed: ${errorMessage(error)}` };
      }
    },
  };

  async function readTransportState(): Promise<string | undefined> {
    try {
      const response = await call(PTSL_COMMANDS.GetTransportState, {});
      if (response.status !== 3) return undefined;
      return typeof response.body?.current_setting === "string"
        ? response.body.current_setting
        : undefined;
    } catch {
      return undefined;
    }
  }
}

export interface ProToolsTimelineOptions {
  url?: string;
  timeoutMs?: number;
  createTransport?: () => PtslTransport;
}

/**
 * Pro Tools timeline, clip-list, transport-state, and record-mode actions for
 * punch and playback. Uses one persistent PTSL connection, reconnecting after
 * an error, with a short retry backoff like the take-state reader.
 */
export function createPtslTakeTimeline(
  options: ProToolsTimelineOptions = {},
): VoiceTakeTimeline {
  const createTransport =
    options.createTransport ??
    (() => new PtslClient({ url: options.url, timeoutMs: options.timeoutMs ?? 800 }));
  let transport: PtslTransport | undefined;
  let retryAfter = 0;

  async function call(command: number, body: Record<string, unknown>): Promise<PtslResponse> {
    if (Date.now() < retryAfter) throw new Error("Pro Tools scripting server is unavailable.");
    if (!transport) {
      const next = createTransport();
      await next.connect();
      transport = next;
      retryAfter = 0;
    }
    try {
      return await transport.call(command, body);
    } catch (error) {
      try {
        transport.close();
      } catch {
        /* already closed */
      }
      transport = undefined;
      retryAfter = Date.now() + 1000;
      throw error;
    }
  }

  const fail = <T>(message: string, error?: string): VoiceTakeTimelineResult<T> => ({
    ok: false,
    message,
    error: error ?? message,
  });
  const ok = <T>(value: T, message: string): VoiceTakeTimelineResult<T> => ({
    ok: true,
    value,
    message,
  });

  return {
    async readPosition(): Promise<VoiceTakeTimelineResult<number>> {
      try {
        const response = await call(PTSL_COMMANDS.GetEditSelection, {
          location_type: "TLType_Samples",
        });
        if (response.status !== 3) return fail(`GetEditSelection failed: ${responseError(response)}`);
        const position = readTime(response.body?.in_time);
        if (!Number.isFinite(position)) return fail("Pro Tools returned no edit position.");
        return ok(position, `Pro Tools edit position is sample ${position}.`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
    async setPosition(position: number): Promise<VoiceTakeTimelineResult<number>> {
      if (!Number.isFinite(position) || position < 0) {
        return fail("Timeline position must be a non-negative sample value.");
      }
      try {
        const response = await call(PTSL_COMMANDS.SetTimelineSelection, {
          in_time: String(Math.round(position)),
          out_time: String(Math.round(position)),
          location_type: "TLType_Samples",
        });
        if (response.status !== 3) return fail(`SetTimelineSelection failed: ${responseError(response)}`);
        return ok(Math.round(position), `Pro Tools timeline set to sample ${Math.round(position)}.`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
    async listClips(): Promise<VoiceTakeTimelineResult<VoiceTakeClip[]>> {
      try {
        const response = await call(PTSL_COMMANDS.GetClipList, {
          pagination_request: { limit: 1000, offset: 0 },
        });
        if (response.status !== 3) return fail(`GetClipList failed: ${responseError(response)}`);
        const raw = response.body?.clip_list;
        if (!Array.isArray(raw)) return ok([], "Pro Tools returned no clips.");
        const clips: VoiceTakeClip[] = [];
        for (const item of raw as Array<Record<string, unknown>>) {
          const startPoint = item.start_point as { position?: unknown } | undefined;
          const endPoint = item.end_point as { position?: unknown } | undefined;
          const start = readTime(startPoint?.position);
          const end = readTime(endPoint?.position);
          const name = String(item.clip_full_name ?? item.clip_root_name ?? "");
          if (!name || !Number.isFinite(start) || !Number.isFinite(end)) continue;
          clips.push({ id: String(item.clip_id ?? ""), name, start, end });
        }
        return ok(clips, `Pro Tools returned ${clips.length} clip(s).`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
    async getRecordMode(): Promise<VoiceTakeTimelineResult<string>> {
      try {
        const response = await call(PTSL_COMMANDS.GetRecordMode, {});
        if (response.status !== 3) return fail(`GetRecordMode failed: ${responseError(response)}`);
        const mode = response.body?.current_setting;
        if (typeof mode !== "string" || !mode) return fail("Pro Tools returned no record mode.");
        return ok(mode, `Pro Tools record mode is ${mode}.`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
    async setRecordMode(mode: string): Promise<VoiceTakeTimelineResult<string>> {
      if (!mode) return fail("A Pro Tools record mode is required.");
      try {
        const response = await call(PTSL_COMMANDS.SetRecordMode, { record_mode: mode });
        if (response.status !== 3) return fail(`SetRecordMode failed: ${responseError(response)}`);
        // Read back the mode: the Set response body is empty in PTSL 26.4.1.
        // Requesting RM_Destructive reads back as RMode_Loop on this build and
        // does not replace over existing audio, so treat that as not set.
        const readBack = await call(PTSL_COMMANDS.GetRecordMode, {});
        const current =
          readBack.status === 3 ? readBack.body?.current_setting : undefined;
        if (typeof current === "string" && current) {
          const expected =
            mode === "RM_Destructive"
              ? ["RMode_Destructive", "RM_Destructive"]
              : mode === "RMode_Normal"
                ? ["RMode_Normal", "RM_Normal"]
                : [mode];
          if (!expected.includes(current)) {
            const message = `Pro Tools stayed in record mode ${current} after requesting ${mode}.`;
            return fail(message);
          }
          return ok(current, `Pro Tools record mode set to ${current}.`);
        }
        return ok(mode, `Pro Tools record mode set to ${mode}.`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
    async getTransportState(): Promise<VoiceTakeTimelineResult<string>> {
      try {
        const response = await call(PTSL_COMMANDS.GetTransportState, {});
        if (response.status !== 3) {
          return fail(`GetTransportState failed: ${responseError(response)}`);
        }
        const state = response.body?.current_setting;
        if (typeof state !== "string" || !state) return fail("Pro Tools returned no transport state.");
        return ok(state, `Pro Tools transport is ${state}.`);
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export interface ProToolsTrackListEntry {
  name: string;
  format?: string;
  index?: number;
  type?: string;
}

export interface ProToolsTrackListResult {
  ok: boolean;
  tracks: ProToolsTrackListEntry[];
  message: string;
}

export interface ProToolsTrackListReader {
  readTrackList(): Promise<ProToolsTrackListResult>;
}

/**
 * Reads the real Pro Tools track list through PTSL GetTrackList. Uses one
 * persistent PTSL connection, reconnecting after an error with a short retry
 * backoff so the host track-list watcher can poll it.
 */
export function createPtslTrackListReader(
  options: ProToolsTimelineOptions = {},
): ProToolsTrackListReader {
  const createTransport =
    options.createTransport ??
    (() => new PtslClient({ url: options.url, timeoutMs: options.timeoutMs ?? 800 }));
  let transport: PtslTransport | undefined;
  let retryAfter = 0;

  async function call(command: number, body: Record<string, unknown>): Promise<PtslResponse> {
    if (Date.now() < retryAfter) throw new Error("Pro Tools scripting server is unavailable.");
    if (!transport) {
      const next = createTransport();
      await next.connect();
      transport = next;
      retryAfter = 0;
    }
    try {
      return await transport.call(command, body);
    } catch (error) {
      try {
        transport.close();
      } catch {
        /* already closed */
      }
      transport = undefined;
      retryAfter = Date.now() + 1000;
      throw error;
    }
  }

  return {
    async readTrackList(): Promise<ProToolsTrackListResult> {
      try {
        const response = await call(PTSL_COMMANDS.GetTrackList, {
          pagination_request: { limit: 100, offset: 0 },
        });
        if (response.status !== 3) {
          return { ok: false, tracks: [], message: `GetTrackList failed: ${responseError(response)}` };
        }
        const list = response.body?.track_list;
        if (!Array.isArray(list)) {
          return { ok: false, tracks: [], message: "GetTrackList returned no track list." };
        }
        const tracks = (list as Array<Record<string, unknown>>)
          .map((track): ProToolsTrackListEntry => ({
            name: typeof track.name === "string" ? track.name : "",
            format: typeof track.format === "string" ? track.format : undefined,
            index: typeof track.index === "number" ? track.index : undefined,
            type: typeof track.type === "string" ? track.type : undefined,
          }))
          .filter((track) => track.name.length > 0);
        return { ok: true, tracks, message: `Pro Tools has ${tracks.length} tracks.` };
      } catch (error) {
        return { ok: false, tracks: [], message: errorMessage(error) };
      }
    },
  };
}

export function createPtslTakeMover(options: { url?: string; timeoutMs?: number } = {}): VoiceTakeMover {
  return {
    async moveTakeClip(request: VoiceTakeMoveRequest): Promise<VoiceTakeMoveResult> {
      const transport = new PtslClient({ url: options.url, timeoutMs: options.timeoutMs });
      return await moveClipWithTransport(transport, request);
    },
  };
}
