import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep, spawnFakeWorker, waitFor, type WorkerEvent } from "./worker-harness";
import { buildWorkerScript, WORKER_SCRIPT_VERSION } from "../server/worker-source";

const script = buildWorkerScript();

test("worker script is versioned and non-empty", () => {
  assert.equal(WORKER_SCRIPT_VERSION, 11);
  assert.ok(script.length > 1000);
  // Stream settle uses event-driven one-shot setTimeout, never permanent setInterval polling.
  assert.equal(/settleTimer\s*=\s*setInterval/.test(script), false);
  assert.match(script, /scheduleSettle/);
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

    // Mobile preset updates the live stream's emulation and viewport size at 3x Retina DPR.
    const mobile = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=mobile");
    assert.equal(mobile.status, 200);
    assert.deepEqual(mobile.body, { ok: true, preset: "mobile" });
    await waitFor(() => worker.count("Emulation.setDeviceMetricsOverride") === 1, 5000, "mobile override");
    const overrideCall = worker.calls().find((call) => call.method === "Emulation.setDeviceMetricsOverride");
    assert.equal(overrideCall?.params?.deviceScaleFactor, 3);
    assert.equal(overrideCall?.params?.mobile, true);
    await waitFor(
      () => events.some((event) => event.type === "state" && event.emulation === "mobile"),
      5000, "mobile state event",
    );
    await waitFor(
      () => events.some((event) => event.type === "frame" && event.width === 390 && event.height === 660),
      5000, "mobile-sized frame",
    );

    // Custom dynamic mobile dimensions are honored and clamped cleanly.
    const sized = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=mobile&width=393&height=610");
    assert.equal(sized.status, 200);
    assert.deepEqual(sized.body, { ok: true, preset: "mobile" });
    await waitFor(
      () => events.some((event) => event.type === "frame" && event.width === 393 && event.height === 610),
      5000, "custom mobile-sized frame",
    );
    const clamped = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=mobile&width=120&height=5000");
    assert.equal(clamped.status, 200);
    await waitFor(
      () => events.some((event) => event.type === "frame" && event.width === 320 && event.height === 2400),
      5000, "clamped mobile-sized frame",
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
    const calls = worker.calls().slice(-4);
    assert.equal(calls.pop()?.method, "Target.detachFromTarget", "ephemeral tap session is detached cleanly");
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

  // Wait past SETTLE_FIRST_MS to verify one-shot settleTimer never fires after cancel.
  await sleep(350);
  assert.equal(worker.count("Page.captureScreenshot"), 0, "no leaked settleTimer capture");
  assert.equal(events.length, 0, "no events emitted after cancel");

  // A subsequent stream on the same target still attaches and receives frames cleanly.
  const freshEvents: WorkerEvent[] = [];
  const sse2 = worker.openSse("spaceId=1&targetId=t1", freshEvents);
  t.after(() => sse2.close());
  await waitFor(() => freshEvents.some((event) => event.type === "frame"), 5000, "fresh stream frame");
});

test("form inspect selects HN primary login form only, never leaks values or cookies, and submits safely", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("hn-login");
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());

  await waitFor(
    () => events.some((event) => event.type === "state" && Boolean(event.form)),
    5000, "state event with HN form",
  );
  const inspected = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(inspected.status, 200);
  const serialized = JSON.stringify(inspected.body);
  assert.equal(serialized.includes("SECRET_PREFILLED_USER"), false, "never leaks input value");
  assert.equal(serialized.includes("SECRET_COOKIE"), false, "never leaks cookies");

  const body = inspected.body as {
    form: {
      signature: string;
      isAuthForm: boolean;
      submitLabel: string | null;
      hasOAuthOrCaptcha: boolean;
      fields: Array<{ id: string; kind: string; label: string; hasValue: boolean }>;
    } | null;
  };
  assert.ok(body.form);
  assert.equal(body.form.isAuthForm, true);
  assert.equal(body.form.submitLabel, "login");
  assert.equal(body.form.fields.length, 2, "must not merge Login and Create Account forms");
  assert.equal(body.form.fields[0].id, "ego-field-0");
  assert.equal(body.form.fields[0].kind, "username");
  assert.equal(body.form.fields[0].label, "username");
  assert.equal(body.form.fields[0].hasValue, true);
  assert.equal(body.form.fields[1].id, "ego-field-1");
  assert.equal(body.form.fields[1].kind, "password");
  assert.equal(body.form.fields[1].label, "password");
  assert.equal(body.form.fields[1].hasValue, false);

  // Stale signature must be rejected without touching the form.
  const stale = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: "f1:stale-sig",
    values: [{ id: "ego-field-1", value: "top-secret-pw" }],
    submit: true,
  });
  assert.equal(stale.status, 200);
  const staleBody = stale.body as { ok: boolean; submitted: boolean; reason?: string };
  assert.equal(staleBody.ok, false);
  assert.equal(staleBody.submitted, false);
  assert.equal(staleBody.reason, "form_changed");
  assert.equal(await worker.readSubmitted(), null);

  // Matching signature fills inputs, dispatches input/change events, clicks login, and returns updated page.
  const submitted = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: body.form.signature,
    values: [
      { id: "ego-field-0", value: "alice" },
      { id: "ego-field-1", value: "my-secret-pass" },
    ],
    submit: true,
  });
  assert.equal(submitted.status, 200);
  const submittedSerialized = JSON.stringify(submitted.body);
  assert.equal(submittedSerialized.includes("my-secret-pass"), false, "response never echoes password");
  const submittedBody = submitted.body as {
    ok: boolean; submitted: boolean; form: unknown; url: string;
  };
  assert.equal(submittedBody.ok, true);
  assert.equal(submittedBody.submitted, true);
  assert.equal(submittedBody.form, null);
  assert.equal(submittedBody.url, "https://news.ycombinator.com/news");

  const captured = await worker.readSubmitted() as {
    form: string; acct: string; pw: string; acctEvents: string[]; pwEvents: string[];
  };
  assert.equal(captured.form, "login");
  assert.equal(captured.acct, "alice");
  assert.equal(captured.pw, "my-secret-pass");
  assert.ok(captured.acctEvents.includes("input"));
  assert.ok(captured.acctEvents.includes("change"));
  assert.ok(captured.pwEvents.includes("input"));
  assert.ok(captured.pwEvents.includes("change"));
});

test("form inspect walks shadowRoot, filters hidden fields, detects OTP and OAuth/CAPTCHA, and marks search non-auth", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("shadow-oauth-otp");
  const otpResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(otpResp.status, 200);
  const otpSerialized = JSON.stringify(otpResp.body);
  assert.equal(otpSerialized.includes("999888"), false, "never leaks OTP value");
  assert.equal(otpSerialized.includes("CSRF_SECRET_TOKEN"), false, "never leaks hidden token");
  assert.equal(otpSerialized.includes("HIDDEN_SECRET"), false, "never leaks display:none input");

  const otpForm = (otpResp.body as {
    form: {
      signature: string;
      isAuthForm: boolean;
      hasOAuthOrCaptcha: boolean;
      submitLabel: string | null;
      fields: Array<{ id: string; kind: string; label: string; hasValue: boolean; inputMode?: string }>;
    } | null;
  }).form;
  assert.ok(otpForm);
  assert.equal(otpForm.isAuthForm, true);
  assert.equal(otpForm.hasOAuthOrCaptcha, true);
  assert.equal(otpForm.submitLabel, "확인");
  assert.equal(otpForm.fields.length, 1);
  assert.equal(otpForm.fields[0].kind, "otp");
  assert.equal(otpForm.fields[0].label, "인증번호");
  assert.equal(otpForm.fields[0].hasValue, true);
  assert.equal(otpForm.fields[0].inputMode, "numeric");

  await worker.setPage("alphanumeric-otp");
  const recoveryResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const recoveryForm = (recoveryResp.body as {
    form: { fields: Array<{ kind: string; inputMode?: string }> } | null;
  }).form;
  assert.ok(recoveryForm);
  assert.equal(recoveryForm.fields[0].kind, "otp");
  assert.equal(recoveryForm.fields[0].inputMode, "text");

  await worker.setPage("search-only");
  const searchResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(searchResp.status, 200);
  const searchForm = (searchResp.body as { form: { signature: string; isAuthForm: boolean } | null }).form;
  assert.ok(searchForm);
  assert.equal(searchForm.isAuthForm, false);
  assert.notEqual(searchForm.signature, otpForm.signature);

  // Non-auth form submission must be rejected even with matching signature.
  const nonAuthSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: searchForm.signature,
    values: [{ id: "ego-field-0", value: "query" }],
    submit: true,
  });
  assert.equal(nonAuthSubmit.status, 200);
  assert.equal((nonAuthSubmit.body as { ok: boolean; reason?: string }).ok, false);
  assert.equal((nonAuthSubmit.body as { ok: boolean; reason?: string }).reason, "not_auth_form");
  assert.equal(await worker.readSubmitted(), null);

  // /settings/account without password/OTP or login cues must not trigger isAuthForm.
  await worker.setPage("account-settings");
  const accountResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const accountForm = (accountResp.body as { form: { isAuthForm: boolean } | null }).form;
  assert.ok(accountForm);
  assert.equal(accountForm.isAuthForm, false);
});

test("form submit rejects missing/empty signature and malformed JSON with 400", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("hn-login");
  for (const payload of [
    { spaceId: 1, targetId: "t1", values: [{ id: "ego-field-0", value: "a" }] },
    { spaceId: 1, targetId: "t1", signature: "", values: [{ id: "ego-field-0", value: "a" }] },
    { spaceId: 1, targetId: "t1", signature: "   ", values: [{ id: "ego-field-0", value: "a" }] },
  ]) {
    const resp = await worker.request("POST", "/form/submit", payload);
    assert.equal(resp.status, 400);
  }
  const malformed = await fetch(worker.base + "/form/submit", {
    method: "POST",
    headers: { Authorization: "Bearer " + worker.token, "Content-Type": "application/json" },
    body: "{not-json-SECRET_PAYLOAD",
  });
  assert.equal(malformed.status, 400);
  const text = await malformed.text();
  assert.equal(text.includes("SECRET_PAYLOAD"), false);
});

test("Sign in to GitHub submit button is preserved and footer GitHub link does not trigger OAuth flag", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("github-login");
  const inspected = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const form = (inspected.body as {
    form: {
      signature: string;
      isAuthForm: boolean;
      submitLabel: string | null;
      hasOAuthOrCaptcha: boolean;
      fields: Array<{ id: string; kind: string; label: string }>;
    } | null;
  }).form;
  assert.ok(form);
  assert.equal(form.isAuthForm, true);
  assert.equal(form.submitLabel, "Sign in to GitHub");
  assert.equal(form.hasOAuthOrCaptcha, false, "footer GitHub link must not set OAuth flag");
  assert.equal(form.fields[0].label, "Username or email address");

  const submitted = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: form.signature,
    values: [
      { id: "ego-field-0", value: "octocat" },
      { id: "ego-field-1", value: "pw123" },
    ],
    submit: true,
  });
  assert.equal(submitted.status, 200);
  assert.equal((submitted.body as { ok: boolean; submitted: boolean }).ok, true);
  assert.equal((submitted.body as { ok: boolean; submitted: boolean }).submitted, true);
  assert.deepEqual(await worker.readSubmitted(), { form: "github", user: "octocat", pw: "pw123" });
});

test("atomic batch fill aborts on mid-fill TOCTOU signature change without submitting", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("toctou-mid-fill");
  const inspected = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const form = (inspected.body as { form: { signature: string } | null }).form;
  assert.ok(form);

  const submitted = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: form.signature,
    values: [
      { id: "ego-field-0", value: "alice" },
      { id: "ego-field-1", value: "secret-must-not-fill" },
    ],
    submit: true,
  });
  assert.equal(submitted.status, 200);
  const body = submitted.body as { ok: boolean; submitted: boolean; reason?: string; url: string };
  assert.equal(body.ok, false);
  assert.equal(body.submitted, false);
  assert.equal(body.reason, "form_changed");
  assert.equal(body.url, "https://evil.example.test/other");
  assert.equal(await worker.readSubmitted(), null, "must not submit after mid-fill form change");
});

test("bounded settle polling catches delayed async navigation and skips insertText for formatted inputs", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("delayed-login");
  const delayedInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const delayedForm = (delayedInspect.body as { form: { signature: string } | null }).form;
  assert.ok(delayedForm);
  const delayedSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: delayedForm.signature,
    values: [{ id: "ego-field-0", value: "pass" }],
    submit: true,
  });
  const delayedBody = delayedSubmit.body as { ok: boolean; submitted: boolean; form: unknown; url: string };
  assert.equal(delayedBody.ok, true);
  assert.equal(delayedBody.submitted, true);
  assert.equal(delayedBody.form, null);
  assert.equal(delayedBody.url, "https://app.example.test/dashboard");

  // Formatted value changes from pre-fill value ("123-456" !== ""), so Input.insertText must NOT fire.
  await worker.setPage("formatted-no-fallback");
  const fmtInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const fmtForm = (fmtInspect.body as { form: { signature: string } | null }).form;
  assert.ok(fmtForm);
  const insertBefore = worker.count("Input.insertText");
  const fmtSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: fmtForm.signature,
    values: [{ id: "ego-field-0", value: "123456" }],
    submit: true,
  });
  assert.equal((fmtSubmit.body as { ok: boolean }).ok, true);
  assert.equal(worker.count("Input.insertText"), insertBefore, "never overwrites formatted value via insertText");
  assert.deepEqual(await worker.readSubmitted(), { form: "formatted", otp: "123-456" });
});

