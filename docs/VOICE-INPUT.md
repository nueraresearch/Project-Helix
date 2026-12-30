# Helix Agent Voice Input

## Scope decision

Voice input is an **Agent capability**, not a Helix DAW implementation. It turns spoken production intent into the existing Helix intent/compiler pipeline:

```text
microphone → voice provider → transcript → intent compiler → plan → policy/approval → execute → verify → ledger
```

Voice never bypasses autonomy, capability negotiation, safety constraints, approval gates, verification, or rollback.

## Platform targets

The production Agent runtime targets:

- **Windows:** native capture through WASAPI;
- **macOS:** native capture through CoreAudio;
- **Linux:** native capture through PipeWire/PulseAudio.

The desktop provider must support push-to-talk and explicit continuous booth listening, with local voice activity detection and local transcription where the selected provider supports it. A provider must expose microphone/device selection, permission state, listening state, interruption/stop, final/interim transcripts, and actionable errors.

The first native runtime slice is now implemented behind the platform-neutral contract:

- `native-voice-provider.server.ts` owns permission, device selection, push-to-talk/continuous lifecycle, VAD gating, transcript events, device-loss state, and immediate stop;
- `createProcessAudioCapture` launches a platform capture backend using WASAPI-compatible `ffmpeg` on Windows, CoreAudio-compatible `ffmpeg` on macOS, and PipeWire/PulseAudio `parec` on Linux;
- `createLocalCommandTranscriber` pipes in-memory WAV PCM to an installed local recognizer such as `whisper-cli`; raw audio is discarded after each call;
- `npm run voice:booth` is the desktop smoke-test entrypoint. Set `HELIX_MIC_DEVICE`, `HELIX_TRANSCRIBER_COMMAND`, and `HELIX_TRANSCRIBER_ARGS` when the default tools are not appropriate.

Example:

```shell
HELIX_TRANSCRIBER_COMMAND=whisper-cli \
HELIX_TRANSCRIBER_ARGS='--stdin --no-timestamps --language en' \
npm run voice:booth
```

Use `npm run voice:booth -- --push-to-talk` for one-shot capture mode. Continuous mode is explicit and remains active only until the artist stops it or the process receives Ctrl+C.

The production default is **no audio persistence**. Raw audio is not uploaded or retained unless a separately approved product feature adds that behavior with an explicit policy and visible user consent.

## Routing and track-feedback integration

Final transcripts from the native booth provider are forwarded through the same intent/compiler pipeline as typed prompts. A phrase such as `send guitar left to guitar bus at -3 dB` becomes a reviewed `set_send` operation; voice does not bypass autonomy, routing constraints, approval, execution, or verification.

The shared [`voice-routing-bridge.ts`](../src/lib/helix/voice-routing-bridge.ts) connects final native transcripts to the Agent submit sink and forwards native adapter snapshots to the store's `receiveAdapterFeedback` sink. HUI feedback can therefore update send levels, left/right meters, fader state, and the Agent's voice-routing confirmation panel. The bridge ignores interim transcripts so partial speech is never executed.

## Host voice take flow (first slice)

The Helix local host now runs an always-on command listener for voice takes. It reuses the existing native provider from `native-voice-provider.server.ts`, the local command transcriber from `local-voice-transcriber.server.ts`, and the existing HUI adapter. It does not add a cloud speech service or a new dependency.

What happens:

- The host starts the provider in `continuous` mode on the system default microphone. On Windows this uses `ffmpeg` DirectShow (`audio=default`), so the built-in mic must be the default recording device. Local VAD gates silent chunks.
- Final transcripts go to `parseVoiceCommand` in `voice-commands.ts`. Every command is parsed from one small grammar:

  `Helix, <action> [<object>] [<modifier> ...]`

