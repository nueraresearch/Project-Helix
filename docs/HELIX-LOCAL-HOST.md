# Helix Local Host — Pro Tools HUI runbook

The Helix Agent runs in a browser. Pro Tools MIDI ports live on the artist's computer. The local Helix host is the small process on that computer that connects the two.

## What the host does

- Opens the two native HUI MIDI ports by their exact configured names.
- Keeps them open with the HUI keepalive (one ping per second).
- Runs the existing native HUI adapter (`src/lib/udawca/hui-midi-adapter.server.ts`).
- Serves the built Agent app and the local API on the **same loopback origin**, by default `http://127.0.0.1:47800/`. The app talks to the host with same-origin HTTP and Server-Sent Events (SSE), so the browser does not need to cross from a cloud URL to localhost.
- Reports health, selected ports, connection state, and the Pro Tools capability and precision matrix.
- Requires a per-run local access token. The token is injected only into the HTML page the host serves, and every `/api/host/*` request must send it in the `x-helix-token` header. Cross-origin requests are rejected. The server binds `127.0.0.1` only.

## 1. Build the Agent for local serving

From the repository root:

```shell
npm ci
npm run build:local
```

`npm ci` compiles the native `midi` addon. On Linux you need the ALSA development headers first (`sudo apt install libasound2-dev`). macOS uses CoreMIDI and Windows uses the Windows multimedia backend. `npm run build:local` builds with Nitro's `node-server` preset so `.output/server/index.mjs` can run behind the host.

## 2. Create and name the HUI MIDI bridge

HUI needs two MIDI directions: controller → Pro Tools (host output) and Pro Tools → controller (host input).

- **macOS:** open Audio MIDI Setup → Window → Show MIDI Studio → IAC Driver. Enable "Device is online". Add two buses and name them clearly, for example `Pro Tools HUI In` and `Pro Tools HUI Out`.
- **Windows:** create two virtual ports in a loopback MIDI tool such as loopMIDI, for example `Pro Tools HUI In` and `Pro Tools HUI Out`.
- **Linux:** use two ALSA or JACK virtual MIDI ports with the same role.

The exact names matter. The adapter never guesses a port name.

## 3. Configure Pro Tools

1. Open Pro Tools.
2. Go to **Setup → Peripherals → MIDI Controllers**.
3. Set controller #1 **Type** to **HUI**.
4. Set **Receive From** to the port Helix writes to (for example `Pro Tools HUI Out`).
5. Set **Send To** to the port Helix reads from (for example `Pro Tools HUI In`).
6. Set the number of channels to **8** and enable the controller.
7. Keep the Pro Tools session open while you use Helix.

## 4. Start the host and open the Agent

```shell
npm run host:list
```

Copy the exact input and output names from that list, then run:

```shell
npm run host -- --input "Pro Tools HUI In" --output "Pro Tools HUI Out"
```

You can also use environment variables instead of flags:

```shell
HUI_INPUT_PORT="Pro Tools HUI In" HUI_OUTPUT_PORT="Pro Tools HUI Out" npm run host
```

The host prints the local URL, normally `http://127.0.0.1:47800/`. Open that URL in the browser on the same computer.

What happens next:

- The host connects to the configured HUI ports at startup.
- The Agent page reads the injected host token, detects the local host, selects the **Pro Tools** host, and switches to the real adapter when the host reports a connected HUI port.
- The header badge shows **Native HUI host**. The **Caps** panel shows the local host state, selected input/output ports, adapter health, and the capability and precision matrix.

If the host is running but HUI is not connected, select **Pro Tools** and open **Caps**, then press **Connect local HUI host**. You can also change ports with the host's `/api/host/connect` call, or restart the host with the correct names.

Options:

- `--port 47800` (or `HELIX_HOST_PORT`): local HTTP port.
- `--token <value>` (or `HELIX_HOST_TOKEN`): use a fixed local access token instead of a random one per run.
- `--no-ui` (or `HELIX_HOST_NO_UI=1`): serve the API only.
- `--fake-midi`: development only. Uses an in-memory fake MIDI port and labels the host as simulated. Never treats fake MIDI as real Pro Tools state.

## 5. Use it from the Agent

- **Inspect session**, intent planning, approval, execution, verification, and the ledger all go through the local host when the native adapter is connected. The host calls the existing `HelixAdapter.execute()` and `verify()` path on the configured MIDI port.
- Surface faders, mute/solo/arm, transport, and bank controls also go to the host while the native adapter is connected.
- Pro Tools feedback (faders, mute/solo/arm buttons, meters, send knob feedback) arrives over the host event stream and updates the session state in the Agent.
- Ledger entries show **Source: native HUI host** when the operation went through the host. Simulated results show **Source: simulated fixture** and never claim Pro Tools state.
- **Rollback** reverts the Helix session model only. It does not automatically undo the change in Pro Tools; use Pro Tools undo for that.

## 6. Simulated fallback (no host connected)

When the page is not served by the host and no host token is configured, the Agent uses the browser HUI simulator as a clearly labelled fallback. The badge shows **Simulated fixture**, the Caps panel labels the adapter as simulated, and ledger entries say `Source: simulated fixture`. A simulated commit is never presented as Pro Tools feedback.

## Honest limits

- HUI gives exact feedback for buttons such as mute, solo, arm, and transport.
- Fader moves are **coarse**. HUI's fader-to-dB curve is host and device dependent. Verification through HUI means the message was sent and the connection was observed; it does not prove an exact dB value inside Pro Tools.
- Existing send levels are changed through HUI send mode and the relative knob. The destination (send slot) must already exist in Pro Tools.
- **Refused by design:** route creation or destination reassignment, creating a new send, rename, exact plugin parameters, clip editing and trimming, take management, and automation lane edits. The adapter refuses these without sending HUI bytes and the ledger records a refusal.
- The session model in Helix starts from the demo session and is updated by HUI feedback. HUI does not expose the full Pro Tools project, track names, or exact plug-in state. Track-to-fader bank mapping assumes the model order matches the Pro Tools bank.
- HUI input is marked **stale** if no feedback arrives for two seconds. Reconnect the host if Pro Tools is idle and the adapter reports stale.
- The cloud-hosted preview site cannot reliably open a connection to `http://127.0.0.1` (mixed content and browser private-network rules). The supported real-adapter path is the app served by the local host on the artist's machine.

## Troubleshooting

- **`Native MIDI binding could not load`** — run plain `npm ci` (not `--ignore-scripts`). On Linux install `libasound2-dev` first.
- **`MIDI input port not found` / `MIDI output port not found`** — run `npm run host:list` and use the exact names. Do not invent a Pro Tools port name.
- **Agent page says the UI build is missing** — run `npm run build:local`, then restart the host.
- **HUI is stale or disconnected** — check that Pro Tools is open, the HUI controller is enabled under Setup → Peripherals → MIDI Controllers, and Receive From / Send To use the correct bridge ports.
- **No feedback updates** — confirm the bridge carries both directions and that the host input port is the one Pro Tools sends to.

## Verification

Protocol and host tests use the injected fake MIDI port and need no hardware:

```shell
node --experimental-strip-types --test src/lib/udawca/local-host.test.ts
```
