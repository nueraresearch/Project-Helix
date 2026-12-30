# Project Helix

Project Helix is the shared foundation for two products:

- **Helix Agent** — an artist-facing agent control and orchestration layer that turns production intent into safe, verifiable operations across existing DAWs and, eventually, Helix DAW.
- **Helix DAW** — our own agent-first DAW built specifically for artists and Helix Agents, with a native session model, audio runtime, project format, plugin/device model, and agent-native operations.

These products are related but not interchangeable. The current browser application is primarily the **Helix Agent** prototype. The `helix` host entry is currently a capability/design fixture for the future **Helix DAW**; it is not yet a native DAW runtime.

## Repository goals

- Keep the Helix engine/compiler independent from UI concerns.
- Treat protocol adapters and capability discovery as explicit boundaries.
- Keep deterministic intent compilation testable without a browser.
- Keep Helix Agent and Helix DAW boundaries explicit in code, docs, and tests.
- Keep generated/deployment artifacts out of source control.
- Use CI as the baseline gate for type safety, linting, tests, and production builds.

## Product and release plans

- [Product strategy and boundaries](docs/PRODUCTS.md)
- [v0.2.0 roadmap, readiness assessment, and exit criteria](docs/ROADMAP-v0.2.0.md)
- [Locked v0.2.0–v1.0.0 release feature plan](docs/RELEASE-PLAN.md)
- [Cross-platform voice-input scope](docs/VOICE-INPUT.md)
- [Voice-triggered session backup and recovery](docs/SESSION-BACKUP-RECOVERY.md)
- [Native durable project-state layer](docs/NATIVE-PROJECT-STATE.md)
- [Custom voice macros and audio diagnostics](docs/VOICE-MACROS-AUDIO-DIAGNOSTICS.md)
- [Pro Tools HUI adapter implementation](docs/PROTOOLS-HUI.md)
- [Mackie Control Universal adapter implementation](docs/MCU.md)
- [Experimental OSC adapter implementation](docs/OSC.md)

The current baseline passes the repository test, typecheck, lint, and production-build gates. Active delivery is focused on Helix Agent interoperability and platform agnosticism through v0.4.0; Helix DAW implementation is parked while its v1.0.0 feature set remains locked in the release plan.

## Helix Agent v0.1.0 - Windows local host

This release runs Helix Agent on Windows with Pro Tools over HUI and PTSL. See [CHANGELOG.md](CHANGELOG.md) for what works and the known limits.

### Windows and Pro Tools setup

1. Install Pro Tools and open the session. The session must have these 6 tracks in this order: `Instrumental` (stereo, short label `Inst`), `Microphone`, `Lead Vocal`, `Double`, `AdLibs` (stereo, short label `libz`), `Harmony`. The recording track is found by the name `Microphone`, not by being first in the list.
2. Create two virtual MIDI ports with loopMIDI: `Pro Tools HUI In` and `Pro Tools HUI Out`.
3. In Pro Tools, open **Setup > Peripherals > MIDI Controllers**. Set controller #1 to **HUI**, **Receive From** to `Pro Tools HUI Out`, **Send To** to `Pro Tools HUI In`, 8 channels, on.
4. Install `ffmpeg` on `PATH` for the default microphone, and keep the local Whisper files in `C:\Users\monte\whisper`: `bin\Release\whisper-server.exe`, `models\ggml-small.en-q4_0.bin`, and the `shim` folder with the `ffmpeg.exe` and `whisper-stdin-shim.exe` wrappers. Override these paths with `HELIX_WHISPER_BIN`, `HELIX_WHISPER_MODEL`, and `HELIX_WHISPER_SHIM_DIR` if needed.
5. Run `npm ci` once, then build the local app with `npm run build:local`.
6. Start the Pro Tools Scripting SDK service if you want punch, keep moves, and playback positioning.

### Start both servers

```bash
npm run helix
```

This one command starts `whisper-server.exe` on `127.0.0.1:47990` if it is not already running, then starts the Helix host on `127.0.0.1:47800` with the HUI ports, enables voice, and applies the 6-track session model. If a server is already running on its port, the command reuses it and does not start a duplicate. Press Ctrl+C to stop both servers it started.

Optional overrides: `HELIX_HOST_PORT`, `HELIX_HOST_TOKEN`, `HELIX_WHISPER_PORT`, `HUI_INPUT_PORT`, `HUI_OUTPUT_PORT`.

### How to test

1. Open `http://127.0.0.1:47800/` in the browser on the same computer.
2. Type commands in the host terminal, such as `Helix, record take`, `Helix, stop`, `Helix, keep take to Double`, or `Helix, play the Instrumental from the top`.
3. Speak commands to the default microphone with the wake word `Helix` first.
4. Use [the voice prompt test list](docs/voice-test-prompts.csv) to test every action, object, modifier, spoken form, negative case, and live workflow check.

See [docs/VOICE-INPUT.md](docs/VOICE-INPUT.md) for the full grammar and [docs/HELIX-LOCAL-HOST.md](docs/HELIX-LOCAL-HOST.md) for the host runbook.

### Known limits

- Windows local host only.
- `whisper-server.exe` must be running on `127.0.0.1:47990` with `ggml-small.en-q4_0.bin` for voice input.
- No count-in.
- Pro Tools refuses Destructive record mode, so a punch layers over the old take. The old clip stays on `Microphone`; only the kept take moves.
- Playback stops about 24 ms early.
- Layered clips cannot be told apart from PTSL.
- The 6-track session model must match the Pro Tools session track names, order, and formats. The host watcher reports drift in `session.trackMismatch` but does not edit the model.

## Development

```bash
npm ci
npm run typecheck
npm run check:runtime-backends
npm test
npm run lint
npm run build
npm run dev
```

The application uses Vite + React + TanStack Router/Start, with the Helix domain logic under `src/lib/helix` and the UDAWCA layer under `src/lib/udawca`.