| Slot | Accepted words | What it does |
| --- | --- | --- |
| Wake word | `Helix` first, exact. Up to two fillers (`hey`, `ok`, `okay`, `uh`, `um`, `so`, `yo`) may come before it. Nothing else may precede it. | Starts a command. No wake word means no action. |
| Actions | `record`; `new take`; `stop` (also `finish take`, `stoppit`); `keep`; `scrap`; `punch` (also `punch in`, `retry`, `run it back`, `one more time`, `one more try`); `play` (also `playback`, `let me hear it/that`) | Record a take on `Microphone`; stop the current take and start a fresh one on `Microphone`; stop the active take or playback; accept the finished take and move its clip; reject the finished take; retry (punch) the latest finished take on `Microphone`; play the latest finished take. |
| Objects | Take words: `take`, `it`, `that`, `this`, `recording`. Track names: `Microphone` (also `Input` and `mic`), `Lead Vocal` (also `vocal`), `Double`, `AdLibs` (short label `libz`, also `ad libs`), `Harmony`, `Instrumental` (short label `Inst`, also `inst`). `the`, `a`, `this` may come before the object. | `record` / `new take` + track: records on `Microphone` and sets that track as the destination for `keep`. `keep` + track: moves the accepted take to that track instead of the default `Lead Vocal`. `play` + track: plays the latest finished take on that track. `Microphone` is the recording track, so `record` and `keep` refuse it as a destination. `stop`, `scrap`, and `punch` take only take words; a track is refused. |
| Modifiers | `on <track>` / `to <track>` (destination). `again`, `in`, `one more time`, `one more try` (retry). `from the top` (playback start). `back` (playback). | Destination applies to `record`, `new take`, and `keep`; on `play` it selects the track to play. Retry applies to `punch` only. `from the top` and `back` apply to `play` only, and play always starts at the clip start. A modifier on the wrong action is refused with a clear message and no Pro Tools action. |

  The 6-track model matches the Pro Tools session order: `Instrumental` (stereo, short label `Inst`), `Microphone` (mono), `Lead Vocal` (mono), `Double` (mono), `AdLibs` (stereo, short label `libz`), `Harmony` (mono). The recording track is found by the name `Microphone`, so `Instrumental` can come first. Tracks removed from Pro Tools (`Guitar`, `Bass`, `Drums`) are no longer accepted by the grammar.

  Examples: `Helix, record take on Instrumental` (record on `Microphone`, keep will move it to `Instrumental`); `Helix, keep the take to Double`; `Helix, keep take to AdLibs` or `Helix, keep take to libz`; `Helix, keep take to Inst`; `Helix, play the Instrumental from the top`; `Helix, play Inst`; `Helix, play AdLibs`; `Helix, punch it one more time`; `Helix, new take to Harmony`; `Helix, stop the take`; `Helix, scrap it`; `Helix, play it back`.
- The wake word **Helix** must be the first real word. Up to two short fillers (`hey`, `ok`, `okay`, `uh`, `um`, `so`, `yo`) may come before it (`Hey Helix, record take`). A command word without a leading **Helix** is ignored, even inside a longer sentence. After a clear wake word, the same relaxed matching applies per slot of the grammar: tokens of four or more letters may differ by one letter from the slot word (action, object, track, or modifier), for example `recor take`, `nu take`, `punchin`, `one more tim`, `let me here that`. Any word the grammar does not know is refused with a status message and no action, for example `Helix, stop the Instrumental` (stop does not take a track), `Helix, record take now` (stray word), or `Helix, keep again` (retry applies to punch only). Sentences without a leading **Helix** are still ignored.
- **Recognition model and latency:** the host uses a persistent local `whisper-server.exe` with the `ggml-small.en-q4_0.bin` model (quantized from `ggml-small.en.bin`) and the no-speech threshold enabled. In local tests the server returned a command in about 1.42 to 1.48 s per phrase, compared with 1.07 to 1.9 s for the earlier one-shot `ggml-base.en.bin` shim call. One-shot `small.en` took about 4.6 s and was rejected because it was too slow. No initial prompt is passed to Whisper: a test prompt containing the command phrases made Whisper hallucinate `Helix, stop.` on one second of silence, which would cause false fires.

Recommended local host start on this machine (start the model server first):

```shell
C:/Users/monte/whisper/bin/Release/whisper-server.exe \
  -m C:/Users/monte/whisper/models/ggml-small.en-q4_0.bin \
  --host 127.0.0.1 --port 47990 -t 8 -nt -l en -nf

HELIX_TRANSCRIBER_URL=http://127.0.0.1:47990/inference \
npm run host -- --input "Pro Tools HUI In" --output "Pro Tools HUI Out" --token <token>
```

