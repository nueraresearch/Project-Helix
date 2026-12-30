import test from "node:test";
import assert from "node:assert/strict";
import { compareTrackModels } from "./track-model-sync.ts";

const model = [
  { name: "Microphone", format: "mono" },
  { name: "Lead Vocal", format: "mono" },
  { name: "Double", format: "mono" },
  { name: "AdLibs", format: "stereo" },
  { name: "Harmony", format: "mono" },
  { name: "Instrumental", format: "stereo" },
];

const proTools = [
  { name: "Microphone", format: "TF_Mono" },
  { name: "Lead Vocal", format: "TF_Mono" },
  { name: "Double", format: "TF_Mono" },
  { name: "AdLibs", format: "TF_Stereo" },
  { name: "Harmony", format: "TF_Mono" },
  { name: "Instrumental", format: "TF_Stereo" },
];

test("track compare matches when names, order, and formats agree", () => {
  assert.deepEqual(compareTrackModels(model, proTools), { mismatch: false, message: "" });
  assert.deepEqual(compareTrackModels([], []), { mismatch: false, message: "" });
});

test("track compare reports a missing track", () => {
  const result = compareTrackModels(model, proTools.filter((track) => track.name !== "Harmony"));
  assert.equal(result.mismatch, true);
  assert.match(result.message, /missing in Pro Tools: Harmony/);
});

test("track compare reports an extra track", () => {
  const result = compareTrackModels(model, [...proTools, { name: "Guitar", format: "TF_Mono" }]);
  assert.equal(result.mismatch, true);
  assert.match(result.message, /extra in Pro Tools: Guitar/);
});

test("track compare reports a wrong order", () => {
  const reordered = [...proTools];
  [reordered[3], reordered[4]] = [reordered[4]!, reordered[3]!];
  const result = compareTrackModels(model, reordered);
  assert.equal(result.mismatch, true);
  assert.match(result.message, /wrong order:/);
  assert.match(result.message, /Helix has Microphone, Lead Vocal, Double, AdLibs, Harmony, Instrumental/);
  assert.match(result.message, /Pro Tools has Microphone, Lead Vocal, Double, Harmony, AdLibs, Instrumental/);
});

test("track compare reports a wrong format", () => {
  const wrongFormat = proTools.map((track) =>
    track.name === "Instrumental" ? { ...track, format: "TF_Mono" } : track,
  );
  const result = compareTrackModels(model, wrongFormat);
  assert.equal(result.mismatch, true);
  assert.match(result.message, /wrong format: Instrumental is stereo in Helix but mono in Pro Tools/);
});

test("track compare lists all differences in one message", () => {
  const changed = [
    { name: "Lead Vocal", format: "TF_Mono" },
    { name: "Microphone", format: "TF_Stereo" },
    { name: "Double", format: "TF_Mono" },
    { name: "AdLibs", format: "TF_Stereo" },
    { name: "Instrumental", format: "TF_Stereo" },
    { name: "Scratch", format: "TF_Mono" },
  ];
  const result = compareTrackModels(model, changed);
  assert.equal(result.mismatch, true);
  assert.match(result.message, /missing in Pro Tools: Harmony/);
  assert.match(result.message, /extra in Pro Tools: Scratch/);
  assert.match(result.message, /wrong order:/);
  assert.match(result.message, /Microphone is mono in Helix but stereo in Pro Tools/);
  assert.match(result.message, /^Pro Tools track list differs from the Helix session model:/);
  assert.match(result.message, /\.$/);
});
