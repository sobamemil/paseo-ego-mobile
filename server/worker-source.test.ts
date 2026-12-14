import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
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

// --- Behavioral harness -----------------------------------------------------
//
// The generated worker runs inside "ego-browser nodejs" with a globalThis.ego
// API. These tests spawn the real script under plain node with a fake ego and
// drive its loopback HTTP/SSE surface, so frame dimensions, settle timing and
// emulation state are verified end to end rather than by regex alone.

interface WorkerEvent {
  type: string;
  sequence?: number;
  width?: number;
  height?: number;
  dataBase64?: string;
  emulation?: string | null;
  [key: string]: unknown;
}

interface CdpCall {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string | null;
}

interface FakeWorker {
  child: ChildProcess;
  dir: string;
  token: string;
  base: string;
  calls(): CdpCall[];
  count(method: string): number;
  emitFrame(data: string, metadata?: Record<string, unknown>): void;
  request(method: "GET" | "POST", path: string): Promise<{ status: number; body: any }>;
  openSse(query: string, events: WorkerEvent[]): { close(): void };
  dispose(): void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  message = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + message);
    await sleep(25);
  }
}

function fakeEgoPreamble(configPath: string, workerPath: string, callsPath: string): string {
  return `
import { appendFileSync } from "node:fs";
const callsPath = ${JSON.stringify(callsPath)};
let shot = 0;
globalThis.ego = {
  async useTaskSpace() {},
  async listTabs() {
    return { tabs: [{ targetId: "t1", title: "Tab", url: "https://example.test/", active: true }] };
  },
  async listTaskSpaces() {
    return { taskSpaces: [{ id: 1, name: "space", ownership: "agent" }] };
  },
  async getBrowserVersion() { return { currentVersion: "0.6.5" }; },
  async createTaskSpace(name) { return { id: 2, name: String(name) }; },
  async createTab(url) { return { targetId: "t2", url: url || "" }; },
  async closeTaskSpace() { return {}; },
  async setAgentTaskState() {},
  sendCDPMessage(spaceId, json) {
    const msg = JSON.parse(json);
    appendFileSync(callsPath, JSON.stringify({
      method: msg.method, params: msg.params || {}, sessionId: msg.sessionId ?? null,
    }) + "\\n");
    queueMicrotask(() => {
      let result = {};
      if (msg.method === "Target.attachToTarget") result = { sessionId: "sess-1" };
      else if (msg.method === "Page.getLayoutMetrics") {
        result = {
          cssLayoutViewport: { clientWidth: 800, clientHeight: 600 },
          layoutViewport: { clientWidth: 800, clientHeight: 600 },
        };
      } else if (msg.method === "Page.captureScreenshot") {
        // Deliberately NO metadata: this is the root-cause payload shape.
        result = { data: "SHOT" + (++shot) };
      } else if (msg.method === "Runtime.evaluate") {
        result = { result: { value: JSON.stringify({ href: "https://example.test/", title: "Tab" }) } };
      } else if (msg.method === "Page.getNavigationHistory") {
        result = { currentIndex: 0, entries: [{}, {}] };
      }
      globalThis.ego.onCDPMessage({ id: msg.id, result });
    });
  },
};
globalThis.__EGO_MOBILE_CONFIG = ${JSON.stringify(configPath)};
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += String(chunk);
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.cmd === "frame") {
      globalThis.ego.onCDPMessage({
        sessionId: "sess-1",
        method: "Page.screencastFrame",
        params: {
          data: cmd.data,
          sessionId: "sess-1",
          metadata: cmd.metadata || { mimeType: "image/webp", deviceWidth: 0, deviceHeight: 0 },
        },
      });
    }
  }
});
await import(${JSON.stringify("file://" + workerPath)});
`;
}