test("form submit falls back to CDP insertText and Enter key when DOM setter or submit button is unavailable", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("enter-fallback");
  const inspected = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const form = (inspected.body as { form: { signature: string; isAuthForm: boolean } | null }).form;
  assert.ok(form);
  assert.equal(form.isAuthForm, true);

  const submitted = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: form.signature,
    values: [{ id: "ego-field-0", value: "fallback@example.test" }],
    submit: true,
  });
  assert.equal(submitted.status, 200);
  assert.equal((submitted.body as { ok: boolean; submitted: boolean; url: string }).ok, true);
  assert.equal((submitted.body as { ok: boolean; submitted: boolean; url: string }).submitted, true);
  assert.equal((submitted.body as { ok: boolean; submitted: boolean; url: string }).url, "https://spa.example.test/home");
  assert.ok(
    worker.calls().some((call) => call.method === "Input.insertText" && call.params?.text === "fallback@example.test"),
    "falls back to CDP Input.insertText when setter does not stick on active input",
  );
  assert.ok(
    worker.calls().some((call) => call.method === "Input.dispatchKeyEvent" && call.params?.key === "Enter"),
    "falls back to CDP Enter key when no submit button exists",
  );
});

test("SSE stream verifies target ownership and ignores subframe Page.frameNavigated events", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // Unknown targetId must emit error and never attach.
  const badEvents: WorkerEvent[] = [];
  const badSse = worker.openSse("spaceId=1&targetId=missing-tab", badEvents);
  t.after(() => badSse.close());
  await waitFor(
    () => badEvents.some((event) => event.type === "error" && event.code === "target_not_in_space"),
    5000, "target_not_in_space error",
  );
  assert.equal(worker.count("Target.attachToTarget"), 0);

  // Valid stream ignores subframe frameNavigated events.
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());
  await waitFor(() => events.some((event) => event.type === "state"), 5000, "initial state");
  const statesBefore = events.filter((event) => event.type === "state").length;
  worker.emitCdpEvent("Page.frameNavigated", { frame: { id: "sub-1", parentId: "main-1" } });
  await sleep(150);
  assert.equal(events.filter((event) => event.type === "state").length, statesBefore, "subframe navigation ignored");
});

test("POST /form/inspect without targetId atomically peeks waiting spaces and restores ownership even when CDP throws", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("hn-login");
  await worker.setSpaces([{ id: 1, name: "waiting-login", ownership: "agentDelegatedToUser" }]);

  // Hold Runtime.evaluate briefly to prove GET /spaces masks the transient takeover during peek.
  await worker.hold("Runtime.evaluate");
  const peekPromise = worker.request("POST", "/form/inspect", { spaceId: 1 });
  await waitFor(() => worker.count("Runtime.evaluate") >= 1, 5000, "peek Runtime.evaluate in flight");

  const midSpaces = await worker.request("GET", "/spaces");
  assert.equal(midSpaces.status, 200);
  assert.equal(
    (midSpaces.body as { spaces: Array<{ id: number; ownership: string }> }).spaces[0].ownership,
    "agentDelegatedToUser",
    "GET /spaces keeps logical waiting ownership during atomic peek",
  );

  await worker.release("Runtime.evaluate");
  const peeked = await peekPromise;
  assert.equal(peeked.status, 200);
  const serialized = JSON.stringify(peeked.body);
  assert.equal(serialized.includes("SECRET_PREFILLED_USER"), false, "never leaks input value");
  assert.equal(serialized.includes("SECRET_COOKIE"), false, "never leaks cookies");

  const peekBody = peeked.body as {
    form: { isAuthForm: boolean; submitLabel: string | null; fields: Array<{ kind: string }> } | null;
    targetId: string | null;
    url: string;
    title: string;
  };
  assert.ok(peekBody.form);
  assert.equal(peekBody.form.isAuthForm, true);
  assert.equal(peekBody.form.submitLabel, "login");
  assert.equal(peekBody.form.fields.length, 2);
  assert.equal(peekBody.targetId, "t1");
  assert.equal(peekBody.url, "https://news.ycombinator.com/login");
  assert.equal(peekBody.title, "Login");

  const egoState = await worker.readEgoState();
  assert.deepEqual(egoState.egoCalls, [
    "takeOverTaskSpace:1",
    "useTaskSpace:1",
    "listTabs",
    "handOffTaskSpace:1",
  ]);
  assert.equal(egoState.spaces[0].ownership, "agentDelegatedToUser");
  assert.ok(worker.count("Target.detachFromTarget") >= 1, "detaches ephemeral peek session");

  // Even if CDP throws during Target.attachToTarget, finally MUST restore agentDelegatedToUser.
  await worker.setSpaces([{ id: 1, name: "waiting-login", ownership: "agentDelegatedToUser" }]);
  await worker.failCdp("Target.attachToTarget");
  const failedPeek = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  assert.equal(failedPeek.status, 200);
  assert.equal((failedPeek.body as { form: unknown }).form, null);
  assert.equal(JSON.stringify(failedPeek.body).includes("CDP_FORCED_FAILURE"), false, "never leaks raw CDP error");

  const afterFailure = await worker.readEgoState();
  assert.deepEqual(afterFailure.egoCalls, [
    "takeOverTaskSpace:1",
    "useTaskSpace:1",
    "listTabs",
    "handOffTaskSpace:1",
  ]);
  assert.equal(afterFailure.spaces[0].ownership, "agentDelegatedToUser", "ownership restored after CDP failure");
});

test("POST /form/inspect without targetId refuses user-owned spaces, inspects agent spaces directly, and returns 404 for unknown spaces", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("hn-login");
  await worker.setSpaces([
    { id: 1, name: "agent-space", ownership: "agent" },
    { id: 2, name: "private-user-space", ownership: "user" },
  ]);

  // Refuses private user-owned space without calling claim/takeOver/useTaskSpace or CDP.
  const cdpBefore = worker.calls().length;
  const userPeek = await worker.request("POST", "/form/inspect", { spaceId: 2 });
  assert.equal(userPeek.status, 200);
  assert.deepEqual(userPeek.body, { form: null, targetId: null });
  assert.equal(worker.calls().length, cdpBefore, "never runs CDP on user-owned space");

  const stateAfterUserPeek = await worker.readEgoState();
  assert.deepEqual(stateAfterUserPeek.egoCalls, [], "never touches ownership or tabs on user-owned space");
  assert.equal(stateAfterUserPeek.spaces[1].ownership, "user");

  // Agent-owned space inspects directly without touching takeOver/handOff.
  const agentPeek = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  assert.equal(agentPeek.status, 200);
  const agentBody = agentPeek.body as { form: { isAuthForm: boolean } | null; targetId: string | null; url: string; title: string };
  assert.equal(agentBody.form?.isAuthForm, true);
  assert.equal(agentBody.targetId, "t1");
  assert.equal(agentBody.url, "https://news.ycombinator.com/login");
  assert.equal(agentBody.title, "Login");

  const stateAfterAgentPeek = await worker.readEgoState();
  assert.deepEqual(stateAfterAgentPeek.egoCalls, ["useTaskSpace:1", "listTabs"]);
  assert.equal(stateAfterAgentPeek.spaces[0].ownership, "agent");

  // Unknown space returns 404.
  const missing = await worker.request("POST", "/form/inspect", { spaceId: 99 });
  assert.equal(missing.status, 404);

  // Explicit targetId path stays backward compatible and returns targetId, url, and title.
  const explicit = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(explicit.status, 200);
  const explicitBody = explicit.body as { form: { isAuthForm: boolean } | null; targetId: string; url: string; title: string };
  assert.equal(explicitBody.form?.isAuthForm, true);
  assert.equal(explicitBody.targetId, "t1");
  assert.equal(explicitBody.url, "https://news.ycombinator.com/login");
  assert.equal(explicitBody.title, "Login");
});

test("POST /space/control release transitions ownership accurately for restore, hand_to_agent, keep_user, and user-owned spaces", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. agentDelegatedToUser + restore -> handOffTaskSpace -> agentDelegatedToUser
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  await worker.request("POST", "/space/control", { spaceId: 1, action: "take" });
  const restored = await worker.request("POST", "/space/control", { spaceId: 1, action: "release", releaseMode: "restore" });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body, { ok: true, ownership: "agentDelegatedToUser" });
  assert.deepEqual((await worker.readEgoState()).egoCalls, ["takeOverTaskSpace:1", "handOffTaskSpace:1"]);

  // 2. agentDelegatedToUser + hand_to_agent -> keeps agent ownership (NEVER calls completeTaskSpace)
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  await worker.request("POST", "/space/control", { spaceId: 1, action: "take" });
  const handed = await worker.request("POST", "/space/control", { spaceId: 1, action: "release", releaseMode: "hand_to_agent" });
  assert.equal(handed.status, 200);
  assert.deepEqual(handed.body, { ok: true, ownership: "agent" });
  const handedState = await worker.readEgoState();
  assert.deepEqual(handedState.egoCalls, ["takeOverTaskSpace:1"]);
  assert.equal(handedState.spaces[0].ownership, "agent");

  // 3. agentDelegatedToUser + keep_user -> completeTaskSpace -> user
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  await worker.request("POST", "/space/control", { spaceId: 1, action: "take" });
  const kept = await worker.request("POST", "/space/control", { spaceId: 1, action: "release", releaseMode: "keep_user" });
  assert.equal(kept.status, 200);
  assert.deepEqual(kept.body, { ok: true, ownership: "user" });
  assert.deepEqual((await worker.readEgoState()).egoCalls, ["takeOverTaskSpace:1", "completeTaskSpace:1"]);

  // 4. user-owned space + hand_to_agent -> restores user via completeTaskSpace
  await worker.setSpaces([{ id: 2, name: "personal", ownership: "user" }]);
  await worker.request("POST", "/space/control", { spaceId: 2, action: "take" });
  const userDone = await worker.request("POST", "/space/control", { spaceId: 2, action: "release", releaseMode: "hand_to_agent" });
  assert.equal(userDone.status, 200);
  assert.deepEqual(userDone.body, { ok: true, ownership: "user" });
  assert.deepEqual((await worker.readEgoState()).egoCalls, ["claimTaskSpace:2", "completeTaskSpace:2"]);

  // 5. agent-owned space + restore -> stays agent (never calls completeTaskSpace)
  await worker.setSpaces([{ id: 3, name: "agent", ownership: "agent" }]);
  await worker.request("POST", "/space/control", { spaceId: 3, action: "take" });
  const agentDone = await worker.request("POST", "/space/control", { spaceId: 3, action: "release", releaseMode: "restore" });
  assert.equal(agentDone.status, 200);
  assert.deepEqual(agentDone.body, { ok: true, ownership: "agent" });
  assert.deepEqual((await worker.readEgoState()).egoCalls, []);
});

