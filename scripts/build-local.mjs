#!/usr/bin/env node
/**
 * Build the Agent app for the local Helix host. Uses Nitro's node-server
 * preset so `.output/server/index.mjs` is a standalone loopback server that
 * the host can run behind its own origin.
 */
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function run(args, env) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(["scripts/with-app-env.mjs", "node", "node_modules/vite/bin/vite.js", "build"], {
  NITRO_PRESET: "node-server",
});
run(["scripts/migrate.mjs"], {});