async function spawnFakeWorker(): Promise<FakeWorker> {
  const dir = mkdtempSync(join(tmpdir(), "ego-worker-behavior-"));
  const workerPath = join(dir, "worker.mjs");
  const configPath = join(dir, "config.json");
  const readyPath = join(dir, "ready.json");
  const callsPath = join(dir, "calls.log");
  const token = "test-token";
  writeFileSync(workerPath, script);
  writeFileSync(configPath, JSON.stringify({
    token, host: "127.0.0.1", readyPath, parentPid: 0, idleTimeoutMs: 90_000,
  }));
  const preamble = fakeEgoPreamble(configPath, workerPath, callsPath);
  const child = spawn(process.execPath, ["--input-type=module", "-e", preamble], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const exit = new Promise<never>((_, reject) => {
    child.on("exit", (code) => reject(new Error("worker exited early (" + code + "): " + stderr)));
  });
  exit.catch(() => {}); // handled here if it fires after the race below
  await Promise.race([
    (async () => {
      const deadline = Date.now() + 10_000;
      while (!existsSync(readyPath)) {
        if (Date.now() > deadline) throw new Error("worker ready timeout: " + stderr);
        await sleep(25);
      }
    })(),
    exit,
  ]);
  const info = JSON.parse(readFileSync(readyPath, "utf8")) as { port: number };
  const base = "http://127.0.0.1:" + info.port;

  const calls = (): CdpCall[] => readFileSync(callsPath, "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as CdpCall);

  return {
    child, dir, token, base, calls,
    count(method: string) {
      return calls().filter((call) => call.method === method).length;
    },
    emitFrame(data: string, metadata?: Record<string, unknown>) {
      child.stdin!.write(JSON.stringify({ cmd: "frame", data, metadata }) + "\n");
    },
    async request(method, path) {
      const response = await fetch(base + path, {
        method,
        headers: { Authorization: "Bearer " + token },
      });
      const text = await response.text();
      let body: unknown = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = text; }
      return { status: response.status, body };
    },
    openSse(query: string, events: WorkerEvent[]) {
      const controller = new AbortController();
      void (async () => {
        try {
          const response = await fetch(base + "/events?" + query, {
            headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" },
            signal: controller.signal,
          });
          if (!response.body) return;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
              const part = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              for (const line of part.split("\n")) {
                if (line.startsWith("data: ")) {
                  try { events.push(JSON.parse(line.slice(6)) as WorkerEvent); } catch { /* partial */ }
                }
              }
              boundary = buffer.indexOf("\n\n");
            }
          }
        } catch { /* aborted */ }
      })();
      return { close: () => controller.abort() };
    },
    dispose() {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("settle capture preserves viewport dimensions and never spams on static pages", async () => {
  const worker = await spawnFakeWorker();
  try {
    const events: WorkerEvent[] = [];
    const sse = worker.openSse("spaceId=1&targetId=t1", events);
    // captureScreenshot returns no metadata; the worker must recover the real
    // CSS viewport via Page.getLayoutMetrics instead of emitting 0 x 0 frames.
    await waitFor(() => events.some((event) => event.type === "frame"), 5000, "first settle frame");
    const first = events.find((event) => event.type === "frame")!;
    assert.equal(first.width, 800);
    assert.equal(first.height, 600);
    assert.equal(first.dataBase64, "SHOT1");

    // A static page must not produce repeated settle captures: the old code
    // fired one every SETTLE_TICK_MS forever, wiping frame.width/height.
    const capturesAfterFirst = worker.count("Page.captureScreenshot");
    assert.equal(capturesAfterFirst, 1);
    await sleep(900);
    assert.equal(worker.count("Page.captureScreenshot"), 1, "no settle capture spam");
    assert.equal(events.filter((event) => event.type === "frame").length, 1);
    sse.close();
  } finally {
    worker.dispose();
  }
});

test("screencast frames keep dimensions and settle once after activity", async () => {
  const worker = await spawnFakeWorker();
  try {
    const events: WorkerEvent[] = [];
    const sse = worker.openSse("spaceId=1&targetId=t1", events);
    await waitFor(() => events.some((event) => event.type === "frame"), 5000, "first settle frame");
    await sleep(500); // let the initial settle window pass cleanly

    // A metadata-carrying screencast frame updates the remembered size.
    worker.emitFrame("LIVE1", { mimeType: "image/webp", deviceWidth: 640, deviceHeight: 480 });
    await waitFor(() => events.some((event) => event.type === "frame" && event.dataBase64 === "LIVE1"),
      5000, "live frame");
    const live = events.find((event) => event.dataBase64 === "LIVE1")!;
    assert.equal(live.width, 640);
    assert.equal(live.height, 480);

    // After activity settles, exactly one crisp capture fires, reusing the
    // remembered viewport instead of re-querying or emitting zeros.
    await waitFor(() => worker.count("Page.captureScreenshot") >= 2, 5000, "post-activity settle capture");
    await sleep(600);
    assert.equal(worker.count("Page.captureScreenshot"), 2, "settle capture fires only once per activity");
    const settle = events.filter((event) => event.type === "frame" && event.dataBase64?.startsWith("SHOT"));
    assert.ok(settle.length >= 1);
    const last = settle[settle.length - 1];
    assert.equal(last.width, 640);
    assert.equal(last.height, 480);
    sse.close();
  } finally {
    worker.dispose();
  }
});

test("/emulation syncs stream state and clears the whole space without targetId", async () => {
  const worker = await spawnFakeWorker();
  try {
    const events: WorkerEvent[] = [];
    const sse = worker.openSse("spaceId=1&targetId=t1", events);
    await waitFor(() => events.some((event) => event.type === "frame"), 5000, "first settle frame");

    // Mobile preset updates the live stream's emulation and viewport size.
    const mobile = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=mobile");
    assert.equal(mobile.status, 200);
    assert.equal(mobile.body.ok, true);
    assert.equal(mobile.body.preset, "mobile");
    await waitFor(() => worker.count("Emulation.setDeviceMetricsOverride") === 1, 5000, "mobile override");
    await waitFor(
      () => events.some((event) => event.type === "state" && event.emulation === "mobile"),
      5000, "mobile state event",
    );
    await waitFor(
      () => events.some((event) => event.type === "frame" && event.width === 390 && event.height === 844),
      5000, "mobile-sized frame",
    );

    // Desktop preset resets remembered dimensions so the next capture
    // re-reads the real CSS viewport via Page.getLayoutMetrics.
    const layoutBefore = worker.count("Page.getLayoutMetrics");
    const desktop = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=desktop");
    assert.equal(desktop.status, 200);
    assert.equal(desktop.body.preset, "desktop");
    await waitFor(() => worker.count("Emulation.clearDeviceMetricsOverride") === 1, 5000, "desktop clear");
    await waitFor(
      () => events.some((event) => event.type === "state" && event.emulation === "desktop"),
      5000, "desktop state event",
    );
    await waitFor(() => worker.count("Page.getLayoutMetrics") > layoutBefore, 5000, "viewport re-read");
    await waitFor(
      () => events.some((event) => event.type === "frame" && event.width === 800 && event.height === 600),
      5000, "desktop-sized frame",
    );

    // Space-wide desktop clear without targetId succeeds like controller.clearEmulation.
    const cleared = await worker.request("GET", "/emulation?spaceId=1&preset=desktop");
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.body, { ok: true, preset: "desktop" });

    // A non-desktop preset without targetId is still a bad request.
    const bad = await worker.request("GET", "/emulation?spaceId=1&preset=mobile");
    assert.equal(bad.status, 400);
    sse.close();
  } finally {
    worker.dispose();
  }
});