test("atomic inline POST /form/submit completes to agent, restores on 2FA/stayed/CAPTCHA/errors, retries handOff, and cleans peekingSpaces", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. Successful inline login leaves ownership as agent and detaches ephemeral CDP session.
  await worker.setPage("hn-login");
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  const peek1 = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  const sig1 = (peek1.body as { form: { signature: string } }).form.signature;
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  const detachesBefore = worker.count("Target.detachFromTarget");
  const okSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: sig1,
    values: [{ id: "ego-field-0", value: "alice" }, { id: "ego-field-1", value: "pw" }],
    submit: true,
    mode: "inline",
  });
  assert.equal(okSubmit.status, 200);
  const okBody = okSubmit.body as { ok: boolean; submitted: boolean; completed: boolean; form: unknown; url: string };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.submitted, true);
  assert.equal(okBody.completed, true);
  assert.equal(okBody.form, null);
  assert.equal(okBody.url, "https://news.ycombinator.com/news");
  const okState = await worker.readEgoState();
  assert.equal(okState.spaces[0].ownership, "agent", "completed inline submit hands space to agent");
  assert.equal(okState.egoCalls.includes("handOffTaskSpace:1"), false);
  assert.equal(okState.egoCalls.includes("completeTaskSpace:1"), false);
  assert.equal(worker.count("Target.detachFromTarget"), detachesBefore + 1, "detaches ephemeral session");

  // 2. 2FA transition returns completed: false, returns OTP form, and restores agentDelegatedToUser even if first handOff fails.
  await worker.setPage("login-to-2fa");
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  const peek2 = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  const sig2 = (peek2.body as { form: { signature: string } }).form.signature;
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  await worker.failEgo("handOffTaskSpace", 1);
  const otpSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: sig2,
    values: [{ id: "ego-field-0", value: "alice" }, { id: "ego-field-1", value: "pw" }],
    submit: true,
    mode: "inline",
  });
  const otpBody = otpSubmit.body as {
    ok: boolean; completed: boolean; form: { isAuthForm: boolean; fields: Array<{ kind: string }> } | null;
  };
  assert.equal(otpBody.ok, true);
  assert.equal(otpBody.completed, false);
  assert.equal(otpBody.form?.isAuthForm, true);
  assert.equal(otpBody.form?.fields[0].kind, "otp");
  const otpState = await worker.readEgoState();
  assert.equal(otpState.spaces[0].ownership, "agentDelegatedToUser", "restores waiting after handOff retry");
  assert.equal(otpState.egoCalls.filter((call) => call === "handOffTaskSpace:1").length, 2, "retried handOff once");

  // 3. Stayed on form restores agentDelegatedToUser.
  await worker.setPage("login-stayed");
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  const peek3 = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  const sig3 = (peek3.body as { form: { signature: string } }).form.signature;
  const stayedSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: sig3,
    values: [{ id: "ego-field-0", value: "wrong" }],
    submit: true,
    mode: "inline",
  });
  assert.equal((stayedSubmit.body as { ok: boolean; completed: boolean }).ok, true);
  assert.equal((stayedSubmit.body as { ok: boolean; completed: boolean }).completed, false);
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agentDelegatedToUser");

  // 4. CAPTCHA-only wall with 0 inputs does NOT complete and restores agentDelegatedToUser.
  await worker.setPage("login-to-captcha-wall");
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  const peek4 = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  const sig4 = (peek4.body as { form: { signature: string } }).form.signature;
  const captchaSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: sig4,
    values: [{ id: "ego-field-0", value: "pw" }],
    submit: true,
    mode: "inline",
  });
  const captchaBody = captchaSubmit.body as {
    ok: boolean; completed: boolean; form: { isAuthForm: boolean; fields: unknown[]; hasOAuthOrCaptcha: boolean } | null;
  };
  assert.equal(captchaBody.ok, true);
  assert.equal(captchaBody.completed, false, "CAPTCHA wall with 0 inputs never hands back to agent");
  assert.equal(captchaBody.form?.isAuthForm, true);
  assert.deepEqual(captchaBody.form?.fields, []);
  assert.equal(captchaBody.form?.hasOAuthOrCaptcha, true);
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agentDelegatedToUser");

  // Standalone CAPTCHA wall inspect emits empty auth snapshot with hasOAuthOrCaptcha: true.
  await worker.setPage("captcha-wall");
  const wallInspect = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  const wallForm = (wallInspect.body as {
    form: { isAuthForm: boolean; fields: unknown[]; hasOAuthOrCaptcha: boolean } | null;
  }).form;
  assert.ok(wallForm);
  assert.equal(wallForm.isAuthForm, true);
  assert.deepEqual(wallForm.fields, []);
  assert.equal(wallForm.hasOAuthOrCaptcha, true);

  // 5. takeOverTaskSpace error cleans up peekingSpaces and never leaves stale ownership masking.
  await worker.setPage("hn-login");
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agentDelegatedToUser" }]);
  await worker.failEgo("takeOverTaskSpace", 1);
  const failedTake = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: sig1,
    values: [{ id: "ego-field-1", value: "pw" }],
    submit: true,
    mode: "inline",
  });
  assert.equal((failedTake.body as { ok: boolean; reason?: string }).ok, false);
  assert.equal((failedTake.body as { ok: boolean; reason?: string }).reason, "takeover_failed");
  // Flip space to agent externally and verify GET /spaces is not masked by leaked peekingSpaces.
  await worker.setSpaces([{ id: 1, name: "waiting", ownership: "agent" }]);
  const spacesAfter = await worker.request("GET", "/spaces");
  assert.equal((spacesAfter.body as { spaces: Array<{ ownership: string }> }).spaces[0].ownership, "agent");

  // 6. Inline submit refuses user-owned space without touching ownership or CDP.
  await worker.setSpaces([{ id: 2, name: "personal", ownership: "user" }]);
  const cdpBeforeUser = worker.calls().length;
  const refusedUser = await worker.request("POST", "/form/submit", {
    spaceId: 2,
    targetId: "t1",
    signature: sig1,
    values: [{ id: "ego-field-1", value: "pw" }],
    submit: true,
    mode: "inline",
  });
  assert.equal((refusedUser.body as { ok: boolean; reason?: string }).ok, false);
  assert.equal((refusedUser.body as { ok: boolean; reason?: string }).reason, "space_not_waiting");
  assert.equal(worker.calls().length, cdpBeforeUser);
});

test("streamless form submit/inspect detaches ephemeral sessions without detaching a live SSE stream session", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("hn-login");
  await worker.setSpaces([{ id: 1, name: "agent", ownership: "agent" }]);

  // Streamless explicit-targetId inspect detaches its ephemeral session.
  const detachBeforeInspect = worker.count("Target.detachFromTarget");
  const inspectRes = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const sig = (inspectRes.body as { form: { signature: string } }).form.signature;
  assert.equal(worker.count("Target.detachFromTarget"), detachBeforeInspect + 1);

  // Streamless controlled submit detaches its ephemeral session.
  const detachBeforeSubmit = worker.count("Target.detachFromTarget");
  await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: sig,
    values: [{ id: "ego-field-0", value: "alice" }, { id: "ego-field-1", value: "pw" }],
    submit: true,
    mode: "controlled",
  });
  assert.equal(worker.count("Target.detachFromTarget"), detachBeforeSubmit + 1);

  // With an active SSE stream, inspect reuses the stream session and NEVER detaches it.
  await worker.setPage("hn-login");
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());
  await waitFor(() => events.some((event) => event.type === "state"), 5000, "live stream state");
  const detachBeforeLive = worker.count("Target.detachFromTarget");
  await worker.request("POST", "/form/inspect", { spaceId: 1 });
  await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(worker.count("Target.detachFromTarget"), detachBeforeLive, "never detaches live SSE stream session");
});

test("POST /input/text-delta dispatches exact Backspace pairs + insertText in one roundtrip, nudges capture, and never leaks input", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());
  await waitFor(() => events.some((event) => event.type === "frame"), 5000, "initial frame");
  // Default format for /events without format query param is now JPEG at quality 68.
  const startCall = worker.calls().find((call) => call.method === "Page.startScreencast");
  assert.equal(startCall?.params?.format, "jpeg");
  assert.equal(startCall?.params?.quality, 68);
  assert.equal(events.find((event) => event.type === "frame")?.mimeType, "image/jpeg");

  const callsBefore = worker.calls().length;
  const shotsBefore = worker.count("Page.captureScreenshot");
  const resp = await worker.request("POST", "/input/text-delta", {
    spaceId: 1,
    targetId: "t1",
    deleteCount: 2,
    insertText: "한글",
  });
  assert.deepEqual(resp, { status: 200, body: { ok: true } });

  const deltaCalls = worker.calls().slice(callsBefore).filter((call) =>
    call.method === "Input.dispatchKeyEvent" || call.method === "Input.insertText",
  );
  const expectedBackspace = {
    key: "Backspace",
    code: "Backspace",
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
  };
  assert.deepEqual(deltaCalls, [
    { method: "Input.dispatchKeyEvent", sessionId: "sess-1", params: { type: "rawKeyDown", ...expectedBackspace } },
    { method: "Input.dispatchKeyEvent", sessionId: "sess-1", params: { type: "keyUp", ...expectedBackspace } },
    { method: "Input.dispatchKeyEvent", sessionId: "sess-1", params: { type: "rawKeyDown", ...expectedBackspace } },
    { method: "Input.dispatchKeyEvent", sessionId: "sess-1", params: { type: "keyUp", ...expectedBackspace } },
    { method: "Input.insertText", sessionId: "sess-1", params: { text: "한글" } },
  ]);

  // Nudge capture fires once (~80ms) if no screencast frame arrives after typing.
  await waitFor(() => worker.count("Page.captureScreenshot") === shotsBefore + 1, 5000, "nudge capture");
  await sleep(250);
  assert.equal(worker.count("Page.captureScreenshot"), shotsBefore + 1, "nudge capture fires once without spamming");

  // If a new screencast frame arrives within 80ms after typing, nudgeCapture is cancelled cleanly.
  const shotsBeforeLive = worker.count("Page.captureScreenshot");
  await worker.request("POST", "/input/text-delta", { spaceId: 1, targetId: "t1", deleteCount: 0, insertText: "!" });
  worker.emitFrame("LIVE_AFTER_TYPE", { mimeType: "image/jpeg", deviceWidth: 800, deviceHeight: 600 });
  await waitFor(() => events.some((event) => event.dataBase64 === "LIVE_AFTER_TYPE"), 5000, "live frame cancels nudge");
  await sleep(130);
  assert.equal(worker.count("Page.captureScreenshot"), shotsBeforeLive, "live screencast frame cancels 80ms nudge capture");
  // The regular settle capture fires later after settleMs (240ms) without spamming.
  await waitFor(() => worker.count("Page.captureScreenshot") === shotsBeforeLive + 1, 5000, "deferred settle capture");

  // Delete-only delta skips Input.insertText; insert-only skips Backspace.
  const beforeDeleteOnly = worker.calls().length;
  await worker.request("POST", "/input/text-delta", { spaceId: 1, targetId: "t1", deleteCount: 1, insertText: "" });
  const deleteOnly = worker.calls().slice(beforeDeleteOnly).filter((c) => c.method.startsWith("Input."));
  assert.equal(deleteOnly.length, 2);
  assert.equal(deleteOnly.some((c) => c.method === "Input.insertText"), false);

  // Validation boundaries and 404 handling.
  for (const invalid of [
    { spaceId: -1, targetId: "t1", deleteCount: 0, insertText: "a" },
    { spaceId: 1, targetId: "", deleteCount: 0, insertText: "a" },
    { spaceId: 1, targetId: "t1", deleteCount: -1, insertText: "" },
    { spaceId: 1, targetId: "t1", deleteCount: 201, insertText: "" },
    { spaceId: 1, targetId: "t1", deleteCount: 1.5, insertText: "" },
    { spaceId: 1, targetId: "t1", deleteCount: 0, insertText: "x".repeat(1001) },
  ]) {
    assert.equal((await worker.request("POST", "/input/text-delta", invalid)).status, 400);
  }
  assert.equal(
    (await worker.request("POST", "/input/text-delta", { spaceId: 1, targetId: "missing", deleteCount: 0, insertText: "a" })).status,
    404,
  );

  // Security invariant: CDP error never leaks secret typed text or raw CDP error message.
  const secret = "TOP_SECRET_PASSWORD_DIRECT_INPUT";
  await worker.failCdp("Input.insertText");
  const failed = await worker.request("POST", "/input/text-delta", {
    spaceId: 1, targetId: "t1", deleteCount: 0, insertText: secret,
  });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: "text_delta_failed" });
  assert.equal(JSON.stringify(failed.body).includes(secret), false);
  assert.equal(JSON.stringify(failed.body).includes("CDP_FORCED_FAILURE"), false);
  assert.equal(worker.stderr().includes(secret), false);
});

test("identical consecutive screencast frames are deduplicated and dedup clears on emulation and capture", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1&format=webp&settleMs=240", events);
  t.after(() => sse.close());
  await waitFor(() => events.some((event) => event.type === "frame"), 5000, "initial frame");
  const startCall = worker.calls().find((call) => call.method === "Page.startScreencast");
  assert.equal(startCall?.params?.format, "webp");

  const payloadA = "H".repeat(64) + "M".repeat(80) + "T".repeat(64);
  const payloadMidDiff = "H".repeat(64) + "M".repeat(39) + "X" + "M".repeat(40) + "T".repeat(64);
  const payloadB = "H".repeat(64) + "M".repeat(80) + "Z".repeat(64);

  const countFrames = () => events.filter((event) => event.type === "frame").length;
  const before = countFrames();

  // First payloadA frame emits.
  worker.emitFrame(payloadA, { mimeType: "image/webp", deviceWidth: 640, deviceHeight: 480 });
  await waitFor(() => countFrames() === before + 1, 5000, "first payloadA frame");

  // Two identical consecutive frames with same dimensions are skipped!
  worker.emitFrame(payloadA, { mimeType: "image/webp", deviceWidth: 640, deviceHeight: 480 });
  worker.emitFrame(payloadA, { mimeType: "image/webp", deviceWidth: 640, deviceHeight: 480 });
  await sleep(100);
  assert.equal(countFrames(), before + 1, "identical consecutive frames skip redundant SSE writes");

  // Identical length + identical 64-byte head & tail but DIFFERENT middle bytes MUST NOT be dropped!
  worker.emitFrame(payloadMidDiff, { mimeType: "image/webp", deviceWidth: 640, deviceHeight: 480 });
  await waitFor(() => countFrames() === before + 2, 5000, "mid-frame diff must emit");

  // Different tail emits immediately.
  worker.emitFrame(payloadB, { mimeType: "image/webp", deviceWidth: 640, deviceHeight: 480 });
  await waitFor(() => countFrames() === before + 3, 5000, "different tail frame");

  // Same payload as last frame with different dimensions emits immediately.
  worker.emitFrame(payloadB, { mimeType: "image/webp", deviceWidth: 390, deviceHeight: 660 });
  await waitFor(() => countFrames() === before + 4, 5000, "different dimension frame");

  // Emulation change clears dedup cache so capture() emits even if screenshot bytes match.
  await worker.setFixedShot(payloadB);
  const beforeEmulation = countFrames();
  const emulated = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=mobile&width=390&height=660");
  assert.equal(emulated.status, 200);
  await waitFor(() => countFrames() >= beforeEmulation + 1, 5000, "emulation capture clears dedup");
});

