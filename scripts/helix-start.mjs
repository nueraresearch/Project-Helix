#!/usr/bin/env node
/**
 * One command to run Helix Agent on Windows: starts the local whisper-server
 * if its port is not answering, then starts the Helix host with the HUI ports,
 * voice, and the 8-track session model. Reuses servers that are already up and
 * stops the servers it started on Ctrl+C.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const env = process.env;
const pathSeparator = process.platform === "win32" ? ";" : ":";

const whisperHost = "127.0.0.1";
const whisperPort = Number(env.HELIX_WHISPER_PORT ?? "47990");
const whisperUrl = `http://${whisperHost}:${whisperPort}/inference`;
const whisperBin =
  env.HELIX_WHISPER_BIN ?? "C:/Users/monte/whisper/bin/Release/whisper-server.exe";
const whisperModel =
  env.HELIX_WHISPER_MODEL ?? "C:/Users/monte/whisper/models/ggml-small.en-q4_0.bin";
const whisperShimDir = env.HELIX_WHISPER_SHIM_DIR ?? "C:/Users/monte/whisper/shim";
const whisperThreads = env.HELIX_WHISPER_THREADS ?? "8";

const hostPort = Number(env.HELIX_HOST_PORT ?? "47800");
const hostUrl = `http://127.0.0.1:${hostPort}`;
const inputPort = env.HUI_INPUT_PORT ?? "Pro Tools HUI In";
const outputPort = env.HUI_OUTPUT_PORT ?? "Pro Tools HUI Out";
const token =
  env.HELIX_HOST_TOKEN && env.HELIX_HOST_TOKEN.length > 0
    ? env.HELIX_HOST_TOKEN
    : randomBytes(24).toString("hex");
const authHeaders = { "x-helix-token": token, "content-type": "application/json" };

const started = [];
let stopping = false;

async function answers(url, headers, timeoutMs = 1_000) {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    await response.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

function launch(label, command, args, extraEnv = {}) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    stdio: "inherit",
  });
  child.on("error", (error) => {
    console.error(`[helix] ${label} could not start: ${error.message}`);
  });
  child.on("exit", (code, signal) => {
    if (!stopping) {
      console.error(`[helix] ${label} exited (${code ?? signal ?? "unknown"}).`);
    }
  });
  started.push({ label, child });
  return child;
}

function stopChild(entry) {
  const { child } = entry;
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  if (started.length) console.log("\n[helix] Stopping servers...");
  for (const entry of [...started].reverse()) stopChild(entry);
  process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

function buildEightTrackSession(demo) {
  const pick = (id) => demo.tracks.find((track) => track.id === id);
  const baseTrack = pick("tr_acoustic") ?? demo.tracks[0];
  const lead = pick("tr_lead") ?? baseTrack;
  const harm = pick("tr_harm") ?? baseTrack;
  const bass = pick("tr_bass") ?? baseTrack;
  const makeTrack = (id, index, name, tint, from) => ({
    ...structuredClone(from ?? baseTrack),
    id,
    index,
    name,
    tint,
    kind: "audio",
    format: "mono",
    arm: false,
    mute: false,
    solo: false,
    sends: [],
    automation: [],
    plugins: [],
    clips: [],
    takes: [],
    missingMedia: false,
    unused: false,
    unusedSilenceSec: 0,
    clippingEvents: 0,
    dcOffset: 0,
  });
  const tracks = [
    makeTrack("tr_microphone", 0, "Microphone", 0),
    { ...structuredClone(lead), id: "tr_lead", index: 1, name: "Lead Vocal", arm: false, format: "mono" },
    makeTrack("tr_double", 2, "Double", 1),
    {
      ...makeTrack("tr_adlibs", 3, "AdLibs", 2, harm),
      format: "stereo",
      shortLabel: "libz",
    },
    makeTrack("tr_harm", 4, "Harmony", 2, harm),
    makeTrack("tr_guitar", 5, "Guitar", 3),
    {
      ...structuredClone(bass),
      id: "tr_bass",
      index: 6,
      name: "Bass",
      arm: false,
      sends: [],
      automation: [],
      format: "mono",
    },
    makeTrack("tr_drums", 7, "Drums", 5),
  ];
  return { ...structuredClone(demo), name: "Helix HUI Test", tracks };
}

async function main() {
  // 1. Whisper model server on 127.0.0.1:47990.
  let whisperReady = await answers(`http://${whisperHost}:${whisperPort}/`);
  if (whisperReady) {
    console.log(`[helix] Whisper server already running at http://${whisperHost}:${whisperPort} - reusing it.`);
  } else {
    if (!existsSync(whisperBin)) {
      console.error(`[helix] Whisper server binary not found: ${whisperBin}`);
      console.error("[helix] Set HELIX_WHISPER_BIN to the whisper-server.exe path.");
      process.exit(1);
    }
    if (!existsSync(whisperModel)) {
      console.error(`[helix] Whisper model not found: ${whisperModel}`);
      console.error("[helix] Set HELIX_WHISPER_MODEL to the ggml model path.");
      process.exit(1);
    }
    console.log(`[helix] Starting whisper-server on http://${whisperHost}:${whisperPort} ...`);
    const whisperEnv = {
      PATH: `${whisperShimDir}${pathSeparator}${process.env.PATH ?? ""}`,
    };
    launch(
      "whisper-server",
      whisperBin,
      [
        "-m",
        whisperModel,
        "--host",
        whisperHost,
        "--port",
        String(whisperPort),
        "-t",
        String(whisperThreads),
        "-nt",
        "-l",
        "en",
        "-nf",
      ],
      whisperEnv,
    );
    whisperReady = await waitFor(
      () => answers(`http://${whisperHost}:${whisperPort}/`, undefined, 500),
      30_000,
    );
    if (!whisperReady) {
      console.error("[helix] Whisper server did not answer on port " + whisperPort + ".");
      shutdown(1);
      return;
    }
    console.log(`[helix] Whisper server ready: http://${whisperHost}:${whisperPort}`);
  }

  // 2. Helix host on 127.0.0.1:47800.
  const hostAlreadyRunning = await answers(`${hostUrl}/api/host/status`, undefined, 800);
  if (hostAlreadyRunning) {
    console.log(`[helix] Host already running at ${hostUrl} - reusing it (no duplicate).`);
    console.log(`[helix] Ready. Pro Tools HUI ports: ${inputPort} <-> ${outputPort}.`);
  } else {
    console.log(`[helix] Starting Helix host on ${hostUrl} with HUI ports "${inputPort}" and "${outputPort}" ...`);
    launch(
      "helix-host",
      process.execPath,
      [
        "--experimental-strip-types",
        join(root, "scripts", "helix-host.ts"),
        "--input",
        inputPort,
        "--output",
        outputPort,
        "--port",
        String(hostPort),
        "--token",
        token,
      ],
      {
        PATH: `${whisperShimDir}${pathSeparator}${process.env.PATH ?? ""}`,
        HELIX_TRANSCRIBER_URL: whisperUrl,
      },
    );
    const hostReady = await waitFor(
      () => answers(`${hostUrl}/api/host/status`, { "x-helix-token": token }, 800),
      30_000,
    );
    if (!hostReady) {
      console.error("[helix] Helix host did not answer on port " + hostPort + ".");
      shutdown(1);
      return;
    }

    // 3. Apply the 8-track session model and connect the HUI ports.
    try {
      const statusResponse = await fetch(`${hostUrl}/api/host/status`, { headers: authHeaders });
      const status = await statusResponse.json();
      const session = buildEightTrackSession(status.session);
      const connectResponse = await fetch(`${hostUrl}/api/host/connect`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ session, inputPort, outputPort }),
      });
      if (!connectResponse.ok) {
        console.warn(
          `[helix] Host is up, but HUI connect failed: ${await connectResponse.text()}. Open Pro Tools and check the HUI ports.`,
        );
      }
    } catch (error) {
      console.warn(`[helix] Host is up, but applying the 8-track model failed: ${error.message}`);
    }

    console.log(`[helix] Host ready: ${hostUrl}`);
    console.log("[helix] Voice: enabled (wake word Helix, persistent whisper-server).");
    console.log("[helix] Session model: 8 tracks (Microphone, Lead Vocal, Double, AdLibs, Harmony, Guitar, Bass, Drums).");
    console.log(`[helix] Host token: ${token}`);
    console.log(`[helix] Open ${hostUrl} in the browser. Press Ctrl+C to stop.`);
  }

  // Keep running until Ctrl+C.
  await new Promise(() => {});
}

main().catch((error) => {
  console.error(`[helix] Startup failed: ${error instanceof Error ? error.message : String(error)}`);
  shutdown(1);
});
