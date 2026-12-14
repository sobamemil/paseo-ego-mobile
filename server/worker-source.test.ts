import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerScript, WORKER_SCRIPT_VERSION } from "./worker-source";

const script = buildWorkerScript();

test("worker script is versioned and non-empty", () => {
  assert.ok(WORKER_SCRIPT_VERSION >= 1);
  assert.ok(script.length > 1000);
});

test("worker script is syntactically valid ESM", () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-worker-"));
  const file = join(dir, "worker.mjs");
  writeFileSync(file, script);
  // Throws on syntax errors.
  execFileSync(process.execPath, ["--check", file]);
});

test("worker keeps the HTTP server alive past idle gaps", () => {
  assert.match(script, /keepAliveTimeout\s*=\s*120_?000/);
});

test("worker exposes ping, shutdown and heartbeat endpoints", () => {
  assert.match(script, /\/ping/);
  assert.match(script, /\/shutdown/);
  assert.match(script, /\/heartbeat/);
  assert.match(script, /process\.exit\(0\)/);
});

test("worker watchdog checks the parent pid and idle timeout", () => {
  assert.match(script, /parentPid/);
  assert.match(script, /process\.kill\(/);
  assert.match(script, /idleTimeoutMs/);
});

test("worker acks every screencast frame immediately", () => {
  assert.match(script, /Page\.screencastFrame/);
  assert.match(script, /Page\.screencastFrameAck/);
  // The ack must happen inside the frame handler, before pushing downstream.
  const frameIndex = script.indexOf("Page.screencastFrame");
  const ackIndex = script.indexOf("Page.screencastFrameAck", frameIndex);
  assert.ok(frameIndex >= 0 && ackIndex > frameIndex);
});

test("worker binds loopback only and writes an atomic ready file", () => {
  assert.match(script, /127\.0\.0\.1/);
  assert.match(script, /rename/);
  assert.match(script, /readyPath|ready/);
});

test("worker never logs typed text or page content", () => {
  // No console logging of request bodies or CDP payloads.
  assert.equal(/console\.log\([^)]*(text|url|body|params)/u.test(script), false);
});

test("worker validates boundaries, preserves original ownership, and handles SSE backpressure", () => {
  assert.match(script, /parseSpaceId/);
  assert.match(script, /parseTargetId/);
  assert.match(script, /originalOwnerships/);
  assert.match(script, /activeEmulations/);
  assert.match(script, /clearSpaceEmulationsUnlocked/);
  assert.match(script, /res\.on\("drain"/);
});

test("worker passes optional string profileId to createTaskSpace and reads result.id ?? result.spaceId", () => {
  assert.equal(/\{\s*profileId\s*:/.test(script), false);
  assert.match(script, /ego\.createTaskSpace\(name,\s*profileId\)/);
  assert.match(script, /ego\.createTaskSpace\(name\)/);
  assert.match(script, /result\.id\s*\?\?\s*result\.spaceId/);
});