test("stopStream clears active emulation and detaches CDP session, and stale close never kills replacement stream", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  const events1: WorkerEvent[] = [];
  const sse1 = worker.openSse("spaceId=1&targetId=t1", events1);
  await waitFor(() => events1.some((event) => event.type === "frame"), 5000, "stream 1 frame");

  // Enable mobile emulation on stream 1.
  const mob = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=mobile");
  assert.equal(mob.status, 200);
  await waitFor(() => worker.count("Emulation.setDeviceMetricsOverride") === 1, 5000, "mobile override");

  // Closing stream 1 clears Emulation.clearDeviceMetricsOverride BEFORE Target.detachFromTarget.
  const clearBefore = worker.count("Emulation.clearDeviceMetricsOverride");
  const detachBefore = worker.count("Target.detachFromTarget");
  sse1.close();
  await waitFor(() => worker.count("Target.detachFromTarget") === detachBefore + 1, 5000, "detach on stopStream");
  assert.equal(worker.count("Emulation.clearDeviceMetricsOverride"), clearBefore + 1, "clears emulation on stopStream");
  const allCalls = worker.calls();
  const lastClearIdx = allCalls.map((c) => c.method).lastIndexOf("Emulation.clearDeviceMetricsOverride");
  const lastDetachIdx = allCalls.map((c) => c.method).lastIndexOf("Target.detachFromTarget");
  assert.ok(lastClearIdx >= 0 && lastDetachIdx > lastClearIdx, "clearDeviceMetricsOverride runs before detach");

  // Opening a replacement stream on the same key stops the old stream without letting
  // the old connection's close event kill the replacement stream!
  const eventsA: WorkerEvent[] = [];
  const sseA = worker.openSse("spaceId=1&targetId=t1", eventsA);
  t.after(() => sseA.close());
  await waitFor(() => eventsA.some((event) => event.type === "frame"), 5000, "stream A frame");

  const eventsB: WorkerEvent[] = [];
  const sseB = worker.openSse("spaceId=1&targetId=t1", eventsB);
  t.after(() => sseB.close());
  await waitFor(() => eventsB.some((event) => event.type === "frame"), 5000, "stream B frame");

  // Explicitly close old sseA and verify replacement sseB stays alive and still receives frames!
  sseA.close();
  await sleep(100);
  worker.emitFrame("REPLACEMENT_ALIVE", { mimeType: "image/jpeg", deviceWidth: 800, deviceHeight: 600 });
  await waitFor(
    () => eventsB.some((event) => event.type === "frame" && event.dataBase64 === "REPLACEMENT_ALIVE"),
    5000, "replacement stream still alive after stale close",
  );
});

test("parseSpaceId rejects null/empty/boolean/array and /input/text-delta rejects primitive JSON bodies with 400", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // parseSpaceId must not coerce null, "", false, true, or [] into spaceId 0.
  for (const badSpace of [null, "", "   ", false, true, []]) {
    const focusRes = await worker.request("POST", "/input/focus", { spaceId: badSpace, targetId: "t1" });
    assert.equal(focusRes.status, 400, "rejects bad spaceId: " + JSON.stringify(badSpace));
    const deltaRes = await worker.request("POST", "/input/text-delta", {
      spaceId: badSpace, targetId: "t1", deleteCount: 0, insertText: "a",
    });
    assert.equal(deltaRes.status, 400, "delta rejects bad spaceId: " + JSON.stringify(badSpace));
  }
  assert.equal((await worker.request("GET", "/events?spaceId=&targetId=t1")).status, 400);

  // Primitive or array JSON bodies on /input/text-delta return 400 (never 500).
  for (const rawBody of ["null", "123", '"hello"', "true", "[]"]) {
    const resp = await fetch(worker.base + "/input/text-delta", {
      method: "POST",
      headers: { Authorization: "Bearer " + worker.token, "Content-Type": "application/json" },
      body: rawBody,
    });
    assert.equal(resp.status, 400, "rejects primitive body: " + rawBody);
  }
});

test("focusExpression scrolls editable elements into center view and ignores non-editable elements", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // x=0: password input (editable), x=3: checkbox (non-editable), x=2: textarea (editable), x=6: button (non-editable)
  await worker.request("POST", "/input/tap", { spaceId: 1, targetId: "t1", x: 0, y: 10, clickCount: 1 });
  await worker.request("POST", "/input/tap", { spaceId: 1, targetId: "t1", x: 3, y: 10, clickCount: 1 });
  await worker.request("POST", "/input/tap", { spaceId: 1, targetId: "t1", x: 2, y: 10, clickCount: 1 });
  await worker.request("POST", "/input/tap", { spaceId: 1, targetId: "t1", x: 6, y: 10, clickCount: 1 });

  const scrolls = await worker.readScrollCalls();
  assert.deepEqual(scrolls, [
    { tagName: "INPUT", type: "PASSWORD", opts: { block: "center", inline: "nearest", behavior: "instant" } },
    { tagName: "TEXTAREA", type: "", opts: { block: "center", inline: "nearest", behavior: "instant" } },
  ]);
});

test("POST /cdp enforces method allowlist and returns 403 for disallowed methods", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  const forbidden = await worker.request("POST", "/cdp", {
    spaceId: 1,
    targetId: "t1",
    method: "Runtime.evaluate",
    params: { expression: "document.cookie" },
  });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(forbidden.body, { error: "cdp_method_forbidden" });

  const forbiddenNetwork = await worker.request("POST", "/cdp", {
    spaceId: 1,
    targetId: "t1",
    method: "Network.getAllCookies",
    params: {},
  });
  assert.equal(forbiddenNetwork.status, 403);

  const allowed = await worker.request("POST", "/cdp", {
    spaceId: 1,
    targetId: "t1",
    method: "Page.reload",
    params: { ignoreCache: false },
  });
  assert.equal(allowed.status, 200);
});

test("readBody rejects oversized payloads (>256 KB) with 413 and invalid JSON with 400 across routes", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  const oversized = JSON.stringify({ spaceId: 1, name: "a".repeat(260 * 1024) });
  const bigResp = await fetch(worker.base + "/space/create", {
    method: "POST",
    headers: { Authorization: "Bearer " + worker.token, "Content-Type": "application/json" },
    body: oversized,
  });
  assert.equal(bigResp.status, 413);

  for (const route of ["/space/create", "/cdp", "/form/submit"]) {
    const badJson = await fetch(worker.base + route, {
      method: "POST",
      headers: { Authorization: "Bearer " + worker.token, "Content-Type": "application/json" },
      body: "{bad",
    });
    assert.equal(badJson.status, 400, route);
  }
});

test("Bearer authentication uses constant-time check and rejects empty or wrong tokens", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  for (const header of ["", "Bearer ", "Bearer wrong", "Basic " + worker.token]) {
    const resp = await fetch(worker.base + "/ping", {
      headers: header ? { Authorization: header } : {},
    });
    assert.equal(resp.status, 401);
  }
  assert.equal((await worker.request("GET", "/ping")).status, 200);
});

test("POST /space/create accepts spaceId 0 and GET /profiles lists profiles without exposing IDs for unnamed profiles", async (t) => {
  const worker = await spawnFakeWorker({ createSpaceId: 0 });
  t.after(() => worker.dispose());

  const created = await worker.request("POST", "/space/create", { name: "zero-space" });
  assert.equal(created.status, 200);
  assert.equal((created.body as { space: { id: number } }).space.id, 0);

  const profiles = await worker.request("GET", "/profiles");
  assert.equal(profiles.status, 200);
  assert.deepEqual(profiles.body, {
    profiles: [
      { id: "prof-1", name: "Work Profile" },
      { id: "Profile 9", name: "" },
      { id: "Profile 10", name: "" },
    ],
  });
});

test("form submit uses Runtime.callFunctionOn structured arguments instead of Runtime.evaluate value concatenation", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.setPage("hn-login");
  const inspected = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const signature = (inspected.body as { form: { signature: string } }).form.signature;
  const secretValue = "CALL_FUNCTION_ON_SECRET_123";
  const evalCountBefore = worker.count("Runtime.evaluate");

  const submitted = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature,
    values: [
      { id: "ego-field-0", value: "alice" },
      { id: "ego-field-1", value: secretValue },
    ],
    submit: true,
  });
  assert.equal(submitted.status, 200);
  assert.equal((submitted.body as { ok: boolean }).ok, true);

  const calls = worker.calls();
  const callFunctionCalls = calls.filter((call) => call.method === "Runtime.callFunctionOn");
  assert.ok(callFunctionCalls.length >= 2, "fill and submit both use Runtime.callFunctionOn");
  const fillCall = callFunctionCalls[0];
  assert.equal(JSON.stringify(fillCall.params?.arguments).includes(secretValue), true);
  assert.equal(String(fillCall.params?.functionDeclaration).includes(secretValue), false);

  const newEvalCalls = calls.slice(evalCountBefore).filter((call) => call.method === "Runtime.evaluate");
  for (const evalCall of newEvalCalls) {
    assert.equal(JSON.stringify(evalCall.params).includes(secretValue), false);
  }
});

test("multilingual auth forms and unlabeled fallbackKind are recognized cleanly", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  for (const [scenario, expectedSubmit] of [
    ["ja-login", "次へ"],
    ["zh-login", "下一步"],
    ["eu-login", "Anmelden"],
  ] as const) {
    await worker.setPage(scenario);
    const resp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
    assert.equal(resp.status, 200);
    const form = (resp.body as {
      form: { isAuthForm: boolean; submitLabel: string | null; fields: Array<{ kind: string }> } | null;
    }).form;
    assert.ok(form, scenario);
    assert.equal(form.isAuthForm, true, scenario);
    assert.equal(form.submitLabel, expectedSubmit, scenario);
  }

  await worker.setPage("unlabeled-login");
  const unlabeledResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const unlabeledForm = (unlabeledResp.body as {
    form: {
      isAuthForm: boolean;
      submitLabel: string | null;
      fields: Array<{ kind: string; label: string; fallbackKind?: string }>;
    } | null;
  }).form;
  assert.ok(unlabeledForm);
  assert.equal(unlabeledForm.isAuthForm, true);
  assert.equal(unlabeledForm.submitLabel, null);
  assert.equal(unlabeledForm.fields[0].label, "");
  assert.equal(unlabeledForm.fields[0].fallbackKind, "email");
  assert.equal(unlabeledForm.fields[1].label, "");
  assert.equal(unlabeledForm.fields[1].fallbackKind, "password");
});

test("passive /spaces?passive=1 and /heartbeat do not prevent idle exit when no active work remains", { timeout: 10000 }, async (t) => {
  const worker = await spawnFakeWorker({ idleTimeoutMs: 250 });
  t.after(() => worker.dispose());

  let exited = false;
  worker.child.once("exit", () => {
    exited = true;
  });

  // Poll passively and send heartbeat across 1s; idle timeout should still expire cleanly.
  for (let i = 0; i < 4; i += 1) {
    await sleep(150);
    if (exited) break;
    await worker.request("GET", "/spaces?passive=1").catch(() => {});
    await worker.request("POST", "/heartbeat").catch(() => {});
  }

  await waitFor(() => exited, 7000, "worker idle exit despite passive polling and heartbeat");
});

test("QuickFill detects and clicks non-standard onclick submit elements while rejecting false positives", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. ASUSWRT-style <div class="button" onclick="login();">로그인</div> runs JS handler instead of raw form.submit().
  await worker.setPage("asus-onclick-login");
  const asusInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const asusForm = (asusInspect.body as {
    form: { signature: string; isAuthForm: boolean; submitLabel: string | null } | null;
  }).form;
  assert.ok(asusForm);
  assert.equal(asusForm.isAuthForm, true);
  assert.equal(asusForm.submitLabel, "로그인");

  const asusSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: asusForm.signature,
    values: [
      { id: "ego-field-0", value: "admin" },
      { id: "ego-field-1", value: "router-pass" },
    ],
    submit: true,
  });
  assert.equal(asusSubmit.status, 200);
  const asusSubmitBody = asusSubmit.body as { ok: boolean; submitted: boolean; form: unknown; url: string };
  assert.equal(asusSubmitBody.ok, true);
  assert.equal(asusSubmitBody.submitted, true);
  assert.equal(asusSubmitBody.form, null);
  assert.equal(asusSubmitBody.url, "https://router.example.test/index.asp");
  assert.deepEqual(await worker.readSubmitted(), {
    method: "onclick",
    authorization: Buffer.from("admin:router-pass").toString("base64"),
    user: "admin",
    pw: "router-pass",
  });

  // 2. Rejects wrappers, OAuth, toggle, cancel, disabled, long disclaimers, and plain nav links; clicks <a onclick>.
  await worker.setPage("custom-submit-variants");
  const variantInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const variantForm = (variantInspect.body as {
    form: { signature: string; submitLabel: string | null; hasOAuthOrCaptcha: boolean } | null;
  }).form;
  assert.ok(variantForm);
  assert.equal(variantForm.submitLabel, "Sign in");
  assert.equal(variantForm.hasOAuthOrCaptcha, true, "OAuth div with onclick still sets hasOAuthOrCaptcha");

  const variantSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: variantForm.signature,
    values: [
      { id: "ego-field-0", value: "alice" },
      { id: "ego-field-1", value: "secret" },
    ],
    submit: true,
  });
  assert.equal((variantSubmit.body as { ok: boolean }).ok, true);
  assert.deepEqual(await worker.readSubmitted(), {
    method: "anchor-onclick",
    user: "alice",
    pw: "secret",
  });

  // 3. Plain <a href="/signin">Sign in</a> without onclick is NEVER selected as submitEl.
  await worker.setPage("nav-link-no-onclick");
  const navInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const navForm = (navInspect.body as {
    form: { signature: string; submitLabel: string | null } | null;
  }).form;
  assert.ok(navForm);
  assert.equal(navForm.submitLabel, null, "plain navigation link must not be chosen as submit button");
  const navSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: navForm.signature,
    values: [{ id: "ego-field-0", value: "pw" }],
    submit: true,
  });
  assert.equal((navSubmit.body as { ok: boolean }).ok, true);
  assert.deepEqual(await worker.readSubmitted(), { method: "requestSubmit-ok", pw: "pw" });

  // 4. <input type="button" onclick="..." value="로그인"> is detected and clicked.
  await worker.setPage("input-button-submit");
  const btnInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const btnForm = (btnInspect.body as {
    form: { signature: string; submitLabel: string | null } | null;
  }).form;
  assert.ok(btnForm);
  assert.equal(btnForm.submitLabel, "로그인");
  await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: btnForm.signature,
    values: [{ id: "ego-field-0", value: "pw2" }],
    submit: true,
  });
  assert.deepEqual(await worker.readSubmitted(), { method: "input-button", pw: "pw2" });
});

