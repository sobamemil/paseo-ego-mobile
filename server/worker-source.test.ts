import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep, spawnFakeWorker, waitFor, type WorkerEvent } from "./worker-harness";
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
  try { execFileSync(process.execPath, ["--check", file]); } finally { rmSync(dir, { recursive: true }); }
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
    assert.deepEqual(mobile.body, { ok: true, preset: "mobile" });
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
    assert.deepEqual(desktop.body, { ok: true, preset: "desktop" });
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

test("/input/tap dispatches ordered clicks and inspects nested shadow focus without reading field values", async t => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());
  const cases = [
    [true, "password", "PIN"], [true, "email", "a".repeat(60)], [true, "text", null],
    [false, "text", null], [true, "text", null], [true, "text", null],
    [false, "text", null], [false, "text", null],
  ] as const;
  for (const [x, [editable, inputType, placeholder]] of cases.entries()) {
    const clickCount = x === 0 ? 2 : 1;
    const response = await worker.request("POST", "/input/tap", {
      spaceId: 1, targetId: "t1", x, y: 17, clickCount,
    });
    assert.deepEqual(response, {
      status: 200, body: { ok: true, focusedInput: { editable, inputType, placeholder } },
    });
    const calls = worker.calls().slice(-3);
    assert.equal(calls.pop()?.method, "Runtime.evaluate");
    assert.deepEqual(calls, ["mousePressed", "mouseReleased"].map((type, j) => ({
      method: "Input.dispatchMouseEvent", sessionId: "sess-1",
      params: { type, x, y: 17, button: "left", buttons: 1 - j, clickCount },
    })));
  }
  const count = worker.count("Input.dispatchMouseEvent");
  const tap = { spaceId: 1, targetId: "t1", x: 0, y: 17, clickCount: 1 };
  for (const invalid of [{ x: null }, { clickCount: 3 }, { targetId: "" }]) {
    assert.equal((await worker.request("POST", "/input/tap", { ...tap, ...invalid })).status, 400);
  }
  assert.equal((await worker.request("POST", "/input/tap", { ...tap, targetId: "missing" })).status, 404);
  assert.equal(worker.count("Input.dispatchMouseEvent"), count);
});

test("a dialog opened during a tap can be dismissed before the click finishes", { timeout: 5000 }, async t => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());
  await waitFor(() => events.some(event => event.type === "state"));
  const target = { spaceId: 1, targetId: "t1" };
  const tapped = worker.request("POST", "/input/tap", { ...target, x: 99, y: 10, clickCount: 1 });
  await waitFor(() => events.some(event => !!event.dialog));
  const result = await worker.request("POST", "/cdp", {
    ...target, method: "Page.handleJavaScriptDialog", params: { accept: false },
  });
  assert.equal(result.status, 200);
  assert.equal((await tapped).status, 200);
  await waitFor(() => events.filter(event => event.type === "state").at(-1)?.dialog === null);
});

test("POST /input/focus returns focusedInput and rejects invalid or unknown targets", async t => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // Move focus into the password field via tap first, then probe focus independently.
  const tapped = await worker.request("POST", "/input/tap", {
    spaceId: 1, targetId: "t1", x: 0, y: 17, clickCount: 1,
  });
  assert.equal(tapped.status, 200);

  const focused = await worker.request("POST", "/input/focus", { spaceId: 1, targetId: "t1" });
  assert.deepEqual(focused, {
    status: 200,
    body: { ok: true, focusedInput: { editable: true, inputType: "password", placeholder: "PIN" } },
  });

  for (const invalid of [{ spaceId: -1, targetId: "t1" }, { spaceId: 1, targetId: "" }, { spaceId: "x", targetId: "t1" }]) {
    assert.equal((await worker.request("POST", "/input/focus", invalid)).status, 400);
  }
  assert.equal((await worker.request("POST", "/input/focus", { spaceId: 1, targetId: "missing" })).status, 404);
});

test("mid-attach SSE disconnect cancels cleanly without leaking settleTimer or active screencast", async t => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.hold("Page.startScreencast");
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  await waitFor(() => worker.count("Page.startScreencast") === 1, 5000, "Page.startScreencast in flight");

  // Disconnect while Page.startScreencast is still pending, then let CDP resolve.
  sse.close();
  await sleep(50);
  await worker.release("Page.startScreencast");

  await waitFor(() => worker.count("Target.detachFromTarget") === 1, 5000, "detach after mid-attach cancel");
  assert.ok(worker.count("Page.stopScreencast") >= 1, "active screencast is stopped on cancel");

  // Wait past SETTLE_FIRST_MS + SETTLE_TICK_MS to verify settleTimer never fires.
  await sleep(450);
  assert.equal(worker.count("Page.captureScreenshot"), 0, "no leaked settleTimer capture");
  assert.equal(events.length, 0, "no events emitted after cancel");

  // A subsequent stream on the same target still attaches and receives frames cleanly.
  const freshEvents: WorkerEvent[] = [];
  const sse2 = worker.openSse("spaceId=1&targetId=t1", freshEvents);
  t.after(() => sse2.close());
  await waitFor(() => freshEvents.some((event) => event.type === "frame"), 5000, "fresh stream frame");
});
