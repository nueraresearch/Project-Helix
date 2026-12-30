import { timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type { CapabilityGraph, Operation, SessionState } from "../helix/types.ts";
import { hostById } from "../helix/hosts.ts";
import { cloneSession, createDemoSession } from "../helix/session.ts";
import {
  createEnergyVad,
  createNativeVoiceProvider,
  createProcessAudioCapture,
} from "../helix/native-voice-provider.server.ts";
import { createLocalCommandTranscriber } from "../helix/local-voice-transcriber.server.ts";
import type {
  NativeAudioCapture,
  LocalVoiceTranscriber,
  VoiceInputProvider,
} from "../helix/voice.ts";
import { VOICE_WAKE_PREFIX } from "../helix/voice-commands.ts";
import { compareTrackModels, type TrackMismatch } from "../helix/track-model-sync.ts";
import {
  createVoiceTakeController,
  type VoiceTakeMover,
  type VoiceTakeResult,
  type VoiceTakeTimeline,
} from "../helix/voice-take-controller.ts";
import {
  createPtslTakeMover,
  createPtslTakeState,
  createPtslTakeTimeline,
  createPtslTrackListReader,
  type ProToolsTrackListReader,
} from "../protools-scripting/ptsl-client.server.ts";
import type {
  AdapterDescriptor,
  AdapterExecutionResult,
  AdapterHealth,
  AdapterVerificationResult,
} from "./adapter.ts";
import {
  createProToolsHuiAdapter,
  protoolsHuiDescriptor,
  type HuiMidiPort,
  type HuiTakeStateVerifier,
  type ProToolsHuiAdapter,
} from "./hui-midi-adapter.server.ts";
import {
  HELIX_HOST_SERVICE,
  HELIX_HOST_TOKEN_HEADER,
  HELIX_HOST_VERSION,
  type HelixHostConnectRequest,
  type HelixHostEvent,
  type HelixHostExecuteResponse,
  type HelixHostStatus,
  type HelixHostVerifyResponse,
  type HelixHostVoiceStatus,
  type HelixHostVoiceTranscript,
} from "./local-host-protocol.ts";

export interface LocalHostUiTarget {
  host: string;
  port: number;
}

export interface LocalHostVoiceOptions {
  provider?: VoiceInputProvider;
  capture?: NativeAudioCapture;
  transcriber?: LocalVoiceTranscriber;
  deviceId?: string;
  vadThreshold?: number;
}

export interface LocalHostOptions {
  port: HuiMidiPort;
  token: string;
  inputPort?: string;
  outputPort?: string;
  initialSession?: SessionState;
  pingIntervalMs?: number;
  staleAfterMs?: number;
  simulatedDevice?: boolean;
  uiTarget?: LocalHostUiTarget;
  fallbackHtml?: string;
  voice?: LocalHostVoiceOptions;
  takeMover?: VoiceTakeMover;
  takeState?: HuiTakeStateVerifier;
  takeTimeline?: VoiceTakeTimeline;
  trackListReader?: ProToolsTrackListReader;
  trackSyncIntervalMs?: number;
  trackSync?: boolean;
}

export interface LocalHostAddress {
  host: string;
  port: number;
  url: string;
}

export interface LocalHostServer {
  readonly token: string;
  listen(port?: number, host?: string): Promise<LocalHostAddress>;
  close(): Promise<void>;
  status(): HelixHostStatus;
  connect(options?: HelixHostConnectRequest): Promise<HelixHostStatus>;
  disconnect(): Promise<HelixHostStatus>;
  execute(operation: Operation, signal?: AbortSignal): Promise<HelixHostExecuteResponse>;
  verify(operation: Operation): Promise<HelixHostVerifyResponse>;
  bank(delta: -1 | 1): Promise<HelixHostStatus>;
  voiceCommand(text: string): Promise<VoiceTakeResult>;
}

class HostHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

interface SseClient {
  res: ServerResponse;
  timer: ReturnType<typeof setInterval>;
}

const DEFAULT_FALLBACK_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Helix local host</title>
<style>body{font-family:system-ui,sans-serif;background:#0c0c0e;color:#eee;margin:2rem;line-height:1.5}code{background:#222;padding:.1rem .3rem;border-radius:4px}</style>
</head><body>
<h1>Helix local host is running</h1>
<p>The Agent web app is not built for local serving yet. Run <code>npm run build:local</code> from the repository root, then restart the host.</p>
<p>The native HUI API is available under <code>/api/host/*</code> with the local access token.</p>
</body></html>`;

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

function hostHeaderName(raw: string | undefined): string {
  if (!raw) return "";
  if (raw.startsWith("[")) return raw.slice(1, raw.indexOf("]"));
  return raw.split(":", 1)[0] ?? "";
}

function safeEqualToken(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function tokenFromRequest(req: IncomingMessage, url: URL): string | null {
  const header = req.headers[HELIX_HOST_TOKEN_HEADER];
  if (typeof header === "string" && header.length) return header;
  const authorization = req.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length);
  }
  if (url.pathname === "/api/host/events") {
    const queryToken = url.searchParams.get("token");
    if (queryToken) return queryToken;
  }
  return null;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.byteLength;
    if (size > 2_000_000) throw new HostHttpError(413, "Request body is too large.");
    chunks.push(buffer);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HostHttpError(400, "Request body must be valid JSON.");
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("content-length", String(Buffer.byteLength(payload)));
  res.end(payload);
}

function isOperation(value: unknown): value is Operation {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<Operation>;
  return (
    typeof candidate.id === "string" &&
    Array.isArray(candidate.changes) &&
    typeof candidate.summary === "string" &&
    typeof candidate.precision === "string" &&
    typeof candidate.verifyClass === "string"
  );
}

function refusedOperation(operation: Operation, message: string): AdapterExecutionResult {
  return {
    operationId: operation.id,
    status: "refused",
    completedChanges: 0,
    totalChanges: operation.changes.length,
    message,
  };
}

export function createLocalHost(options: LocalHostOptions): LocalHostServer {
  const token = options.token;
  if (!token) throw new Error("A local access token is required.");
  const settings = {
    pingIntervalMs: options.pingIntervalMs ?? 1_000,
    staleAfterMs: options.staleAfterMs ?? 2_000,
  };
  const caps: CapabilityGraph = hostById("protools");
  const simulated = Boolean(options.simulatedDevice);
  let configuredInput: string | null = options.inputPort ?? null;
  let configuredOutput: string | null = options.outputPort ?? null;
  let currentSession: SessionState = cloneSession(options.initialSession ?? createDemoSession());
  let adapter: ProToolsHuiAdapter | undefined;
  let server: Server | undefined;
  let boundHost = "127.0.0.1";
  let boundPort = 0;
  const sseClients = new Set<SseClient>();
  let voiceProvider: VoiceInputProvider | undefined;
  let voiceEnabled = false;
  let voiceLastTranscript: string | undefined;
  let voiceLastError: string | undefined;
  const voiceRecentTranscripts: HelixHostVoiceTranscript[] = [];
  const VOICE_TRANSCRIPT_HISTORY = 8;

  function safeList(list: () => string[]): string[] {
    try {
      return list();
    } catch {
      return [];
    }
  }

  function portsInfo(): HelixHostStatus["ports"] {
    return {
      input: configuredInput,
      output: configuredOutput,
      availableInputs: safeList(() => options.port.listInputs()),
      availableOutputs: safeList(() => options.port.listOutputs()),
    };
  }

  function disconnectedHealth(): AdapterHealth {
    const message =
      configuredInput && configuredOutput
        ? `Native HUI adapter is disconnected. Configured ports: ${configuredInput} ↔ ${configuredOutput}.`
        : "No HUI MIDI ports are configured. Start the host with --input and --output (or HUI_INPUT_PORT / HUI_OUTPUT_PORT).";
    return {
      state: "disconnected",
      permission: "unknown",
      staleAfterMs: settings.staleAfterMs,
      message,
    };
  }

  function health(): AdapterHealth {
    if (adapter) return adapter.health();
    return disconnectedHealth();
  }

  function voiceStatus(): HelixHostVoiceStatus {
    const providerHealth = voiceProvider?.health();
    return {
      enabled: voiceEnabled,
      wakePrefix: VOICE_WAKE_PREFIX,
      state: voiceEnabled ? (providerHealth?.state ?? "idle") : "disabled",
      listening: providerHealth?.state === "listening",
      permission: providerHealth?.permission,
      deviceId: providerHealth?.deviceId,
      message: voiceEnabled
        ? (voiceLastError ?? providerHealth?.message)
        : "Voice listening is off. Typed commands are accepted at POST /api/host/voice/command and in the host terminal.",
      lastTranscript: voiceLastTranscript,
      lastError: voiceLastError,
      recentTranscripts: voiceRecentTranscripts.map((entry) => ({ ...entry })),
    };
  }

  const takeController = createVoiceTakeController({
    surface: {
      connected: () => Boolean(adapter && adapter.health().state === "connected"),
      session: () => currentSession,
      bankOffset: () => adapter?.config.bankOffset ?? 0,
      bank: (delta) => {
        adapter?.bank(delta);
      },
      execute: async (operation, signal) => (await execute(operation, signal)).result,
    },
    mover: options.takeMover ?? createPtslTakeMover(),
    timeline: options.takeTimeline ?? createPtslTakeTimeline(),
    onLog: (message) => {
      console.log(`[voice] ${new Date().toISOString()} ${message}`);
    },
    onChange: () => {
      broadcastStatus();
    },
  });

  const trackSyncEnabled = options.trackSync !== false;
  const trackSyncIntervalMs = options.trackSyncIntervalMs ?? 2_000;
  const trackListReader = options.trackListReader ?? createPtslTrackListReader();
  let trackMismatch: TrackMismatch = { mismatch: false, message: "" };
  let trackSyncTimer: ReturnType<typeof setInterval> | undefined;
  let trackSyncInFlight = false;
  let lastTrackSyncLog: string | undefined;

  async function pollTrackSync(): Promise<void> {
    if (!trackSyncEnabled || trackSyncInFlight) return;
    // Pause while a take is recording so polling never competes with a take.
    if (takeController.state().recording) return;
    trackSyncInFlight = true;
    try {
      const result = await trackListReader.readTrackList();
      if (!result.ok) return;
      const next = compareTrackModels(currentSession.tracks, result.tracks);
      const changed =
        next.mismatch !== trackMismatch.mismatch || next.message !== trackMismatch.message;
      trackMismatch = next;
      const signature = next.mismatch ? `mismatch|${next.message}` : "match";
      if (signature !== lastTrackSyncLog) {
        lastTrackSyncLog = signature;
        if (next.mismatch) console.warn(`[track-sync] ${next.message}`);
        else console.log("[track-sync] Pro Tools track list matches the Helix session model.");
      }
      if (changed) broadcastStatus();
    } catch {
      /* PTSL is not reachable right now; try again on the next poll. */
    } finally {
      trackSyncInFlight = false;
    }
  }

  function status(): HelixHostStatus {
    const adapterDescriptor: AdapterDescriptor = adapter?.descriptor ?? protoolsHuiDescriptor;
    return {
      service: HELIX_HOST_SERVICE,
      version: HELIX_HOST_VERSION,
      simulated,
      adapter: adapterDescriptor,
      health: health(),
      ports: portsInfo(),
      capabilities: caps,
      precision: caps.precision,
      session: { ...cloneSession(currentSession), trackMismatch: { ...trackMismatch } },
      voice: voiceStatus(),
      take: takeController.state(),
    };
  }

  function broadcast(event: HelixHostEvent): void {
    const chunk = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      try {
        client.res.write(chunk);
      } catch {
        /* client disconnected */
      }
    }
  }

  function broadcastStatus(): void {
    broadcast({ type: "status", status: status() });
  }

  async function safeSnapshot(): Promise<SessionState | undefined> {
    if (!adapter) return undefined;
    if (adapter.health().state !== "connected") return undefined;
    try {
      return await adapter.snapshot();
    } catch {
      return undefined;
    }
  }

  async function connect(request: HelixHostConnectRequest = {}): Promise<HelixHostStatus> {
    const nextInput =
      typeof request.inputPort === "string" && request.inputPort.trim()
        ? request.inputPort.trim()
        : configuredInput;
    const nextOutput =
      typeof request.outputPort === "string" && request.outputPort.trim()
        ? request.outputPort.trim()
        : configuredOutput;
    if (!nextInput || !nextOutput) {
      throw new HostHttpError(
        400,
        "Set both an HUI input port and an HUI output port before connecting. Use `npm run host:list` to see available MIDI ports.",
      );
    }
    const inputs = safeList(() => options.port.listInputs());
    const outputs = safeList(() => options.port.listOutputs());
    if (!inputs.includes(nextInput)) {
      throw new HostHttpError(
        400,
        `MIDI input port not found: ${nextInput}. Available inputs: ${inputs.length ? inputs.join(", ") : "none"}.`,
      );
    }
    if (!outputs.includes(nextOutput)) {
      throw new HostHttpError(
        400,
        `MIDI output port not found: ${nextOutput}. Available outputs: ${outputs.length ? outputs.join(", ") : "none"}.`,
      );
    }
    configuredInput = nextInput;
    configuredOutput = nextOutput;

    if (adapter) {
      try {
        await adapter.disconnect();
      } catch {
        /* keep reconnecting */
      }
      adapter = undefined;
    }

    const initial = cloneSession(request.session ?? currentSession);
    currentSession = cloneSession(initial);
    const nextAdapter = createProToolsHuiAdapter(
      {
        inputPort: configuredInput,
        outputPort: configuredOutput,
        pingIntervalMs: settings.pingIntervalMs,
        staleAfterMs: settings.staleAfterMs,
        takeState: options.takeState ?? createPtslTakeState(),
        onTiming: (message) => {
          console.log(`[voice] ${new Date().toISOString()} timing: ${message}`);
        },
        onFeedback: (session) => {
          currentSession = cloneSession(session);
          broadcast({ type: "feedback", session: cloneSession(session), health: health(), at: Date.now() });
        },
      },
      options.port,
      initial,
    );
    adapter = nextAdapter;
    try {
      await nextAdapter.connect();
    } catch (error) {
      broadcastStatus();
      const message = error instanceof Error ? error.message : String(error);
      throw new HostHttpError(409, `Could not open HUI MIDI ports: ${message}`);
    }
    broadcastStatus();
    void pollTrackSync();
    return status();
  }

  async function disconnect(): Promise<HelixHostStatus> {
    const latest = await safeSnapshot();
    if (latest) currentSession = cloneSession(latest);
    if (adapter) {
      try {
        await adapter.disconnect();
      } catch {
        /* already closed */
      }
      adapter = undefined;
    }
    broadcastStatus();
    return status();
  }

  async function execute(operation: Operation, signal?: AbortSignal): Promise<HelixHostExecuteResponse> {
    if (!adapter) {
      return {
        result: refusedOperation(
          operation,
          "Native HUI adapter is not connected. Connect the local host to the configured Pro Tools HUI ports first.",
        ),
        session: cloneSession(currentSession),
        health: health(),
      };
    }
    const result = await adapter.execute(operation, signal);
    const snapshot = await safeSnapshot();
    if (snapshot) currentSession = cloneSession(snapshot);
    const response: HelixHostExecuteResponse = {
      result,
      session: cloneSession(currentSession),
      health: health(),
    };
    broadcastStatus();
    return response;
  }

  async function verify(operation: Operation): Promise<HelixHostVerifyResponse> {
    if (!adapter) {
      const verification: AdapterVerificationResult = {
        operationId: operation.id,
        status: "not_observable",
        verifyClass: operation.verifyClass,
        observed: "Native HUI adapter is not connected.",
      };
      return { verification, health: health() };
    }
    const verification = await adapter.verify(operation);
    return { verification, health: health() };
  }

  async function bank(delta: -1 | 1): Promise<HelixHostStatus> {
    if (!adapter || adapter.health().state !== "connected") {
      throw new HostHttpError(409, "Native HUI adapter is not connected.");
    }
    adapter.bank(delta);
    broadcastStatus();
    return status();
  }

  async function voiceCommand(text: string): Promise<VoiceTakeResult> {
    const result = await takeController.handleText(text);
    console.log(`[voice] ${new Date().toISOString()} ${result.message}`);
    broadcast({ type: "voice", transcript: text, result, at: Date.now() });
    broadcastStatus();
    return result;
  }

  async function startVoice(): Promise<void> {
    if (!options.voice || voiceProvider) return;
    voiceEnabled = true;
    voiceLastError = undefined;
    const provider =
      options.voice.provider ??
      createNativeVoiceProvider({
        capture: options.voice.capture ?? createProcessAudioCapture(),
        transcriber: options.voice.transcriber ?? createLocalCommandTranscriber(),
        vad: createEnergyVad(options.voice.vadThreshold ?? 0.015),
        onTiming: (message) => {
          console.log(`[voice] ${new Date().toISOString()} timing: ${message}`);
        },
      });
    voiceProvider = provider;
    provider.onError((message) => {
      voiceLastError = message;
      broadcastStatus();
    });
    provider.onHealth(() => broadcastStatus());
    provider.onTranscript((transcript) => {
      if (!transcript.final || !transcript.text.trim()) return;
      const text = transcript.text.trim();
      const at = transcript.timestamp || Date.now();
      voiceLastTranscript = text;
      // A later utterance succeeded: drop a stale timeout or recognizer error.
      voiceLastError = undefined;
      voiceRecentTranscripts.push({ text, at });
      if (voiceRecentTranscripts.length > VOICE_TRANSCRIPT_HISTORY) {
        voiceRecentTranscripts.splice(0, voiceRecentTranscripts.length - VOICE_TRANSCRIPT_HISTORY);
      }
      console.log(`[voice] ${new Date(at).toISOString()} final transcript: ${JSON.stringify(text)}`);
      broadcastStatus();
      void voiceCommand(text).catch((error: unknown) => {
        voiceLastError = error instanceof Error ? error.message : String(error);
        broadcastStatus();
      });
    });
    try {
      if (options.voice.deviceId) {
        await provider.selectDevice(options.voice.deviceId);
      } else {
        const devices = await provider.listDevices();
        const preferred =
          devices.find((device) => device.available && device.default) ??
          devices.find((device) => device.available);
        if (preferred) await provider.selectDevice(preferred.id);
      }
      await provider.start("continuous");
    } catch (error) {
      voiceLastError = error instanceof Error ? error.message : String(error);
    }
    broadcastStatus();
  }

  async function stopVoice(): Promise<void> {
    if (!voiceProvider) return;
    const provider = voiceProvider;
    voiceProvider = undefined;
    voiceEnabled = false;
    try {
      await provider.stop();
    } catch {
      /* host is closing */
    }
  }

  function handleSse(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 1500\n\n");
    const client: SseClient = {
      res,
      timer: setInterval(() => {
        try {
          res.write(": keepalive\n\n");
        } catch {
          /* client disconnected */
        }
      }, 15_000),
    };
    client.timer.unref?.();
    sseClients.add(client);
    broadcast({ type: "status", status: status() });
    req.on("close", () => {
      clearInterval(client.timer);
      sseClients.delete(client);
    });
  }

  function injectHostConfig(html: string): string {
    const config = JSON.stringify({
      service: HELIX_HOST_SERVICE,
      token,
      baseUrl: "",
      simulated,
    });
    const script = `<script>window.__HELIX_HOST__=${config};</script>`;
    if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${script}</head>`);
    return `${script}${html}`;
  }

  function proxyToUi(req: IncomingMessage, res: ServerResponse, target: LocalHostUiTarget): void {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    headers.host = `${target.host}:${target.port}`;
    headers["accept-encoding"] = "identity";
    const proxyReq = httpRequest(
      {
        host: target.host,
        port: target.port,
        method: req.method,
        path: req.url,
        headers,
      },
      (proxyRes) => {
        const statusCode = proxyRes.statusCode ?? 502;
        const responseHeaders: Record<string, string | string[] | undefined> = {
          ...proxyRes.headers,
        };
        const contentType = String(proxyRes.headers["content-type"] ?? "");
        const isHtml = (req.method === "GET" || req.method === "HEAD") && contentType.includes("text/html");
        if (!isHtml) {
          res.writeHead(statusCode, responseHeaders);
          proxyRes.pipe(res);
          return;
        }
        const chunks: Buffer[] = [];
        proxyRes.on("data", (chunk: Buffer) => chunks.push(chunk));
        proxyRes.on("end", () => {
          const html = injectHostConfig(Buffer.concat(chunks).toString("utf8"));
          delete responseHeaders["content-length"];
          delete responseHeaders["content-encoding"];
          responseHeaders["content-type"] = "text/html; charset=utf-8";
          res.writeHead(statusCode, responseHeaders);
          res.end(html);
        });
      },
    );
    proxyReq.on("error", (error) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        res.end(`Helix UI server is not reachable: ${error.message}`);
      } else {
        res.end();
      }
    });
    req.pipe(proxyReq);
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const provided = tokenFromRequest(req, url);
    if (!safeEqualToken(provided, token)) {
      sendJson(res, 401, { error: "Missing or invalid local host access token." });
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    const path = url.pathname;

    if (path === "/api/host/status" && method === "GET") {
      sendJson(res, 200, status());
      return;
    }
    if (path === "/api/host/events" && method === "GET") {
      handleSse(req, res);
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { error: "Method not allowed." });
      return;
    }
    const body = (await readJsonBody(req)) as Record<string, unknown>;
    if (path === "/api/host/connect") {
      const request: HelixHostConnectRequest = {};
      if (body.session && typeof body.session === "object") request.session = body.session as SessionState;
      if (typeof body.inputPort === "string") request.inputPort = body.inputPort;
      if (typeof body.outputPort === "string") request.outputPort = body.outputPort;
      sendJson(res, 200, await connect(request));
      return;
    }
    if (path === "/api/host/disconnect") {
      sendJson(res, 200, await disconnect());
      return;
    }
    if (path === "/api/host/execute") {
      if (!isOperation(body.operation)) {
        sendJson(res, 400, { error: "Body must include a valid operation." });
        return;
      }
      sendJson(res, 200, await execute(body.operation));
      return;
    }
    if (path === "/api/host/verify") {
      if (!isOperation(body.operation)) {
        sendJson(res, 400, { error: "Body must include a valid operation." });
        return;
      }
      sendJson(res, 200, await verify(body.operation));
      return;
    }
    if (path === "/api/host/snapshot") {
      if (!adapter || health().state !== "connected") {
        sendJson(res, 409, { error: "Native HUI adapter is not connected." });
        return;
      }
      const snapshot = await adapter.snapshot();
      currentSession = cloneSession(snapshot);
      sendJson(res, 200, { session: cloneSession(snapshot), health: health() });
      return;
    }
    if (path === "/api/host/bank") {
      const delta = body.delta === -1 ? -1 : body.delta === 1 ? 1 : undefined;
      if (delta === undefined) {
        sendJson(res, 400, { error: "delta must be -1 or 1." });
        return;
      }
      sendJson(res, 200, { status: await bank(delta) });
      return;
    }
    if (path === "/api/host/voice/command") {
      if (typeof body.text !== "string" || !body.text.trim()) {
        sendJson(res, 400, { error: "Body must include a non-empty text command." });
        return;
      }
      sendJson(res, 200, await voiceCommand(body.text.trim()));
      return;
    }
    sendJson(res, 404, { error: "Unknown local host endpoint." });
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("x-content-type-options", "nosniff");
    const rawHost = req.headers.host;
    if (rawHost && !isLoopbackHostname(hostHeaderName(rawHost))) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      res.end("Helix local host only accepts loopback requests.");
      return;
    }
    const origin = req.headers.origin;
    if (origin && origin !== "null") {
      try {
        const parsedOrigin = new URL(origin);
        if (!isLoopbackHostname(parsedOrigin.hostname) || (rawHost && parsedOrigin.host !== rawHost)) {
          res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
          res.end("Cross-origin requests are not allowed.");
          return;
        }
      } catch {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        res.end("Invalid Origin header.");
        return;
      }
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname.startsWith("/api/host/")) {
      try {
        await handleApi(req, res, url);
      } catch (error) {
        const statusCode = error instanceof HostHttpError ? error.statusCode : 500;
        const message = error instanceof Error ? error.message : String(error);
        if (!res.headersSent) sendJson(res, statusCode, { error: message });
        else res.end();
      }
      return;
    }

    if (options.uiTarget) {
      proxyToUi(req, res, options.uiTarget);
      return;
    }

    if ((req.method ?? "GET") === "GET" && url.pathname === "/") {
      const html = injectHostConfig(options.fallbackHtml ?? DEFAULT_FALLBACK_HTML);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found. The Helix local host API is under /api/host/*.");
  }

  return {
    token,
    listen: async (port = 0, host = "127.0.0.1") => {
      if (!isLoopbackHostname(host)) {
        throw new Error("The Helix local host must bind to loopback only (127.0.0.1).");
      }
      if (server) throw new Error("Helix local host is already listening.");
      server = createServer((req, res) => {
        void handleRequest(req, res);
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(port, "127.0.0.1", () => resolve());
      });
      const address = server.address() as AddressInfo;
      boundHost = "127.0.0.1";
      boundPort = address.port;
      await startVoice();
      if (trackSyncEnabled && !trackSyncTimer) {
        void pollTrackSync();
        trackSyncTimer = setInterval(() => void pollTrackSync(), trackSyncIntervalMs);
        trackSyncTimer.unref?.();
      }
      return { host: boundHost, port: boundPort, url: `http://${boundHost}:${boundPort}/` };
    },
    close: async () => {
      if (trackSyncTimer) {
        clearInterval(trackSyncTimer);
        trackSyncTimer = undefined;
      }
      await stopVoice();
      for (const client of sseClients) {
        clearInterval(client.timer);
        try {
          client.res.end();
        } catch {
          /* already closed */
        }
      }
      sseClients.clear();
      if (adapter) {
        try {
          const latest = await safeSnapshot();
          if (latest) currentSession = cloneSession(latest);
          await adapter.disconnect();
        } catch {
          /* already closed */
        }
        adapter = undefined;
      }
      if (server) {
        const current = server;
        server = undefined;
        await new Promise<void>((resolve) => {
          current.close(() => resolve());
          current.closeAllConnections?.();
        });
      }
    },
    status,
    connect,
    disconnect,
    execute,
    verify,
    bank,
    voiceCommand,
  };
}