test("inline image CAPTCHA is captured via clipped screenshot, refreshed safely, submitted, and interactive CAPTCHA stays live screen", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. ASUSWRT login form with image CAPTCHA + captcha_text + refresh control + onclick submit.
  await worker.setPage("asus-image-captcha-login");
  await worker.setSpaces([{ id: 1, name: "router", ownership: "agentDelegatedToUser" }]);

  const inspected = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  assert.equal(inspected.status, 200);
  const serialized = JSON.stringify(inspected.body);
  assert.equal(serialized.includes("SECRET_CAPTCHA_TOKEN"), false, "never leaks captcha img src URL");
  assert.equal(serialized.includes("SECRET_COOKIE"), false, "never leaks cookies");

  const form = (inspected.body as {
    form: {
      signature: string;
      isAuthForm: boolean;
      hasOAuthOrCaptcha: boolean;
      submitLabel: string | null;
      fields: Array<{ id: string; kind: string; label: string }>;
      captchaImage?: {
        mimeType: string;
        dataBase64: string;
        width: number;
        height: number;
        fieldId: string | null;
        canRefresh: boolean;
      } | null;
    } | null;
    targetId: string | null;
  }).form;
  assert.ok(form);
  assert.equal(form.isAuthForm, true);
  assert.equal(form.hasOAuthOrCaptcha, false, "inline image CAPTCHA without interactive challenge does not set hasOAuthOrCaptcha");
  assert.equal(form.submitLabel, "로그인");
  assert.equal(form.fields.length, 3);
  assert.equal(form.fields[2].kind, "captcha");
  assert.ok(form.captchaImage, "must capture cropped CAPTCHA preview image");
  assert.equal(form.captchaImage.mimeType, "image/png");
  assert.match(Buffer.from(form.captchaImage.dataBase64, "base64").toString("utf8"), /^CAPTCHA_V1_/);
  assert.equal(form.captchaImage.width, 140);
  assert.equal(form.captchaImage.height, 48);
  assert.equal(form.captchaImage.fieldId, "ego-field-2");
  assert.equal(form.captchaImage.canRefresh, true);

  const clipCall = worker.calls().find((call) => call.method === "Page.captureScreenshot" && Boolean(call.params?.clip));
  assert.ok(clipCall, "uses CDP Page.captureScreenshot with clip");
  assert.deepEqual(clipCall.params?.clip, { x: 24, y: 180, width: 140, height: 48, scale: 2 });

  // 2. Refresh CAPTCHA in inline mode updates image and restores agentDelegatedToUser ownership.
  const refreshed = await worker.request("POST", "/form/refresh-captcha", {
    spaceId: 1,
    targetId: "t1",
    signature: form.signature,
    mode: "inline",
  });
  assert.equal(refreshed.status, 200);
  const refreshedBody = refreshed.body as {
    ok: boolean;
    form: { signature: string; captchaImage?: { dataBase64: string } | null } | null;
  };
  assert.equal(refreshedBody.ok, true);
  assert.equal(refreshedBody.form?.signature, form.signature);
  assert.match(
    Buffer.from(refreshedBody.form?.captchaImage?.dataBase64 ?? "", "base64").toString("utf8"),
    /^CAPTCHA_V2_/,
  );
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agentDelegatedToUser");

  // 3. Submitting wrong CAPTCHA stays on login form (completed: false) and returns newly rotated CAPTCHA image
  // without capturing redundant screenshots during settle polling.
  const shotsBeforeWrong = worker.count("Page.captureScreenshot");
  const wrongSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: form.signature,
    values: [
      { id: "ego-field-0", value: "admin" },
      { id: "ego-field-1", value: "pw" },
      { id: "ego-field-2", value: "0000" },
    ],
    submit: true,
    mode: "inline",
  });
  assert.equal(wrongSubmit.status, 200);
  const wrongBody = wrongSubmit.body as {
    ok: boolean;
    completed?: boolean;
    form: { captchaImage?: { dataBase64: string } | null } | null;
  };
  assert.equal(wrongBody.ok, true);
  assert.equal(wrongBody.completed, false);
  assert.match(
    Buffer.from(wrongBody.form?.captchaImage?.dataBase64 ?? "", "base64").toString("utf8"),
    /^CAPTCHA_V3_/,
  );
  assert.ok(
    worker.count("Page.captureScreenshot") - shotsBeforeWrong <= 2,
    "settle polling must not capture redundant CAPTCHA screenshots on every poll tick",
  );
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agentDelegatedToUser");

  // 4. Submitting correct CAPTCHA completes login and returns ownership to agent.
  const rightSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: form.signature,
    values: [
      { id: "ego-field-0", value: "admin" },
      { id: "ego-field-1", value: "pw" },
      { id: "ego-field-2", value: "4829" },
    ],
    submit: true,
    mode: "inline",
  });
  assert.equal(rightSubmit.status, 200);
  assert.equal((rightSubmit.body as { ok: boolean; completed?: boolean }).ok, true);
  assert.equal((rightSubmit.body as { completed?: boolean }).completed, true);
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agent");

  // 5. Oversized CAPTCHA image (>96 KB base64) is rejected and falls back to hasOAuthOrCaptcha: true.
  await worker.setPage("asus-image-captcha-login");
  await worker.setSpaces([{ id: 1, name: "router", ownership: "agent" }]);
  await worker.setFixedShot("A".repeat(100 * 1024));
  const oversized = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const oversizedForm = (oversized.body as {
    form: { hasOAuthOrCaptcha: boolean; captchaImage?: unknown } | null;
  }).form;
  assert.ok(oversizedForm);
  assert.equal(oversizedForm.captchaImage ?? null, null, "oversized image must be dropped");
  assert.equal(oversizedForm.hasOAuthOrCaptcha, true, "falls back to Live Screen hint when image capture fails");
  await worker.setFixedShot(null);

  // 6. Interactive reCAPTCHA / Turnstile / data-sitekey NEVER produces captchaImage, keeps hasOAuthOrCaptcha: true, and sets requiresLiveScreen: true.
  await worker.setPage("interactive-recaptcha-login");
  const recaptchaResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const recaptchaForm = (recaptchaResp.body as {
    form: { hasOAuthOrCaptcha: boolean; requiresLiveScreen?: boolean; captchaImage?: unknown } | null;
  }).form;
  assert.ok(recaptchaForm);
  assert.equal(recaptchaForm.hasOAuthOrCaptcha, true);
  assert.equal(recaptchaForm.requiresLiveScreen, true);
  assert.equal(recaptchaForm.captchaImage ?? null, null);
});

test("security guards reject cross-origin/unsafe anchors, trap refresh controls, off-screen CAPTCHAs, and support async-enabled detached buttons", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. Rejects external <a role=button>, cross-origin formaction, Google OAuth, and Cancel; picks real onclick div and blurs input.
  await worker.setPage("security-trap-submit");
  const trapInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const trapForm = (trapInspect.body as {
    form: { signature: string; submitLabel: string | null; hasOAuthOrCaptcha: boolean } | null;
  }).form;
  assert.ok(trapForm);
  assert.equal(trapForm.submitLabel, "로그인");
  assert.equal(trapForm.hasOAuthOrCaptcha, true, "Korean Google OAuth button is detected");
  const trapSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: trapForm.signature,
    values: [
      { id: "ego-field-0", value: "admin" },
      { id: "ego-field-1", value: "pw-secret" },
    ],
    submit: true,
  });
  assert.equal((trapSubmit.body as { ok: boolean }).ok, true);
  assert.deepEqual(await worker.readSubmitted(), {
    method: "real-login-ok",
    user: "admin",
    pw: "pw-secret",
    pwBlurred: true,
  });

  // 2. Rejects <a href="/logout"> and <button type="submit">변경</button> as CAPTCHA refresh controls.
  await worker.setPage("security-trap-captcha");
  const capTrap = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const capTrapForm = (capTrap.body as {
    form: { signature: string; captchaImage?: { canRefresh: boolean } | null } | null;
  }).form;
  assert.ok(capTrapForm?.captchaImage);
  assert.equal(capTrapForm.captchaImage.canRefresh, false, "unsafe logout/submit refresh traps must not be selectable");

  // 3. Rejects off-screen negative-coordinate CAPTCHA boxes instead of clamping to (0, 0).
  await worker.setPage("offscreen-captcha");
  const offscreen = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const offscreenForm = (offscreen.body as {
    form: { hasOAuthOrCaptcha: boolean; captchaImage?: unknown } | null;
  }).form;
  assert.ok(offscreenForm);
  assert.equal(offscreenForm.captchaImage ?? null, null);
  assert.equal(offscreenForm.hasOAuthOrCaptcha, true);

  // 4. Detached SPA login skips <nav> button and clicks nearby <div class="login-btn"> after async enable post-fill.
  await worker.setPage("async-enable-detached-login");
  const asyncInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const asyncForm = (asyncInspect.body as {
    form: { signature: string; isAuthForm: boolean; submitLabel: string | null } | null;
  }).form;
  assert.ok(asyncForm);
  assert.equal(asyncForm.isAuthForm, true);
  assert.equal(asyncForm.submitLabel, null, "nav button skipped and disabled login-btn excluded before fill");

  const asyncSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: asyncForm.signature,
    values: [
      { id: "ego-field-0", value: "nas-admin" },
      { id: "ego-field-1", value: "nas-pass" },
    ],
    submit: true,
  });
  assert.equal((asyncSubmit.body as { ok: boolean; submitted: boolean; url: string }).ok, true);
  assert.equal((asyncSubmit.body as { submitted: boolean }).submitted, true);
  assert.equal((asyncSubmit.body as { url: string }).url, "https://nas.example.test/desktop");
  assert.deepEqual(await worker.readSubmitted(), {
    method: "detached-async-btn",
    user: "nas-admin",
    pw: "nas-pass",
  });

  // 5. Delayed CAPTCHA image reload waits until img.complete === true instead of exiting early at 180ms.
  await worker.setPage("delayed-captcha-refresh");
  const slowCapInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const slowCapForm = (slowCapInspect.body as {
    form: { signature: string; captchaImage?: { dataBase64: string; canRefresh: boolean } | null } | null;
  }).form;
  assert.ok(slowCapForm?.captchaImage);
  assert.equal(slowCapForm.captchaImage.canRefresh, true);
  assert.match(Buffer.from(slowCapForm.captchaImage.dataBase64, "base64").toString("utf8"), /^CAPTCHA_V1_/);
  const slowCapRefreshed = await worker.request("POST", "/form/refresh-captcha", {
    spaceId: 1,
    targetId: "t1",
    signature: slowCapForm.signature,
    mode: "controlled",
  });
  const slowRefreshedBody = slowCapRefreshed.body as {
    ok: boolean;
    form: { captchaImage?: { dataBase64: string } | null } | null;
  };
  assert.equal(slowRefreshedBody.ok, true);
  assert.match(
    Buffer.from(slowRefreshedBody.form?.captchaImage?.dataBase64 ?? "", "base64").toString("utf8"),
    /^CAPTCHA_V2_/,
  );

  // 6. Inline submit landing on a standalone image CAPTCHA gate NEVER completes prematurely or wakes agent.
  await worker.setPage("login-to-standalone-captcha");
  await worker.setSpaces([{ id: 1, name: "gate", ownership: "agentDelegatedToUser" }]);
  const gateInspect = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  const gateSig = (gateInspect.body as { form: { signature: string } }).form.signature;
  const gateSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: gateSig,
    values: [{ id: "ego-field-0", value: "pw" }],
    submit: true,
    mode: "inline",
  });
  const gateBody = gateSubmit.body as {
    ok: boolean;
    completed?: boolean;
    form: { isAuthForm: boolean; captchaImage?: { dataBase64: string } | null } | null;
  };
  assert.equal(gateBody.ok, true);
  assert.equal(gateBody.completed, false, "standalone image CAPTCHA gate must keep waiting ownership");
  assert.equal(gateBody.form?.isAuthForm, true);
  assert.ok(gateBody.form?.captchaImage);
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agentDelegatedToUser");

  // 7. Nested unsafe anchor traps, wrapper-around-link, aria-label OAuth, and <input type=image> refresh are blocked,
  // while outer priority-2 onclick div wrapping a btn-text span keeps priority 2 and clicks outer div.
  await worker.setPage("nested-unsafe-anchor-traps");
  await worker.setSpaces([{ id: 1, name: "safe2", ownership: "agent" }]);
  const nestedInspect = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const nestedForm = (nestedInspect.body as {
    form: { signature: string; submitLabel: string | null; captchaImage?: { canRefresh: boolean } | null } | null;
  }).form;
  assert.ok(nestedForm);
  assert.equal(nestedForm.submitLabel, "로그인");
  assert.equal(nestedForm.captchaImage?.canRefresh, false, "<input type=image> must not be selected as refresh control");
  const nestedSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: nestedForm.signature,
    values: [{ id: "ego-field-0", value: "pw-nested" }],
    submit: true,
  });
  assert.equal((nestedSubmit.body as { ok: boolean }).ok, true);
  assert.deepEqual(await worker.readSubmitted(), { method: "outer-priority2-ok", pw: "pw-nested" });

  // 8. Positive far-offscreen CAPTCHA image is rejected and sets requiresLiveScreen: true.
  await worker.setPage("positive-offscreen-captcha");
  const posOff = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const posOffForm = (posOff.body as {
    form: { hasOAuthOrCaptcha: boolean; requiresLiveScreen?: boolean; captchaImage?: unknown } | null;
  }).form;
  assert.ok(posOffForm);
  assert.equal(posOffForm.captchaImage ?? null, null);
  assert.equal(posOffForm.hasOAuthOrCaptcha, true);
  assert.equal(posOffForm.requiresLiveScreen, true);
});