If `HELIX_TRANSCRIBER_URL` is not set, the host falls back to the one-shot command path (`HELIX_TRANSCRIBER_COMMAND` and `HELIX_TRANSCRIBER_ARGS`).
- **Punch / retry:** only works when a finished take exists on `Microphone` and is still waiting for a decision. Helix refuses with a clear message and sends no record press when there is no finished take, no saved start position, or the take was already accepted/moved. Helix reads the previous take's start position from Pro Tools through the Pro Tools Scripting SDK (PTSL), sets the timeline to that same sample position, and starts a new take on `Microphone` with the normal arm, record, and play checks. The previous take is marked `superseded` and can never be accepted or moved to `Lead Vocal`. The new take keeps the same destination track as the previous take (`Lead Vocal` by default).
- **Record mode:** before a punch take Helix reads the Pro Tools record mode and asks PTSL to switch to Destructive record mode. On the tested Pro Tools 2026.4 / PTSL build, the request reads back as `RMode_Loop` and does not replace over existing audio: the new take is a new clip layered over the old clip on `Microphone`. Helix detects that mismatch, restores the previous record mode, and says plainly that the new take layers over the old clip on `Microphone`; only the kept take moves. The old take's clip stays on `Microphone` underneath, its audio is not erased, and Helix never claims otherwise. When the punch take is kept, Helix moves only that take's recorded range from `Microphone` to the destination track (range cut and paste through PTSL); in the real Pro Tools test the old superseded clip stayed on `Microphone` and only the new take arrived on `Lead Vocal`.
- **Playback:** plays the latest finished take from the start of its clip for the clip length. If that take was accepted and moved, Helix plays from its destination track (for example `Lead Vocal`). Helix refuses clearly when nothing is finished or the clip range is missing, and sends no play press. It sets the timeline to the clip start through PTSL, starts HUI play, checks the PTSL transport state, and stops transport when the clip length ends or when the artist says any stop phrase. `GET /api/host/status` exposes `take.playback` (take number, track name, clip start/end, start time, duration), and the host log says what is playing and from which track.
- **Playback audio bleed:** while playback is active, every transcript other than a stop phrase is ignored with a log message, so speaker audio heard by the microphone cannot start a take, punch, keep/scrap, or playback. Stop phrases still work during playback. The microphone and recognizer keep running during playback, so bleed can still show up in `voice.recentTranscripts` and the log; headphones are still recommended.
- The take state machine is in `voice-take-controller.ts`. It uses the `Microphone` track in the Helix session model as the recording track. HUI cannot read, create, or rename Pro Tools tracks, so the model order must match the Pro Tools track bank. If the recording track is outside the current eight-fader bank, the controller sends HUI bank buttons to reach it.
- **Start:** the controller sends a HUI record-arm for the `Microphone` track and a HUI transport record through the existing adapter. A take is marked recording only after the adapter reports the messages as sent (`committed`).
- **Finished** means one of these:
  - the artist says `Helix, stop` (or another stop phrase) and the HUI transport stop is sent;
  - the artist says `Helix, new take` while recording: the host sends transport stop for the current take, marks it finished on `Microphone`, and starts a fresh take;
  - the host refuses a command (for example HUI is disconnected or no `Microphone` track exists in the model). Nothing is marked recording in that case.
- A finished take stays on `Microphone` until `keep` moves its clip. Helix does not move, copy, or store audio; Pro Tools owns recording, playlists, and take files. HUI cannot prove that Pro Tools wrote a take or chose a playlist.
- **Track-list watcher:** while PTSL is connected, the host reads the Pro Tools track list with `GetTrackList` on start and about every 2 seconds, pauses while a take records, and compares names, order, and format with the Helix session model. A difference sets `session.trackMismatch` in `GET /api/host/status` and shows a warning in the Agent UI Caps panel. The watcher never edits the model and sends no record, play, move, or clip command. See `docs/HELIX-LOCAL-HOST.md`.
- Raw audio is not stored or uploaded by the host.

When no local recognizer is installed, the command path still works with typed commands. Type a line in the host terminal (for example `Helix, record take`) or call `POST /api/host/voice/command` with the local token and `{"text": "Helix, record take"}`. To plug in a recognizer, set `HELIX_TRANSCRIBER_COMMAND` and `HELIX_TRANSCRIBER_ARGS` for an installed tool such as `whisper-cli`; the host options also accept an injected voice provider for tests.

What is missing on a fresh Windows machine (`nuera`):

- `ffmpeg` on `PATH` with DirectShow audio capture for the built-in mic;
- a local speech recognizer such as `whisper-cli` (plus its model and arguments) on `PATH`.

