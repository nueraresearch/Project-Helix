export const VOICE_WAKE_PREFIX = "Helix";

// Short fillers allowed before the wake word ("hey Helix", "okay Helix").
// The wake word itself must still come next; nothing else may precede it.
const LEADING_FILLERS = new Set(["hey", "ok", "okay", "uh", "um", "so", "yo"]);
const MAX_LEADING_FILLERS = 2;

// The 8-track Helix session model. These are the only track names the grammar
// accepts as an object or as an "on / to" destination. Microphone is the
// recording track; Input and mic map to it as aliases.
export const VOICE_TRACKS = [
  "Microphone",
  "Lead Vocal",
  "Double",
  "AdLibs",
  "Harmony",
  "Guitar",
  "Bass",
  "Drums",
] as const;

// Track aliases, longest first. "vocal" means Lead Vocal, "libz" and
// "ad libs" mean AdLibs, and "input" and "mic" mean Microphone.
const TRACK_ALIASES: Array<{ tokens: string[]; track: string }> = [
  { tokens: ["lead", "vocal"], track: "Lead Vocal" },
  { tokens: ["ad", "libs"], track: "AdLibs" },
  { tokens: ["microphone"], track: "Microphone" },
  { tokens: ["adlibs"], track: "AdLibs" },
  { tokens: ["double"], track: "Double" },
  { tokens: ["harmony"], track: "Harmony" },
  { tokens: ["guitar"], track: "Guitar" },
  { tokens: ["drums"], track: "Drums" },
  { tokens: ["input"], track: "Microphone" },
  { tokens: ["vocal"], track: "Lead Vocal" },
  { tokens: ["bass"], track: "Bass" },
  { tokens: ["libz"], track: "AdLibs" },
  { tokens: ["mic"], track: "Microphone" },
];

// Objects that refer to the take itself. They add no track meaning.
const TAKE_OBJECT_TOKENS = ["take", "it", "that", "this", "recording"];
// Exact-only heard variants of "take" that must not relaxed-match other words.
const EXACT_TAKE_OBJECT_TOKENS = new Set(["takin", "tech"]);

export type VoiceActionKind =
  | "record"
  | "new_take"
  | "stop"
  | "keep"
  | "scrap"
  | "punch"
  | "play";

export type VoiceCommandKind =
  | "start_take"
  | "new_take"
  | "stop_take"
  | "keep_take"
  | "scrap_take"
  | "retry_take"
  | "play_take";

export type VoiceModifier =
  | { kind: "destination"; track: string }
  | { kind: "retry" }
  | { kind: "from_top" }
  | { kind: "back" };

export type VoiceCommandObject =
  | { kind: "take" }
  | { kind: "track"; track: string };

export interface VoiceCommand {
  kind: VoiceCommandKind;
  action: VoiceActionKind;
  phrase: string;
  object?: VoiceCommandObject;
  /** Destination track for record, new take, or keep. Default is Lead Vocal. */
  destinationTrack?: string;
  /** Playback filter: play the latest finished take on this track. */
  track?: string;
  modifiers: VoiceModifier[];
}

export type VoiceCommandParse =
  | { ok: true; command: VoiceCommand }
  | { ok: false; reason: "no_wake" | "invalid"; message: string };

interface ActionAlias {
  action: VoiceActionKind;
  kind: VoiceCommandKind;
  alias: string;
  words: string[];
  requiresObject?: boolean;
}

// Action aliases. The longest matching alias at the start wins. Every phrase
// that worked before is covered by an alias plus optional object/modifiers.
const ACTION_ALIASES: ActionAlias[] = (
  [
    ["record", "start_take", "record"],
    ["new_take", "new_take", "new take"],
    ["new_take", "new_take", "nu take"],
    ["stop", "stop_take", "stop"],
    ["stop", "stop_take", "stoppit"],
    ["stop", "stop_take", "finish", true],
    ["keep", "keep_take", "keep"],
    ["scrap", "scrap_take", "scrap"],
    ["punch", "retry_take", "punch"],
    ["punch", "retry_take", "punched"],
    ["punch", "retry_take", "punchin"],
    ["punch", "retry_take", "punchit"],
    ["punch", "retry_take", "retry"],
    ["punch", "retry_take", "run it back"],
    ["punch", "retry_take", "run that back"],
    ["punch", "retry_take", "one more time"],
    ["punch", "retry_take", "one more try"],
    ["punch", "retry_take", "one more"],
    ["punch", "retry_take", "1 more time"],
    ["play", "play_take", "play"],
    ["play", "play_take", "playing"],
    ["play", "play_take", "playback"],
    ["play", "play_take", "let me hear", true],
    ["play", "play_take", "let me here", true],
    ["play", "play_take", "lemme hear", true],
    ["play", "play_take", "lemme here", true],
  ] as Array<[VoiceActionKind, VoiceCommandKind, string, boolean?]>
).map(([action, kind, alias, requiresObject]) => ({
  action,
  kind,
  alias,
  words: alias.split(" "),
  requiresObject,
}));

function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