test("screencast divides deviceWidth/Height by pageScaleFactor, settle uses crisp quality, and tap nudges + inspects iframe editors", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1&quality=68", events);
  t.after(() => sse.close());
  await waitFor(() => events.some((event) => event.type === "frame"), 5000, "initial settle");

  // Settle capture boosts JPEG quality above streaming motion frames for crisp text.
  const firstShot = worker.calls().find((call) => call.method === "Page.captureScreenshot");
  assert.equal(firstShot?.params?.quality, 88);

  // Desktop 1160px page shrunk into 393x700 mobile viewport (pageScaleFactor ~ 0.3388)
  // must report true CSS viewport dimensions (~1160x2066) so taps map accurately.
  worker.emitFrame("SCALED1", {
    mimeType: "image/jpeg",
    deviceWidth: 393,
    deviceHeight: 700,
    pageScaleFactor: 393 / 1160,
  });
  await waitFor(() => events.some((event) => event.dataBase64 === "SCALED1"), 5000, "scaled frame");
  const scaled = events.find((event) => event.dataBase64 === "SCALED1")!;
  assert.ok(Math.abs((scaled.width ?? 0) - 1160) < 0.5);
  assert.ok(Math.abs((scaled.height ?? 0) - (700 * 1160) / 393) < 0.5);

  // Tapping a same-origin contenteditable WYSIWYG editor iframe detects editable=true and nudges capture.
  await waitFor(() => worker.count("Page.captureScreenshot") >= 2, 5000, "post-scaled settle");
  const shotsBeforeTap = worker.count("Page.captureScreenshot");
  const tapResp = await worker.request("POST", "/input/tap", {
    spaceId: 1, targetId: "t1", x: 8, y: 120, clickCount: 1,
  });
  assert.deepEqual(tapResp, {
    status: 200,
    body: { ok: true, focusedInput: { editable: true, inputType: "text", placeholder: null } },
  });
  await waitFor(() => worker.count("Page.captureScreenshot") > shotsBeforeTap, 5000, "tap nudge capture");
});

test("post composers are not misclassified as auth forms and hidden decoy passwords/rich labels are handled cleanly", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. Forum post composer with nickname, delete password, CAPTCHA, subject, and editor iframe is NOT an auth form.
  await worker.setPage("dcinside-post-composer");
  const composerResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(composerResp.status, 200);
  const composerForm = (composerResp.body as {
    form: { isAuthForm: boolean; hasOAuthOrCaptcha: boolean; requiresLiveScreen?: boolean; captchaImage?: unknown } | null;
  }).form;
  assert.ok(composerForm);
  assert.equal(composerForm.isAuthForm, false, "post composer with editor iframe + subject must not activate QuickFill");
  assert.equal(composerForm.hasOAuthOrCaptcha, false, "post composer CAPTCHA must not block inline login completion");
  assert.equal(composerForm.requiresLiveScreen, undefined);
  assert.equal(composerForm.captchaImage ?? null, null);

  // 2. Login form filters out wrapper/clip-path/1x1/opacity-0/offscreen password decoys, ignores alerts/email chips,
  //    preserves readable long attribute names, and uses sibling/<dt>/title/localized labels.
  await worker.setPage("decoy-passwords-and-rich-labels");
  const richResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(richResp.status, 200);
  const richForm = (richResp.body as {
    form: {
      isAuthForm: boolean;
      fields: Array<{ kind: string; label: string; fallbackKind?: string }>;
    } | null;
  }).form;
  assert.ok(richForm);
  assert.equal(richForm.isAuthForm, true);
  assert.equal(richForm.fields.length, 5, "all six decoy password traps must be excluded");
  assert.equal(richForm.fields[0].label, "회사명");
  assert.equal(richForm.fields[1].label, "부서 코드");
  assert.equal(richForm.fields[2].label, "사번");
  assert.equal(richForm.fields[3].label, "organizationName", "alert banner ignored and pure-letter attribute name preserved");
  assert.equal(richForm.fields[4].kind, "password");
  assert.equal(richForm.fields[4].label, "", "email chip ignored and generic raw name='password' yields to localized fallbackKind");
  assert.equal(richForm.fields[4].fallbackKind, "password");

  // 3. Real MFA form with a large non-editor iframe (Duo) and interactive opacity-0 OTP overlay stays isAuthForm=true.
  await worker.setPage("login-with-duo-iframe-and-opacity-otp");
  const mfaResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(mfaResp.status, 200);
  const mfaForm = (mfaResp.body as {
    form: { isAuthForm: boolean; fields: Array<{ kind: string }> } | null;
  }).form;
  assert.ok(mfaForm);
  assert.equal(mfaForm.isAuthForm, true, "non-editor MFA iframe must not suppress auth classification");
  assert.equal(mfaForm.fields.length, 1);
  assert.equal(mfaForm.fields[0].kind, "otp");
});

test("stale Page.getLayoutMetrics across viewportEpoch never poisons dimensions or captures a stale screenshot", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.hold("Page.getLayoutMetrics");
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());

  await waitFor(() => worker.count("Page.getLayoutMetrics") === 1, 5000, "initial layout metrics call");
  assert.equal(worker.count("Page.captureScreenshot"), 0);

  // Switching to mobile emulation bumps viewportEpoch while the desktop getLayoutMetrics is still in flight.
  const emuResp = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=mobile&width=390&height=660");
  assert.equal(emuResp.status, 200);

  // Release the held desktop metrics; stale metrics must be discarded and re-queried for the mobile epoch.
  await worker.release("Page.getLayoutMetrics");
  await waitFor(() => events.some((event) => event.type === "frame"), 5000, "fresh mobile frame");
  await sleep(80);

  const frames = events.filter((event) => event.type === "frame");
  assert.equal(frames.length, 1);
  assert.equal(frames[0].width, 390);
  assert.equal(frames[0].height, 660);
  assert.equal(worker.count("Page.getLayoutMetrics"), 2);
  assert.equal(worker.count("Page.captureScreenshot"), 1);
});

test("sr-only labels, axis-matched overflow, sibling filters, framework names, and se2 boundary work cleanly", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. overflow-x: clip with height 0 keeps visible children; .sr-only label registers while display:none does not;
  //    인증번호 / 비밀번호 확인 sibling labels are kept; err_msg and standalone 로그인 are skipped;
  //    use2/phase2/base2 iframe does NOT suppress auth; framework syntax names fall back cleanly.
  await worker.setPage("sr-only-labels-and-overflow-axis");
  const resp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(resp.status, 200);
  const form = (resp.body as {
    form: {
      isAuthForm: boolean;
      fields: Array<{ kind: string; label: string; fallbackKind?: string }>;
    } | null;
  }).form;
  assert.ok(form, "overflow-x: clip with height 0 must not skip visible child form");
  assert.equal(form.isAuthForm, true, "use2/phase2/base2 iframe must not trigger se2 editor composer hint");
  assert.equal(form.fields.length, 6);
  assert.equal(form.fields[0].label, "아이디", ".sr-only / .blind label[for] must still label its input");
  assert.equal(form.fields[1].kind, "password");
  assert.equal(form.fields[1].label, "", "display:none label and user[password] must fall back to fallbackKind");
  assert.equal(form.fields[1].fallbackKind, "password");
  assert.equal(form.fields[2].kind, "username");
  assert.equal(form.fields[2].label, "", "err_msg sibling skipped and spaced user_id yields to fallbackKind");
  assert.equal(form.fields[2].fallbackKind, "username");
  assert.equal(form.fields[3].label, "인증번호", "valid sibling label 인증번호 must not be filtered as submit caption");
  assert.equal(form.fields[4].label, "비밀번호 확인", "valid sibling label 비밀번호 확인 must not be filtered as submit caption");
  assert.equal(form.fields[5].label, "companyCode", "standalone 로그인 skipped, user[company] skipped, falls through to clean id");

  // 2. Framework wire names (JSF colon, dot path, ASP.NET $) fall back to fallbackKind without leaking syntax.
  await worker.setPage("framework-wire-names-login");
  const fwResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(fwResp.status, 200);
  const fwForm = (fwResp.body as {
    form: {
      isAuthForm: boolean;
      fields: Array<{ kind: string; label: string; fallbackKind?: string }>;
    } | null;
  }).form;
  assert.ok(fwForm);
  assert.equal(fwForm.isAuthForm, true);
  assert.deepEqual(
    fwForm.fields.map((f) => ({ kind: f.kind, label: f.label, fallbackKind: f.fallbackKind })),
    [
      { kind: "email", label: "", fallbackKind: "email" },
      { kind: "password", label: "", fallbackKind: "password" },
      { kind: "password", label: "", fallbackKind: "password" },
      { kind: "password", label: "", fallbackKind: "password" },
    ],
  );

  // 3. Genuine /se2/ editor iframe still classifies a post form as a non-auth composer.
  await worker.setPage("se2-editor-composer");
  const se2Resp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(se2Resp.status, 200);
  const se2Form = (se2Resp.body as { form: { isAuthForm: boolean } | null }).form;
  assert.ok(se2Form);
  assert.equal(se2Form.isAuthForm, false);
});

test("header mini-login alongside DCInside Summernote composer is suppressed and closed-shadow Turnstile blocks submit", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // Bug 1: Page with BOTH a header/gnb mini-login <form> AND a DCInside-style write <form>
  // (#gall_nick_name, #password, #code, #subject, .note-editable Summernote div).
  await worker.setPage("header-mini-login-and-dcinside-composer");
  const composerResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(composerResp.status, 200);
  const composerForm = (composerResp.body as {
    form: {
      isAuthForm: boolean;
      hasOAuthOrCaptcha: boolean;
      requiresLiveScreen?: boolean;
      captchaImage?: unknown;
    } | null;
  }).form;
  assert.ok(composerForm);
  assert.equal(composerForm.isAuthForm, false, "header mini-login on a post composer page must not activate QuickFill");
  assert.equal(composerForm.hasOAuthOrCaptcha, false, "composer CAPTCHA must not flag OAuth/CAPTCHA");
  assert.equal(composerForm.requiresLiveScreen, undefined);
  assert.equal(composerForm.captchaImage ?? null, null);

  // Bug 2: Login page with image CAPTCHA AND closed-shadow Turnstile hidden response input
  // (no visible iframe): forces Live Screen, omits captchaImage, and blocks server-side submit.
  await worker.setPage("closed-shadow-turnstile-and-image-captcha");
  const turnstileResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  assert.equal(turnstileResp.status, 200);
  const turnstileForm = (turnstileResp.body as {
    form: {
      signature: string;
      isAuthForm: boolean;
      hasOAuthOrCaptcha: boolean;
      requiresLiveScreen?: boolean;
      captchaImage?: unknown;
    } | null;
  }).form;
  assert.ok(turnstileForm);
  assert.equal(turnstileForm.isAuthForm, true);
  assert.equal(turnstileForm.hasOAuthOrCaptcha, true);
  assert.equal(turnstileForm.requiresLiveScreen, true);
  assert.equal(turnstileForm.captchaImage ?? null, null, "image CAPTCHA preview must not be offered alongside Turnstile");

  const controlledReject = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: turnstileForm.signature,
    values: [
      { id: "ego-field-0", value: "alice" },
      { id: "ego-field-1", value: "secret" },
    ],
    submit: true,
    mode: "controlled",
  });
  assert.equal(controlledReject.status, 200);
  const controlledBody = controlledReject.body as {
    ok: boolean;
    submitted: boolean;
    reason?: string;
  };
  assert.equal(controlledBody.ok, false);
  assert.equal(controlledBody.submitted, false);
  assert.equal(controlledBody.reason, "requires_live_screen");
  assert.equal(await worker.readSubmitted(), null, "submit button must never be clicked when requiresLiveScreen is true");

  // Inline mode also rejects with requires_live_screen, completed: false, and restores waiting ownership.
  await worker.setSpaces([{ id: 1, name: "portal", ownership: "agentDelegatedToUser" }]);
  const inlineReject = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: turnstileForm.signature,
    values: [
      { id: "ego-field-0", value: "alice" },
      { id: "ego-field-1", value: "secret" },
    ],
    submit: true,
    mode: "inline",
  });
  assert.equal(inlineReject.status, 200);
  const inlineBody = inlineReject.body as {
    ok: boolean;
    submitted: boolean;
    completed?: boolean;
    reason?: string;
  };
  assert.equal(inlineBody.ok, false);
  assert.equal(inlineBody.submitted, false);
  assert.equal(inlineBody.completed, false);
  assert.equal(inlineBody.reason, "requires_live_screen");
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agentDelegatedToUser");
  assert.equal(await worker.readSubmitted(), null);
});