This repo does not install either tool. If they are missing, the host voice status reports the error and typed commands remain available. The host has not been tested against a real microphone, real Pro Tools recording, or real speech recognition.

Known limits:

- Room noise, computer playback, and speaker bleed can trigger speech detection or false wake phrases. The built-in mic is close to the speakers, so use headphones or raise the VAD threshold (`HELIX_VAD_THRESHOLD`) if bleed causes problems. During Helix playback, non-stop commands are ignored, but playback audio can still be transcribed and logged, and a rare stop-like phrase in the audio could stop playback early.
- Punch positioning, clip range reading, record-mode changes, range moves, and playback positioning need the local Pro Tools Scripting SDK service. Without it, punch and playback refuse with a clear message and send no record or play press.
- Playback stop at clip end is timed from the clip length in samples and the session sample rate. A manual stop in Pro Tools or a user stop phrase stops it sooner; small timing differences at the clip end are possible because it is a timer plus HUI stop, not a Pro Tools playback-finished event.
- The wake prefix is matched as text after transcription, not by a dedicated wake-word engine. The native provider still reports `wakeWord: false`.
- The recognizer may mishear short phrases; unknown text is ignored and never sent to Pro Tools. Relaxed matching only applies after a clear leading **Helix**, and only to command words, not to arbitrary sentences.
- The faster `ggml-small.en-q4_0.bin` model needs the local `whisper-server.exe` process to be running on `127.0.0.1:47990`. If the server is not running, voice recognition reports an error in host status while typed commands still work. The full unquantized `ggml-small.en.bin` is also in the models folder but was slower.
- The local test used synthesized speech for latency and silence/noise checks, not Jeremy's live microphone; real relaxed-speech accuracy still needs a live voice test.
- HUI feedback does not expose Pro Tools track names, record state, or playlist/take state. The recording state lives in the local host, not Pro Tools. The track-list watcher uses PTSL, not HUI, and only reports drift; it does not change the model.
- A small floating Helix panel over the DAW is the intended UI direction. This slice exposes `voice` and `take` state in `GET /api/host/status` and SSE events so a panel can read it, but the floating panel itself is not built yet.

## Browser preview boundary

The current TanStack/React application is a browser prototype. Its Web Speech API integration is a **preview adapter only**:

- it is not the production desktop voice provider;
- it may vary by browser and may use a browser-managed remote speech service;
- it cannot establish the Windows/macOS/Linux device, latency, privacy, or wake-word guarantees;
- it must remain clearly labeled as browser preview behavior;
- its final transcripts still enter the normal Agent chat submission path.

The browser preview exists to validate chat interaction and transcript-to-intent behavior while the desktop runtime is designed. It must not be described as cross-platform native voice support.

## Release alignment

### v0.3.0 — Adapter ecosystem

- Stabilize the platform-neutral `VoiceInputProvider` contract.
- Add provider capability negotiation for push-to-talk, continuous listening, local transcription, VAD, wake word, and device selection.
- Add simulator/conformance fixtures for interim/final transcripts, permission denial, device loss, interruption, and stale provider state.
- Keep browser speech as a preview adapter; do not treat it as the desktop implementation.

### v0.4.0 — Production beta

- Package the desktop voice provider for Windows, macOS, and Linux.
- Add OS permission diagnostics, microphone/device selection, reconnect/recovery, and visible listening indicators.
- Add failure-injection coverage for device disconnect, provider crash, transcription timeout, and interrupted continuous listening.
- Verify that every transcript follows the same plan/approval/verification/ledger path as typed input.

## Acceptance criteria

- The same spoken transcript produces the same intent and safety behavior as typed text.
- Continuous listening is explicitly enabled by the artist, visibly active, and immediately stoppable.
- No transcript is committed as a mutating operation without the normal Agent lifecycle.
- Provider capability/precision state is visible when a feature is unavailable.
- Mic permission denial, device loss, unsupported platform, and transcription errors produce human-readable recovery steps.
- No raw audio is stored or uploaded by default.
- Browser preview behavior is never used as evidence that native Windows, macOS, or Linux voice support is complete.
- Native microphone capture is not tested against physical booth hardware in the sandbox; the updated Manus Desktop connection is required for OS permission, device enumeration, and Pro Tools booth validation.
