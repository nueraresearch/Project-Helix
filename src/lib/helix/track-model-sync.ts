export interface TrackLike {
  name: string;
  format?: string | null;
}

export interface TrackMismatch {
  mismatch: boolean;
  message: string;
}

function formatLabel(format: string | null | undefined): "mono" | "stereo" | undefined {
  const value = (format ?? "").trim().toLowerCase();
  if (value === "mono" || value === "tf_mono") return "mono";
  if (value === "stereo" || value === "tf_stereo") return "stereo";
  return undefined;
}

/**
 * Compares the Helix session model against the Pro Tools track list.
 * Reports missing tracks, extra tracks, wrong order, and wrong format.
 * Returns mismatch false and an empty message when both lists match.
 */
export function compareTrackModels(
  model: readonly TrackLike[],
  proTools: readonly TrackLike[],
): TrackMismatch {
  const modelNames = model.map((track) => track.name);
  const proToolsNames = proTools.map((track) => track.name);
  const modelSet = new Set(modelNames);
  const proToolsSet = new Set(proToolsNames);

  const missing = modelNames.filter((name) => !proToolsSet.has(name));
  const extra = proToolsNames.filter((name) => !modelSet.has(name));
  const commonModel = modelNames.filter((name) => proToolsSet.has(name));
  const commonProTools = proToolsNames.filter((name) => modelSet.has(name));
  const orderDiffers = commonModel.join("\u0000") !== commonProTools.join("\u0000");

  const differences: string[] = [];
  if (missing.length) differences.push(`missing in Pro Tools: ${missing.join(", ")}`);
  if (extra.length) differences.push(`extra in Pro Tools: ${extra.join(", ")}`);
  if (orderDiffers) {
    differences.push(
      `wrong order: Helix has ${commonModel.join(", ")}; Pro Tools has ${commonProTools.join(", ")}`,
    );
  }

  const modelByName = new Map(model.map((track) => [track.name, track]));
  const proToolsByName = new Map(proTools.map((track) => [track.name, track]));
  const formatDifferences: string[] = [];
  for (const name of commonModel) {
    const expected = formatLabel(modelByName.get(name)?.format);
    const actual = formatLabel(proToolsByName.get(name)?.format);
    if (expected && actual && expected !== actual) {
      formatDifferences.push(`${name} is ${expected} in Helix but ${actual} in Pro Tools`);
    } else if (expected && !actual) {
      formatDifferences.push(`${name} is ${expected} in Helix but Pro Tools format is unknown`);
    }
  }
  if (formatDifferences.length) {
    differences.push(`wrong format: ${formatDifferences.join("; ")}`);
  }

  if (!differences.length) {
    return { mismatch: false, message: "Pro Tools track list matches the Helix session model." };
  }
  return {
    mismatch: true,
    message: `Pro Tools track list differs from the Helix session model: ${differences.join("; ")}.`,
  };
}