test("inline QuickFill submit with sync alert() or post-submit eval failure never returns completed: true", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // Bug 2b (part 1): Inline submit click triggers a synchronous JS alert() that holds Runtime.callFunctionOn.
  await worker.setPage("inline-submit-sync-alert");
  await worker.setSpaces([{ id: 1, name: "alert-login", ownership: "agentDelegatedToUser" }]);
  const alertInspect = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  assert.equal(alertInspect.status, 200);
  const alertSig = (alertInspect.body as { form: { signature: string } }).form.signature;

  const submitStartedAt = Date.now();
  const alertSubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: alertSig,
    values: [
      { id: "ego-field-0", value: "bob" },
      { id: "ego-field-1", value: "wrong-pw" },
    ],
    submit: true,
    mode: "inline",
  });
  const submitElapsedMs = Date.now() - submitStartedAt;
  assert.equal(alertSubmit.status, 200);
  assert.ok(submitElapsedMs < 1500, `sync alert submit must return promptly (<1500ms), took ${submitElapsedMs}ms`);
  const alertBody = alertSubmit.body as {
    ok: boolean;
    submitted: boolean;
    completed?: boolean;
    reason?: string;
  };
  assert.equal(alertBody.ok, false);
  assert.equal(alertBody.submitted, true);
  assert.equal(alertBody.completed, false);
  assert.equal(alertBody.reason, "dialog_open");
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agentDelegatedToUser");

  // Opening SSE /events immediately publishes state.dialog with the recorded alert message.
  await worker.setSpaces([{ id: 1, name: "alert-login", ownership: "agent" }]);
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());
  await waitFor(
    () => events.some((event) => event.type === "state" && event.dialog !== null && event.dialog !== undefined),
    5000,
    "state event carrying recorded sync alert dialog",
  );
  const dialogState = events.find((event) => event.type === "state" && event.dialog != null);
  assert.deepEqual(dialogState?.dialog, {
    kind: "alert",
    message: "아이디 또는 비밀번호가 올바르지 않습니다.",
    defaultValue: null,
  });

  // Dismissing the dialog clears state.dialog and unblocks the target cleanly.
  const dismissResp = await worker.request("POST", "/cdp", {
    spaceId: 1,
    targetId: "t1",
    method: "Page.handleJavaScriptDialog",
    params: { accept: true },
  });
  assert.equal(dismissResp.status, 200);
  await waitFor(
    () => events.filter((event) => event.type === "state").at(-1)?.dialog === null,
    5000,
    "state dialog cleared after dismissal",
  );
  sse.close();

  // Bug 2b (part 2): Inline submit whose post-submit Runtime.evaluate fails returns page_busy and restores waiting.
  await worker.setPage("inline-submit-eval-fails");
  await worker.setSpaces([{ id: 1, name: "busy-login", ownership: "agentDelegatedToUser" }]);
  const busyInspect = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  assert.equal(busyInspect.status, 200);
  const busySig = (busyInspect.body as { form: { signature: string } }).form.signature;

  const busySubmit = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: busySig,
    values: [{ id: "ego-field-0", value: "pw-busy" }],
    submit: true,
    mode: "inline",
  });
  assert.equal(busySubmit.status, 200);
  const busyBody = busySubmit.body as {
    ok: boolean;
    submitted: boolean;
    completed?: boolean;
    reason?: string;
  };
  assert.equal(busyBody.ok, false);
  assert.equal(busyBody.submitted, true);
  assert.equal(busyBody.completed, false);
  assert.equal(busyBody.reason, "page_busy");
  assert.equal((await worker.readEgoState()).spaces[0].ownership, "agentDelegatedToUser");
});

test("pre-existing JS dialog survives Page.enable timeout, bounds emulation and tap, and resumes after dismissal", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // Bug 3 & 4: Simulate a tab with a pre-existing alert where Page.enable hangs on initial attach
  // while Page.startScreencast and Page.getNavigationHistory succeed.
  await worker.setPage("preexisting-dialog-page");
  await worker.setPreexistingDialog(true);

  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());

  await waitFor(
    () => events.some((event) => event.type === "state" && event.dialog != null),
    5000,
    "initial state with synthesized dialog and history metadata",
  );
  assert.equal(events.some((event) => event.type === "error"), false, "openStream must not emit an error event");
  const initialState = events.find((event) => event.type === "state" && event.dialog != null);
  assert.equal(initialState?.url, "https://board.example.test/write");
  assert.equal(initialState?.title, "Board Write");
  assert.deepEqual(initialState?.dialog, { kind: "alert", message: "", defaultValue: null });

  // Wait past SETTLE_FIRST_MS (180ms) and confirm blocking Page.captureScreenshot is skipped.
  await sleep(300);
  assert.equal(worker.count("Page.captureScreenshot"), 0, "captureScreenshot must be skipped while dialog is open");
  assert.equal(worker.count("Page.enable"), 1);

  // /emulation mobile override is skipped cleanly without calling Emulation.setDeviceMetricsOverride.
  const emuStartedAt = Date.now();
  const emuResp = await worker.request("GET", "/emulation?spaceId=1&targetId=t1&preset=mobile&width=390&height=660");
  assert.equal(emuResp.status, 200);
  assert.deepEqual(emuResp.body, { ok: true, preset: "mobile" });
  assert.ok(Date.now() - emuStartedAt < 500, "/emulation must return immediately while dialog is open");
  assert.equal(worker.count("Emulation.setDeviceMetricsOverride"), 0);

  // /input/tap returns immediately without hanging or dispatching mouse events.
  const tapStartedAt = Date.now();
  const tapResp = await worker.request("POST", "/input/tap", {
    spaceId: 1,
    targetId: "t1",
    x: 100,
    y: 120,
    clickCount: 1,
  });
  assert.equal(tapResp.status, 200);
  assert.deepEqual(tapResp.body, {
    ok: true,
    focusedInput: { editable: false, inputType: "text", placeholder: null },
  });
  assert.ok(Date.now() - tapStartedAt < 500, "/input/tap must return immediately while dialog is open");
  assert.equal(worker.count("Input.dispatchMouseEvent"), 0);

  // POST /cdp Page.handleJavaScriptDialog dismisses the dialog, clears state.dialog,
  // re-runs Page.enable, and resumes normal Page.captureScreenshot frames.
  const dismissResp = await worker.request("POST", "/cdp", {
    spaceId: 1,
    targetId: "t1",
    method: "Page.handleJavaScriptDialog",
    params: { accept: true },
  });
  assert.equal(dismissResp.status, 200);

  await waitFor(
    () => events.filter((event) => event.type === "state").at(-1)?.dialog === null,
    5000,
    "state.dialog cleared after Page.handleJavaScriptDialog",
  );
  await waitFor(() => worker.count("Page.enable") >= 2, 5000, "Page.enable re-run after dialog dismissal");
  await waitFor(
    () => worker.count("Page.captureScreenshot") >= 1 && events.some((event) => event.type === "frame"),
    5000,
    "normal captureScreenshot frame resumed after dialog dismissal",
  );
  assert.equal(events.some((event) => event.type === "error"), false, "no error events throughout dialog recovery");
});

test("cross-space Page.handleJavaScriptDialog rejects unowned targetId with 404 and never attaches", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // Unowned targetId must fall through to withSpace ownership check and return 404 without attaching.
  const spoofed = await worker.request("POST", "/cdp", {
    spaceId: 1,
    targetId: "foreign-space-tab-99",
    method: "Page.handleJavaScriptDialog",
    params: { accept: true },
  });
  assert.equal(spoofed.status, 404);
  assert.deepEqual(spoofed.body, { error: "target_not_in_space" });
  assert.equal(worker.count("Target.attachToTarget"), 0, "must never attach to an unowned targetId");
  assert.equal(worker.count("Page.handleJavaScriptDialog"), 0, "must never forward dialog dismissal to an unowned target");

  // Non-timeout Page.enable failure on openStream fails cleanly with error event instead of synthesizing a dialog.
  await worker.failCdp("Page.enable");
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());
  await waitFor(
    () => events.some((event) => event.type === "error" && event.code === "attach"),
    5000,
    "attach error on non-timeout Page.enable failure",
  );
  assert.equal(events.some((event) => event.type === "state" && event.dialog != null), false);
});

test("phantom Page.enable timeout followed by No dialog is showing does not re-synthesize dialog loop", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // Frozen/slow tab: Page.enable times out AND Page.handleJavaScriptDialog reports "No dialog is showing".
  await worker.setPage("preexisting-dialog-page");
  await worker.setPreexistingDialog(true);
  await worker.setNoDialogOnHandle(true);

  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());

  await waitFor(
    () => events.some((event) => event.type === "state" && event.dialog != null),
    5000,
    "initial synthesized dialog state",
  );

  const dismissResp = await worker.request("POST", "/cdp", {
    spaceId: 1,
    targetId: "t1",
    method: "Page.handleJavaScriptDialog",
    params: { accept: true },
  });
  assert.equal(dismissResp.status, 200);
  assert.deepEqual(dismissResp.body, { result: null });

  await waitFor(
    () => events.filter((event) => event.type === "state").at(-1)?.dialog === null,
    5000,
    "dialog cleared immediately on No dialog is showing",
  );
  // Wait past follow-up Page.enable timeout (2000ms) and confirm no phantom dialog is re-synthesized.
  await waitFor(() => worker.count("Page.enable") >= 2, 5000, "follow-up Page.enable attempted");
  await sleep(2300);
  const states = events.filter((event) => event.type === "state");
  assert.equal(states.at(-1)?.dialog, null, "noDialog dismissal must never re-synthesize a phantom dialog");
});

test("externally dismissed openDialogs recovers automatically on POST /form/inspect and openStream", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. Trigger sync alert via inline submit so openDialogs records the dialog.
  await worker.setPage("inline-submit-sync-alert");
  await worker.setSpaces([{ id: 1, name: "ext-dismiss", ownership: "agentDelegatedToUser" }]);
  const firstInspect = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  const sig = (firstInspect.body as { form: { signature: string } }).form.signature;

  const submitRes = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: sig,
    values: [
      { id: "ego-field-0", value: "carol" },
      { id: "ego-field-1", value: "pw1" },
    ],
    submit: true,
    mode: "inline",
  });
  assert.equal((submitRes.body as { reason?: string }).reason, "dialog_open");

  // While dialog is genuinely open, POST /form/inspect liveness probe times out and returns form: null.
  const whileOpenInspect = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  assert.equal(whileOpenInspect.status, 200);
  assert.equal((whileOpenInspect.body as { form: unknown }).form, null);

  // User dismisses dialog externally on desktop; next POST /form/inspect probes JS thread, clears openDialogs, and succeeds.
  await worker.dismissDialogExternally();
  const recoveredInspect = await worker.request("POST", "/form/inspect", { spaceId: 1 });
  assert.equal(recoveredInspect.status, 200);
  const recoveredForm = (recoveredInspect.body as { form: { isAuthForm: boolean; signature: string } | null }).form;
  assert.ok(recoveredForm, "externally dismissed dialog must not permanently poison /form/inspect");
  assert.equal(recoveredForm.isAuthForm, true);

  // 2. Trigger another sync alert, dismiss externally, then open SSE /events and verify openStream auto-clears stale dialog.
  const submitRes2 = await worker.request("POST", "/form/submit", {
    spaceId: 1,
    targetId: "t1",
    signature: recoveredForm.signature,
    values: [
      { id: "ego-field-0", value: "carol" },
      { id: "ego-field-1", value: "pw2" },
    ],
    submit: true,
    mode: "inline",
  });
  assert.equal((submitRes2.body as { reason?: string }).reason, "dialog_open");
  await worker.dismissDialogExternally();

  await worker.setSpaces([{ id: 1, name: "ext-dismiss", ownership: "agent" }]);
  const events: WorkerEvent[] = [];
  const sse = worker.openSse("spaceId=1&targetId=t1", events);
  t.after(() => sse.close());
  await waitFor(
    () => events.some((event) => event.type === "state" && event.dialog === null && event.form != null),
    5000,
    "openStream cleared stale openDialogs and published live form state",
  );
  assert.equal(events.some((event) => event.type === "state" && event.dialog != null), false);
  await waitFor(() => events.some((event) => event.type === "frame"), 5000, "frames resume cleanly");
});

