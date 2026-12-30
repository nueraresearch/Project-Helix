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
- `--no-voice` (or `HELIX_HOST_VOICE=0`): disable always-on microphone listening; typed commands still work.
- `--fake-midi`: development only. Uses an in-memory fake MIDI port and labels the host as simulated. Never treats fake MIDI as real Pro Tools state.

## 5. Use it from the Agent

- **Inspect session**, intent planning, approval, execution, verification, and the ledger all go through the local host when the native adapter is connected. The host calls the existing `HelixAdapter.execute()` and `verify()` path on the configured MIDI port.
- Surface faders, mute/solo/arm, transport, and bank controls also go to the host while the native adapter is connected.
- Pro Tools feedback (faders, mute/solo/arm buttons, meters, send knob feedback) arrives over the host event stream and updates the session state in the Agent.
- Ledger entries show **Source: native HUI host** when the operation went through the host. Simulated results show **Source: simulated fixture** and never claim Pro Tools state.
- **Rollback** reverts the Helix session model only. It does not automatically undo the change in Pro Tools; use Pro Tools undo for that.

## 6. Voice takes (first slice)

The host starts always-on listening in `continuous` mode from the system default microphone (on Windows: the built-in mic must be the default recording device for `ffmpeg` DirectShow). Final transcripts use the wake prefix **Helix** and one of these phrases:

- `Helix, record take`, `Helix, record`, `Helix, new take` start a take.
- `Helix, stop`, `Helix, stop take`, `Helix, stop recording`, `Helix, finish take` stop the active take.

`Helix, new take` stops the current take, marks it finished on `Microphone`, then starts a fresh take. `Helix, record` or `Helix, record take` while already recording is ignored.

How a take runs:

- The recording track is found by the name `Microphone`; it does not have to be the first track. The 6-track Helix session model matches the Pro Tools order: `Instrumental` (stereo, short label `Inst`), `Microphone` (mono), `Lead Vocal` (mono), `Double` (mono), `AdLibs` (stereo, short label `libz`), `Harmony` (mono). HUI cannot read, create, or name Pro Tools tracks. The model order must match the Pro Tools track bank. If the recording track is outside the current eight-fader bank, the host sends HUI bank buttons to reach it.
- **Start:** the existing HUI adapter sends record-arm for the `Microphone` track, then the transport record button. A take is marked recording only if the adapter reports the HUI messages as committed.
- **Finished:** the host sends transport stop. A finished take stays on `Microphone` until `keep` moves its clip. Pro Tools owns recording, playlists, and take files; HUI cannot verify that Pro Tools wrote a take or picked a playlist.
- The host does not record, store, or upload audio.

Typed commands work without a recognizer. Type a line in the host terminal, for example `Helix, record take`, or call the API:

```shell
curl -X POST http://127.0.0.1:47800/api/host/voice/command \
  -H "x-helix-token: <local token>" -H "content-type: application/json" \
  -d '{"text":"Helix, record take"}'
```

`GET /api/host/status` includes `voice` (wake prefix, listening state, last transcript, last error) and `take` (recording state, active take, finished takes). SSE sends a `voice` event for each command. A small floating panel can read this state; this slice does not build the panel.

The default recognizer is the existing local command transcriber (`HELIX_TRANSCRIBER_COMMAND`, `HELIX_TRANSCRIBER_ARGS`, default `whisper-cli --stdin --no-timestamps --language en`). The default capture uses `ffmpeg` DirectShow on Windows. This repo installs neither tool. On a machine without them the host reports the voice error and typed commands still work.

Limits: room noise, playback bleed from speakers, and a close built-in mic can trigger false speech or wake phrases; use headphones or adjust `HELIX_VAD_THRESHOLD`. The wake prefix is matched in text after transcription, not by a dedicated wake-word engine. HUI cannot confirm Pro Tools record state, track names, or take/playlist results. This flow has not been tested against real Pro Tools recording or a real mic.

## 7. Track-list watcher

While PTSL is connected, the local host reads the real Pro Tools track list with `GetTrackList` on start and then about every 2 seconds. The poll pauses while a take is recording. The host compares the Pro Tools track names, order, and mono/stereo format with the Helix session model.

When the lists differ, host status includes `session.trackMismatch` with a true or false flag and a short plain message:

```json
{
  "session": {
    "trackMismatch": {
      "mismatch": true,
      "message": "Pro Tools track list differs from the Helix session model: missing in Pro Tools: Harmony; extra in Pro Tools: Guitar; wrong order: Helix has AdLibs, Harmony; Pro Tools has Harmony, AdLibs; wrong format: Instrumental is stereo in Helix but mono in Pro Tools."
    }
  }
}
```

The Agent UI shows this warning in the Caps panel under the local host status. The host logs each change once, not on every poll. When the lists match again, the watcher clears the flag and sets `mismatch` to false with the message `Pro Tools track list matches the Helix session model.` The watcher never edits the Helix session model and never sends a record, play, move, or clip command to Pro Tools.

## 8. Simulated fallback (no host connected)

When the page is not served by the host and no host token is configured, the Agent uses the browser HUI simulator as a clearly labelled fallback. The badge shows **Simulated fixture**, the Caps panel labels the adapter as simulated, and ledger entries say `Source: simulated fixture`. A simulated commit is never presented as Pro Tools feedback.

## Honest limits

- HUI gives exact feedback for buttons such as mute, solo, arm, and transport.
- Fader moves are **coarse**. HUI's fader-to-dB curve is host and device dependent. Verification through HUI means the message was sent and the connection was observed; it does not prove an exact dB value inside Pro Tools.
- Existing send levels are changed through HUI send mode and the relative knob. The destination (send slot) must already exist in Pro Tools.
- **Refused by design:** route creation or destination reassignment, creating a new send, rename, exact plugin parameters, clip editing and trimming, take management, and automation lane edits. The adapter refuses these without sending HUI bytes and the ledger records a refusal.
- The session model in Helix is set by `npm run helix` to the 6-track Pro Tools session model and is updated by HUI feedback. The track-list watcher reports drift through `session.trackMismatch` but never edits the model automatically. HUI does not expose the full Pro Tools project, track names, or exact plug-in state. Track-to-fader bank mapping assumes the model order matches the Pro Tools bank.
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
