# Changelog

## 0.1.0

First working Helix Agent release for the Windows local host.

### What works

- Voice wake word `Helix`: up to two short fillers (`hey`, `ok`, `okay`, `uh`, `um`, `so`, `yo`) may come before `Helix`. No `Helix` means no action.
- Record on `Microphone`: `record` and `new take` start a take on the `Microphone` track through Pro Tools HUI. `Input` and `mic` also map to `Microphone`. Typed commands work in the host terminal and through `POST /api/host/voice/command`.
- Keep and scrap: `keep` accepts the finished take and moves its clip from `Microphone` to the named track (`Lead Vocal` by default). `scrap` rejects the take and leaves its clip on `Microphone`.
- Punch / retry: `punch`, `retry`, `one more time`, and the other punch forms start a new take at the same start position as the last finished take on `Microphone`. The old take is marked superseded and cannot be kept later.
- Playback: `play`, `playback`, and `let me hear it` play the latest finished take from its clip start and stop the transport at clip end. `play <track>` plays the latest finished take on that track.
- Track model matches the Pro Tools session order: 6 tracks (`Instrumental` stereo with short label `Inst`, `Microphone`, `Lead Vocal`, `Double`, `AdLibs` stereo with short label `libz`, `Harmony`). The recording track is found by the name `Microphone`, so `Instrumental` can be first. The host watches `GetTrackList` every 2 seconds (paused during takes) and reports drift in `session.trackMismatch` without editing the model.
- Small command grammar: `Helix, <action> [<object>] [<modifier> ...]` with the 6-track session model (`Instrumental`, `Microphone`, `Lead Vocal`, `Double`, `AdLibs`, `Harmony`). `AdLibs` (stereo, short label `libz`) also accepts `libz` and `ad libs`; `Instrumental` (stereo, short label `Inst`) also accepts `Inst` and `inst`. Unknown words, unknown tracks, and modifiers on the wrong action are refused with no Pro Tools action.
- Pro Tools HUI adapter plus the Pro Tools Scripting SDK (PTSL): HUI drives the mixer and transport, and PTSL reads clip ranges, sets the punch and playback position, moves the kept clip, and checks the record mode and transport state.

### Known limits

- Windows local host only. macOS and Linux are not supported in this release.
- The local `whisper-server.exe` must be running on `127.0.0.1:47990` with `ggml-small.en-q4_0.bin` for voice recognition. Typed commands still work without it.
- No count-in. Recording starts as soon as Pro Tools confirms record and play.
- Pro Tools refuses Destructive record mode in the tested build, so a punch take layers over the old take on `Microphone`. The old clip is not erased. Only the kept take moves to its destination track.
- Playback stops about 24 ms early. The stop is timed from the clip length in samples and the session sample rate, not from a Pro Tools playback-finished event.
- Layered clips cannot be told apart from PTSL. Punch and keep use the take start and clip range from the host, not a unique clip ID from Pro Tools.
- The session model of 6 tracks must match the Pro Tools session: `Instrumental`, `Microphone`, `Lead Vocal`, `Double`, `AdLibs`, `Harmony`, in that track order and with matching mono/stereo formats.