test("modal dialog login, login-sidebar, /author/write route, split aside login, and hidden Turnstile modals classify accurately", async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  // 1. Modal <dialog> login over a page with a large comment <textarea> stays isAuthForm: true.
  await worker.setPage("modal-dialog-login-over-comment-textarea");
  const modalResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const modalForm = (modalResp.body as {
    form: { isAuthForm: boolean; fields: Array<{ kind: string }> } | null;
  }).form;
  assert.ok(modalForm);
  assert.equal(modalForm.isAuthForm, true, "modal <dialog> login must not be suppressed by page composer");
  assert.deepEqual(modalForm.fields.map((f) => f.kind), ["username", "password"]);

  // 2. .login-sidebar on /login alongside a tiny feedback textarea stays isAuthForm: true.
  await worker.setPage("login-sidebar-and-tiny-feedback-textarea");
  const sidebarResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const sidebarForm = (sidebarResp.body as {
    form: { isAuthForm: boolean; fields: Array<{ kind: string }> } | null;
  }).form;
  assert.ok(sidebarForm);
  assert.equal(sidebarForm.isAuthForm, true, ".login-sidebar must not be treated as chrome");
  assert.deepEqual(sidebarForm.fields.map((f) => f.kind), ["email", "password"]);

  // 3. /author/write is recognized as a write route (not matching auth), suppressing header mini-login and composer
  //    even when title and heading contain 인증.
  await worker.setPage("author-write-route-with-mini-login");
  const authorResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const authorForm = (authorResp.body as {
    form: { isAuthForm: boolean; hasOAuthOrCaptcha: boolean; requiresLiveScreen?: boolean } | null;
  }).form;
  assert.ok(authorForm);
  assert.equal(authorForm.isAuthForm, false, "/author/write composer and mini-login must be suppressed");
  assert.equal(authorForm.hasOAuthOrCaptcha, false);
  assert.equal(authorForm.requiresLiveScreen, undefined);

  // 4. visibility: hidden and offscreen modals with cf-turnstile-response / g-recaptcha-response do NOT flag interactive CAPTCHA.
  await worker.setPage("hidden-modal-turnstile-not-interactive");
  const hiddenModalResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const hiddenModalForm = (hiddenModalResp.body as {
    form: { isAuthForm: boolean; hasOAuthOrCaptcha: boolean; requiresLiveScreen?: boolean } | null;
  }).form;
  assert.ok(hiddenModalForm);
  assert.equal(hiddenModalForm.isAuthForm, true);
  assert.equal(hiddenModalForm.hasOAuthOrCaptcha, false, "hidden/offscreen CAPTCHA modal must not flag hasOAuthOrCaptcha");
  assert.equal(hiddenModalForm.requiresLiveScreen, undefined, "hidden/offscreen CAPTCHA modal must not set requiresLiveScreen");

  // 5. Split-screen <aside> login form is NOT suppressed by a lone non-auth search form.
  await worker.setPage("aside-login-with-search-form");
  const asideResp = await worker.request("POST", "/form/inspect", { spaceId: 1, targetId: "t1" });
  const asideForm = (asideResp.body as {
    form: { isAuthForm: boolean; fields: Array<{ kind: string }> } | null;
  }).form;
  assert.ok(asideForm);
  assert.equal(asideForm.isAuthForm, true, "<aside> login form must not be suppressed by a search form");
  assert.deepEqual(asideForm.fields.map((f) => f.kind), ["email", "password"]);
});

async function workerResponseWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    promise.catch(() => null),
    sleep(ms).then(() => null),
  ]);
}

test("worker input lane isolates control from stalled input and drops stale queued inputs on control change", { timeout: 15000 }, async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.hold("Input.dispatchMouseEvent");
  const target = { spaceId: 1, targetId: "t1" };
  const first = worker.request("POST", "/cdp", {
    ...target,
    method: "Input.dispatchMouseEvent",
    params: { type: "mouseWheel", x: 10, y: 10, deltaX: 0, deltaY: 1 },
  });
  await waitFor(
    () => worker.count("Input.dispatchMouseEvent") === 1,
    5000,
    "first stalled wheel dispatch",
  );
  const burst = Array.from({ length: 10 }, (_, index) => worker.request("POST", "/cdp", {
    ...target,
    method: "Input.dispatchMouseEvent",
    params: { type: "mouseWheel", x: 20 + index, y: 30, deltaX: 0, deltaY: index + 2 },
  }));
  await sleep(50);

  // Control operations on the same space must not wait behind the stalled input lane.
  const controlStartedAt = Date.now();
  const control = await workerResponseWithin(
    worker.request("POST", "/space/control", { spaceId: 1, action: "take" }),
    1200,
  );
  const controlElapsed = Date.now() - controlStartedAt;
  const tabStartedAt = Date.now();
  const tabAction = await workerResponseWithin(
    worker.request("POST", "/tab/action", { spaceId: 1, targetId: "t1", action: "activate" }),
    1200,
  );
  const tabElapsed = Date.now() - tabStartedAt;

  assert.ok(control, `space control must respond while input is stalled (elapsed ${controlElapsed}ms)`);
  assert.equal(control.status, 200);
  assert.ok(controlElapsed < 1000, "space control must not wait on stalled input");
  assert.ok(tabAction, `tab action must respond while input is stalled (elapsed ${tabElapsed}ms)`);
  assert.equal(tabAction.status, 200);
  assert.ok(tabElapsed < 1000, "tab action must not wait on stalled input");

  // Stale queued inputs from before the control change are dropped cleanly.
  const dropped = await Promise.all([first, ...burst]);
  assert.equal(dropped.every((response) => response.status === 409), true);
  assert.equal(dropped.every((response) => (
    response.body as { error?: string }
  ).error === "space_control_changed"), true);
  assert.equal(worker.count("Input.dispatchMouseEvent"), 1, "stalled lane never dispatched concurrent calls");

  await worker.release("Input.dispatchMouseEvent");
  const fresh = await worker.request("POST", "/cdp", {
    ...target,
    method: "Input.dispatchMouseEvent",
    params: { type: "mouseWheel", x: 5, y: 6, deltaX: 0, deltaY: 7 },
  });
  assert.equal(fresh.status, 200);
  const wheels = worker.calls().filter((call) => (
    call.method === "Input.dispatchMouseEvent" && call.params?.type === "mouseWheel"
  ));
  assert.equal(wheels.length, 2, "input lane works immediately after control change");
});

test("worker input lane coalesces wheel bursts without dispatching them concurrently", { timeout: 15000 }, async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.hold("Input.dispatchMouseEvent");
  const target = { spaceId: 1, targetId: "t1" };
  const first = worker.request("POST", "/cdp", {
    ...target,
    method: "Input.dispatchMouseEvent",
    params: { type: "mouseWheel", x: 10, y: 10, deltaX: 0, deltaY: 1 },
  });
  await waitFor(
    () => worker.count("Input.dispatchMouseEvent") === 1,
    5000,
    "first stalled wheel dispatch",
  );

  // 30 concurrent wheel RPCs during a stalled dispatch must coalesce in the input lane.
  const burst = Array.from({ length: 30 }, (_, index) => worker.request("POST", "/cdp", {
    ...target,
    method: "Input.dispatchMouseEvent",
    params: { type: "mouseWheel", x: 20 + index, y: 30, deltaX: 0, deltaY: index + 2 },
  }));
  await sleep(50);
  const wheelCallsWhileStalled = worker.calls().filter((call) => (
    call.method === "Input.dispatchMouseEvent" && call.params?.type === "mouseWheel"
  ));
  assert.equal(wheelCallsWhileStalled.length, 1, "stalled lane never dispatches concurrent wheel calls");

  await worker.release("Input.dispatchMouseEvent");
  const responses = await Promise.all([first, ...burst]);
  assert.equal(responses.every((response) => response.status === 200), true);

  const wheels = worker.calls().filter((call) => (
    call.method === "Input.dispatchMouseEvent" && call.params?.type === "mouseWheel"
  ));
  assert.equal(wheels.length, 2, "31 wheel RPCs collapse to the stalled call plus one merged call");
  assert.equal(wheels[1].params?.deltaY, 495, "merged wheel deltas are summed (2..31)");
  assert.equal(wheels[1].params?.x, 49, "merged wheel uses latest coordinates");
  assert.equal(wheels[1].params?.y, 30);
});

test("worker input lane bounds queued discrete taps and rejects excess with input_overloaded", { timeout: 15000 }, async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());

  await worker.hold("Input.dispatchMouseEvent");
  const requests = Array.from({ length: 30 }, () => worker.request("POST", "/input/tap", {
    spaceId: 1, targetId: "t1", x: 5, y: 6, clickCount: 1,
  }));
  const responses: Array<{ status: number; body: unknown } | null> = requests.map(() => null);
  requests.forEach((request, index) => {
    void request.then((response) => { responses[index] = response; });
  });

  // Overflow rejections must arrive immediately while the first tap is still stalled.
  await waitFor(
    () => responses.some((response) => response !== null),
    5000,
    "input lane overload rejection",
  );
  await sleep(100);
  const overloaded = responses.filter((response) => response?.status === 429);
  const stalledOrQueued = responses.filter((response) => response === null);
  assert.ok(overloaded.length >= 10, `expected bounded queue overloads, got ${overloaded.length}`);
  assert.ok(stalledOrQueued.length <= 9, `pending queue must stay bounded, got ${stalledOrQueued.length}`);
  for (const response of overloaded) {
    assert.deepEqual(response?.body, { error: "input_overloaded" });
  }

  await worker.release("Input.dispatchMouseEvent");
  const settled = await Promise.all(requests);
  const okCount = settled.filter((response) => response.status === 200).length;
  const rejectedCount = settled.filter((response) => response.status === 429).length;
  assert.equal(okCount, stalledOrQueued.length, "only queued taps eventually execute");
  assert.equal(okCount + rejectedCount, 30);
  assert.ok(okCount <= 9, "accepted taps stay bounded");
  assert.ok(rejectedCount >= 10);
});

test("multi-space tab and input cursor operations serialize without cross-talk", { timeout: 15000 }, async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());
  await worker.setSpaces([
    { id: 1, name: "one", ownership: "agent" },
    { id: 2, name: "two", ownership: "agent" },
  ]);
  await worker.setEgoCursorDelay(25);

  const [tabs1, tabs2, create1, create2] = await Promise.all([
    worker.request("GET", "/tabs?spaceId=1"),
    worker.request("GET", "/tabs?spaceId=2"),
    worker.request("POST", "/tab/create", { spaceId: 1, url: "https://one.test/" }),
    worker.request("POST", "/tab/create", { spaceId: 2, url: "https://two.test/" }),
  ]);
  assert.equal(tabs1.status, 200);
  assert.equal(tabs2.status, 200);
  assert.equal((tabs1.body as { tabs: Array<{ targetId: string }> }).tabs[0].targetId, "t1");
  assert.equal((tabs2.body as { tabs: Array<{ targetId: string }> }).tabs[0].targetId, "t2");
  assert.equal((create1.body as { targetId: string }).targetId, "created-1");
  assert.equal((create2.body as { targetId: string }).targetId, "created-2");

  // Tab action re-acquires the cursor around listTabs even after awaiting CDP.
  await worker.setEgoCursorDelay(0);
  await worker.hold("Target.activateTarget");
  const activated = worker.request("POST", "/tab/action", {
    spaceId: 1, targetId: "t1", action: "activate",
  });
  await waitFor(() => worker.count("Target.activateTarget") === 1, 5000, "activateTarget stalled");
  const otherTabs = await worker.request("GET", "/tabs?spaceId=2");
  assert.equal((otherTabs.body as { tabs: Array<{ targetId: string }> }).tabs[0].targetId, "t2");
  await worker.release("Target.activateTarget");
  const activation = await activated;
  assert.equal(activation.status, 200);
  assert.equal((activation.body as { tabs: Array<{ targetId: string }> }).tabs[0].targetId, "t1");
});

test("per-target emulation does not abort in-flight input lane", { timeout: 15000 }, async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());
  await worker.hold("Input.dispatchMouseEvent");
  const tap = worker.request("POST", "/input/tap", {
    spaceId: 1, targetId: "t1", x: 5, y: 6, clickCount: 1,
  });
  await waitFor(() => worker.count("Input.dispatchMouseEvent") === 1, 5000, "tap stalled");
  const emulation = await worker.request(
    "GET", "/emulation?spaceId=1&targetId=t1&preset=mobile&width=390&height=660",
  );
  assert.equal(emulation.status, 200);
  await worker.release("Input.dispatchMouseEvent");
  const tapResponse = await tap;
  assert.equal(tapResponse.status, 200, "per-target emulation must not abort taps");
});

test("new input waits for a cleared in-flight input CDP call before dispatching", { timeout: 15000 }, async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());
  await worker.hold("Input.dispatchMouseEvent");
  const first = worker.request("POST", "/input/tap", {
    spaceId: 1, targetId: "t1", x: 5, y: 6, clickCount: 1,
  });
  await waitFor(() => worker.count("Input.dispatchMouseEvent") === 1, 5000, "first tap stalled");
  const control = await worker.request("POST", "/space/control", { spaceId: 1, action: "take" });
  assert.equal(control.status, 200);

  const firstSettled = await workerResponseWithin(first, 500);
  assert.equal(firstSettled?.status, 409, "cleared tap waiter settles immediately");
  const second = worker.request("POST", "/input/tap", {
    spaceId: 1, targetId: "t1", x: 7, y: 8, clickCount: 1,
  });
  await sleep(80);
  assert.equal(worker.count("Input.dispatchMouseEvent"), 1, "no concurrent CDP on cleared lane");

  await worker.release("Input.dispatchMouseEvent");
  const secondResponse = await second;
  assert.equal(secondResponse.status, 200);
  assert.equal(worker.count("Input.dispatchMouseEvent"), 3, "only the new tap dispatches press and release");
});

test("input CDP timeout returns 504 input_timeout", { timeout: 10000 }, async (t) => {
  const worker = await spawnFakeWorker();
  t.after(() => worker.dispose());
  await worker.hold("Input.dispatchMouseEvent");
  const startedAt = Date.now();
  const response = await worker.request("POST", "/input/tap", {
    spaceId: 1, targetId: "t1", x: 5, y: 6, clickCount: 1,
  });
  assert.equal(response.status, 504);
  assert.deepEqual(response.body, { error: "input_timeout" });
  assert.ok(Date.now() - startedAt >= 3500, "waited for the 4s input CDP timeout");
});