// Tokens of 4+ letters may differ by one letter from the canonical token.
// This keeps relaxed speech working, applied per slot of the grammar.
function tokenMatches(spoken: string, expected: string): boolean {
  if (spoken === expected) return true;
  if (expected.length < 4 || spoken.length < 3) return false;
  return Math.abs(spoken.length - expected.length) <= 1 && editDistance(spoken, expected) <= 1;
}

function phraseMatches(spoken: string[], canonical: string): boolean {
  const expected = canonical.split(" ");
  if (spoken.length !== expected.length) return false;
  return expected.every((token, index) => tokenMatches(spoken[index]!, token));
}

function matchAction(
  tokens: string[],
  index: number,
): { alias: ActionAlias; length: number } | null {
  let best: { alias: ActionAlias; length: number } | null = null;
  for (const alias of ACTION_ALIASES) {
    if (index + alias.words.length > tokens.length) continue;
    if (!phraseMatches(tokens.slice(index, index + alias.words.length), alias.alias)) continue;
    if (!best || alias.words.length > best.length) {
      best = { alias, length: alias.words.length };
    }
  }
  return best;
}

function matchTrack(
  tokens: string[],
  index: number,
): { track: string; length: number } | null {
  for (const entry of TRACK_ALIASES) {
    if (index + entry.tokens.length > tokens.length) continue;
    if (phraseMatches(tokens.slice(index, index + entry.tokens.length), entry.tokens.join(" "))) {
      return { track: entry.track, length: entry.tokens.length };
    }
  }
  return null;
}

function matchObject(
  tokens: string[],
  index: number,
): { object: VoiceCommandObject; length: number } | null {
  const track = matchTrack(tokens, index);
  if (track) return { object: { kind: "track", track: track.track }, length: track.length };
  const spoken = tokens[index];
  if (spoken) {
    if (EXACT_TAKE_OBJECT_TOKENS.has(spoken)) return { object: { kind: "take" }, length: 1 };
    for (const expected of TAKE_OBJECT_TOKENS) {
      if (tokenMatches(spoken, expected)) return { object: { kind: "take" }, length: 1 };
    }
  }
  return null;
}

const DETERMINERS = new Set(["the", "a", "an", "this"]);
const TRACK_LIST = VOICE_TRACKS.join(", ");

interface ParsedBody {
  command: VoiceCommand;
}

