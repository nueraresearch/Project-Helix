export const VOICE_WAKE_PREFIX = "Helix";

export type VoiceCommand =
  | { kind: "start_take"; phrase: string }
  | { kind: "new_take"; phrase: string }
  | { kind: "stop_take"; phrase: string };

function normalizeSpeech(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Parses a spoken or typed Helix command. The wake prefix "Helix" is required.
 * Only the exact command phrases after the prefix are accepted; anything else
 * returns null so the text is not sent to Pro Tools.
 */
export function parseVoiceCommand(text: string): VoiceCommand | null {
  const normalized = normalizeSpeech(text);
  if (!normalized) return null;
  const [first, ...rest] = normalized.split(" ");
  if (first !== VOICE_WAKE_PREFIX.toLowerCase()) return null;
  const phrase = rest.join(" ");
  if (!phrase) return null;
  if (phrase === "record take" || phrase === "record") {
    return { kind: "start_take", phrase };
  }
  if (phrase === "new take") {
    return { kind: "new_take", phrase };
  }
  if (
    phrase === "stop" ||
    phrase === "stop take" ||
    phrase === "stop recording" ||
    phrase === "finish take"
  ) {
    return { kind: "stop_take", phrase };
  }
  return null;
}
