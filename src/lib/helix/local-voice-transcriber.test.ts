import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalCommandTranscriber } from "./local-voice-transcriber.server.ts";
import type { PcmAudioChunk } from "./voice.ts";

function pcmChunk(): PcmAudioChunk {
  const data = new Uint8Array(320);
  const view = new DataView(data.buffer);
  for (let index = 0; index < 16; index += 1) view.setInt16(index * 2, 1000, true);
  return { data, sampleRate: 16_000, channels: 1, timestamp: Date.now() };
}

test("local transcriber passes the WAV on stdin and returns the final text", async () => {
  const script =
    "let s='';process.stdin.on('data',(d)=>{s+=d.toString('latin1');});" +
    "process.stdin.on('end',()=>{process.stdout.write(s.slice(0,4)==='RIFF'?'Helix, record take':'bad wav');});";
  const transcriber = createLocalCommandTranscriber({
    command: process.execPath,
    args: ["-e", script],
    timeoutMs: 5_000,
  });
  const transcript = await transcriber.transcribe(pcmChunk(), "continuous");
  assert.equal(transcript?.text, "Helix, record take");
  assert.equal(transcript?.final, true);
});

test("local transcriber posts the WAV to a whisper-server endpoint and returns its final text", async () => {
  let received = "";
  let contentType = "";
  const server = createServer((req, res) => {
    contentType = req.headers["content-type"] ?? "";
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received = Buffer.concat(chunks).toString("latin1");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: " Helix, punch it.\n" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const transcriber = createLocalCommandTranscriber({
    endpoint: `http://127.0.0.1:${address.port}/inference`,
    timeoutMs: 5_000,
  });
  try {
    const transcript = await transcriber.transcribe(pcmChunk(), "continuous");
    assert.equal(transcript?.text, "Helix, punch it.");
    assert.equal(transcript?.final, true);
    assert.match(contentType, /multipart\/form-data/);
    assert.match(received, /RIFF/);
    assert.match(received, /filename="utterance.wav"/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("local transcriber timeout kills the child and its grandchild", async () => {
  const dir = mkdtempSync(join(tmpdir(), "helix-voice-test-"));
  const pidFile = join(dir, "grandchild.pid");
  const script =
    "const {spawn}=require('node:child_process');const fs=require('node:fs');" +
    "const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});" +
    `fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000);`;
  const transcriber = createLocalCommandTranscriber({
    command: process.execPath,
    args: ["-e", script],
    timeoutMs: 600,
  });
  try {
    await assert.rejects(
      () => transcriber.transcribe(pcmChunk(), "continuous"),
      /Local transcription timed out/,
    );
    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    let alive = true;
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, "the grandchild recognizer process must be dead after a timeout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