function parseBody(tokens: string[]): ParsedBody | string {
  const phrase = tokens.join(" ");
  let index = 0;

  const actionMatch = matchAction(tokens, 0);
  if (!actionMatch) {
    return `Unknown action "${tokens[0] ?? ""}". Start with record, new take, stop, keep, scrap, punch, or play.`;
  }
  const { alias, length: actionLength } = actionMatch;
  index = actionLength;

  let object: VoiceCommandObject | undefined;
  const modifiers: VoiceModifier[] = [];
  let danglingDeterminer: string | undefined;

  while (index < tokens.length) {
    const token = tokens[index]!;
    const rest = tokens.slice(index);

    // "from the top" playback modifier.
    if (rest.length >= 3 && phraseMatches(rest.slice(0, 3), "from the top")) {
      modifiers.push({ kind: "from_top" });
      index += 3;
      danglingDeterminer = undefined;
      continue;
    }

    // "on <track>" / "to <track>" destination modifier.
    if ((token === "on" || token === "to") && !danglingDeterminer) {
      let track = matchTrack(tokens, index + 1);
      let consumed = track ? 1 + track.length : 0;
      if (!track && DETERMINERS.has(tokens[index + 1] ?? "")) {
        track = matchTrack(tokens, index + 2);
        consumed = track ? 2 + track.length : 0;
      }
      if (!track) {
        return `Unknown track after "${token}". Use one of: ${TRACK_LIST}.`;
      }
      modifiers.push({ kind: "destination", track: track.track });
      index += consumed;
      continue;
    }

    // "one more time" / "one more try" retry modifier.
    if (rest.length >= 3 && phraseMatches(rest.slice(0, 3), "one more time")) {
      modifiers.push({ kind: "retry" });
      index += 3;
      danglingDeterminer = undefined;
      continue;
    }
    if (rest.length >= 3 && phraseMatches(rest.slice(0, 3), "one more try")) {
      modifiers.push({ kind: "retry" });
      index += 3;
      danglingDeterminer = undefined;
      continue;
    }

    // Single-word modifiers.
    if (tokenMatches(token, "again")) {
      modifiers.push({ kind: "retry" });
      index += 1;
      danglingDeterminer = undefined;
      continue;
    }
    if (token === "in") {
      modifiers.push({ kind: "retry" });
      index += 1;
      danglingDeterminer = undefined;
      continue;
    }
    if (tokenMatches(token, "back")) {
      modifiers.push({ kind: "back" });
      index += 1;
      danglingDeterminer = undefined;
      continue;
    }

    // Determiner only when an object follows it ("the take", "this guitar").
    if (!object && DETERMINERS.has(token)) {
      const next = matchObject(tokens, index + 1);
      if (next) {
        danglingDeterminer = token;
        index += 1;
        continue;
      }
      if (token !== "this") {
        return `Expected an object after "${token}".`;
      }
      // "this" alone can be the object ("keep this").
    }

    if (!object) {
      const matchedObject = matchObject(tokens, index);
      if (matchedObject) {
        object = matchedObject.object;
        index += matchedObject.length;
        danglingDeterminer = undefined;
        continue;
      }
    }

    return `Unknown word "${token}" after "${alias.alias}".`;
  }

  if (danglingDeterminer) {
    return `Expected an object after "${danglingDeterminer}".`;
  }
  if (alias.requiresObject && !object) {
    return `"${alias.alias}" needs an object. For example: "Helix, ${alias.alias} it".`;
  }

  const allowedTrackActions: VoiceActionKind[] = ["record", "new_take", "keep", "play"];
  const objectTrack = object?.kind === "track" ? object.track : undefined;

  if (objectTrack && !allowedTrackActions.includes(alias.action)) {
    if (alias.action === "stop") {
      return "Stop does not take a track. Say Helix, stop or Helix, stop the take.";
    }
    if (alias.action === "scrap") {
      return "Scrap leaves the clip on Microphone and does not take a track.";
    }
    return "Punch retries the latest take on Microphone; a track does not apply.";
  }

  const destinationMods = modifiers.filter(
    (modifier): modifier is Extract<VoiceModifier, { kind: "destination" }> =>
      modifier.kind === "destination",
  );
  if (destinationMods.length > 1) {
    return "Only one destination track is allowed.";
  }
  const destinationMod = destinationMods[0];
  const hasRetry = modifiers.some((modifier) => modifier.kind === "retry");
  const hasFromTop = modifiers.some((modifier) => modifier.kind === "from_top");
  const hasBack = modifiers.some((modifier) => modifier.kind === "back");

  if (destinationMod && !allowedTrackActions.includes(alias.action)) {
    if (alias.action === "stop") {
      return "Stop does not take a track destination. Say Helix, stop or Helix, stop the take.";
    }
    if (alias.action === "scrap") {
      return "Scrap leaves the clip on Microphone and does not take a track destination.";
    }
    return "Punch retries the latest take on Microphone; a track destination does not apply.";
  }
  if (hasRetry && alias.action !== "punch") {
    return `"Again" / "one more time" / "punch in" only applies to punch. It does not apply to "${alias.alias}".`;
  }
  if (hasFromTop && alias.action !== "play") {
    return `"From the top" only applies to play. It does not apply to "${alias.alias}".`;
  }
  if (hasBack && alias.action !== "play") {
    return `"Back" only applies to play. It does not apply to "${alias.alias}".`;
  }

  const modifierTrack = destinationMod?.track;
  if (objectTrack && modifierTrack && objectTrack !== modifierTrack) {
    return `Conflicting tracks: ${objectTrack} and ${modifierTrack}.`;
  }
  const selectedTrack = objectTrack ?? modifierTrack;

  const command: VoiceCommand = {
    kind: alias.kind,
    action: alias.action,
    phrase,
    modifiers,
  };
  if (object) command.object = object;

  if (
    alias.action === "record" ||
    alias.action === "new_take" ||
    alias.action === "keep"
  ) {
    if (selectedTrack) {
      if (selectedTrack === "Microphone") {
        return "Microphone is always the take recording track. Pick another track as the destination.";
      }
      command.destinationTrack = selectedTrack;
    }
  }
  if (alias.action === "play" && selectedTrack) {
    command.track = selectedTrack;
  }

  return { command };
}

/**
 * Parses a spoken or typed Helix command from the grammar
 *   Helix, <action> [<object>] [<modifier> ...]
 * and returns the reason when the sentence is refused.
 */
export function parseVoiceCommandDetailed(text: string): VoiceCommandParse {
  const normalized = normalizeSpeech(text);
  if (!normalized) {
    return { ok: false, reason: "no_wake", message: "No Helix wake command found." };
  }
  const tokens = normalized.split(" ");
  let index = 0;
  while (index < MAX_LEADING_FILLERS && LEADING_FILLERS.has(tokens[index]!)) index += 1;
  if (tokens[index] !== VOICE_WAKE_PREFIX.toLowerCase()) {
    return { ok: false, reason: "no_wake", message: "No Helix wake command found." };
  }
  const body = tokens.slice(index + 1);
  if (body.length === 0) {
    return {
      ok: false,
      reason: "invalid",
      message: 'Say "Helix" then an action: record, new take, stop, keep, scrap, punch, or play.',
    };
  }
  const parsed = parseBody(body);
  if (typeof parsed === "string") {
    return { ok: false, reason: "invalid", message: `Helix command refused: ${parsed}` };
  }
  return { ok: true, command: parsed.command };
}

/**
 * Parses a spoken or typed Helix command. Only accepted grammar commands are
 * returned; anything else returns null so it is not sent to Pro Tools.
 */
export function parseVoiceCommand(text: string): VoiceCommand | null {
  const parsed = parseVoiceCommandDetailed(text);
  return parsed.ok ? parsed.command : null;
}
