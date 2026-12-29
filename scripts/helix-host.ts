#!/usr/bin/env node
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createLocalHost } from "../src/lib/udawca/local-host.server.ts";
import { createFakeHuiMidiPort } from "../src/lib/udawca/fake-midi-port.ts";
import { createNodeMidiPort } from "../src/lib/udawca/native-midi.server.ts";
import type { NativeMidiPort } from "../src/lib/udawca/native-midi.server.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);

function readFlag(name: string): string | undefined {
  const prefix = `${name}=`;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === name) {
      const next = args[index + 1];
      if (next && !next.startsWith("--")) return next;
      return "true";
    }
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return undefined;
}

function hasFlag(name: string): boolean {
  return args.includes(name) || args.some((arg) => arg.startsWith(`${name}=`));
}

const listOnly = hasFlag("--list");
const fakeMidi = hasFlag("--fake-midi");
const noUi = hasFlag("--no-ui") || process.env.HELIX_HOST_NO_UI === "1";
const noVoice = hasFlag("--no-voice") || process.env.HELIX_HOST_VOICE === "0";
const inputPort = readFlag("--input") ?? process.env.HUI_INPUT_PORT;
const outputPort = readFlag("--output") ?? process.env.HUI_OUTPUT_PORT;
const portNumber = Number(readFlag("--port") ?? process.env.HELIX_HOST_PORT ?? "47800");
const fixedToken = readFlag("--token") ?? process.env.HELIX_HOST_TOKEN;

if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
  console.error("--port must be an integer from 1 to 65535.");
  process.exit(2);
}

let port: NativeMidiPort;
if (fakeMidi) {
  port = createFakeHuiMidiPort({
    inputs: ["Pro Tools HUI In (fake)"],
    outputs: ["Pro Tools HUI Out (fake)"],
  });
} else {
  try {
    port = await createNodeMidiPort();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Native MIDI binding could not load: ${message}`);
    console.error(
      "Install the native build dependencies (on Linux: libasound2-dev), run `npm ci` so the `midi` addon compiles, then retry.",
    );
    process.exit(1);
  }
}

if (listOnly) {
  console.log(fakeMidi ? "HUI MIDI inputs (fake development port):" : "HUI MIDI inputs:");
  for (const name of port.listInputs()) console.log(`  ${name}`);
  console.log(fakeMidi ? "HUI MIDI outputs (fake development port):" : "HUI MIDI outputs:");
  for (const name of port.listOutputs()) console.log(`  ${name}`);
  console.log(
    "\nStart the host with: npm run host -- --input 'Exact Input Name' --output 'Exact Output Name'",
  );
  process.exit(0);
}

async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const value = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(value));
    });
  });
}

async function waitForUi(portValue: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${portValue}/`, {
        headers: { accept: "text/html" },
      });
      if (response.status < 500) {
        await response.body?.cancel();
        return true;
      }
    } catch {
      /* not ready yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

let uiChild: ChildProcess | undefined;
let uiTarget: { host: string; port: number } | undefined;

if (!noUi) {
  const uiEntry = join(root, ".output", "server", "index.mjs");
  if (!existsSync(uiEntry)) {
    console.warn(
      "Agent UI build not found (.output/server/index.mjs). Run `npm run build:local`, then restart the host. Serving the host API only for now.",
    );
  } else {
    const uiPort = await findFreePort();
    uiChild = spawn(process.execPath, [uiEntry], {
      cwd: root,
      env: {
        ...process.env,
        PORT: String(uiPort),
        NITRO_PORT: String(uiPort),
        HOST: "127.0.0.1",
        NITRO_HOST: "127.0.0.1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    uiChild.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) console.error(`[ui] ${text}`);
    });
    const ready = await waitForUi(uiPort, 20_000);
    if (!ready) {
      console.error(
        "Agent UI server did not start. Run `npm run build:local` again so .output matches the node-server preset. Serving the host API only.",
      );
      uiChild.kill();
      uiChild = undefined;
    } else {
      uiTarget = { host: "127.0.0.1", port: uiPort };
    }
  }
}

const token = fixedToken && fixedToken.length > 0 ? fixedToken : randomBytes(24).toString("hex");
const host = createLocalHost({
  port,
  token,
  inputPort,
  outputPort,
  uiTarget,
  simulatedDevice: fakeMidi,
  voice: noVoice ? undefined : {},
});

const address = await host.listen(portNumber, "127.0.0.1");

if (inputPort && outputPort) {
  try {
    const status = await host.connect();
    console.log(
      `HUI connected: ${status.ports.input} ↔ ${status.ports.output} (${status.health.state}).`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Could not open the configured HUI MIDI ports: ${message}`);
    await host.close();
    uiChild?.kill();
    process.exit(1);
  }
} else {
  console.log("No HUI MIDI ports configured. Start with --input and --output (see `npm run host:list`).");
}

if (fakeMidi) {
  console.log("FAKE MIDI MODE: development port only. No Pro Tools or MIDI hardware is attached.");
}
console.log(`Helix local host: ${address.url}`);
console.log("Loopback only (127.0.0.1). The access token is injected into the local Agent page.");
if (uiTarget) console.log("Open the URL above in your browser to use the Agent with this host.");
if (!noVoice) {
  console.log(
    "Voice: always-on listening from the system default microphone with wake prefix 'Helix'. If ffmpeg or the local recognizer is missing, use typed commands.",
  );
}
console.log('Type a command here, for example: Helix, record take');
console.log("Press Ctrl+C to stop.");

const typed = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
typed.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  void host
    .voiceCommand(text)
    .then((result) => console.log(`[voice] ${result.message}`))
    .catch((error: unknown) => {
      console.error(`[voice:error] ${error instanceof Error ? error.message : String(error)}`);
    });
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  typed.close();
  await host.close();
  uiChild?.kill();
  process.exit(0);
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
process.on("exit", () => uiChild?.kill());
process.stdin.resume();
await new Promise<void>(() => {});
