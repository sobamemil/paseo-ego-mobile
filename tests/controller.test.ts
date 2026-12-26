import { z } from "zod";
import assert from "node:assert/strict";
import test from "node:test";
import { createController } from "../server/controller";
import type { StreamHandle, WorkerBridge, WorkerInfo } from "../server/worker-manager";
import { DEFAULT_SEARCH_ENGINE_URL, type EgoMobileSettings } from "../shared/settings";

const SETTINGS: EgoMobileSettings = {
  egoBrowserPath: "",
  frameFormat: "jpeg",
  quality: "medium",
  notifyOnHandoff: true,
  handoffPollSeconds: 5,
  defaultProfileId: "",
  idleReleaseSeconds: 120,
  enableAgentBindingHook: true,
  autoResumeAgent: true,
  showUnassignedBanner: true,
  searchEngineUrl: DEFAULT_SEARCH_ENGINE_URL,
};

const Body = z.object({
  action: z.string().optional(), method: z.string().optional(), releaseMode: z.string().optional(),
  targetId: z.string().optional(), params: z.record(z.string(), z.unknown()).optional(),
}).loose().optional();

interface Recorded {
  method: string;
  path: string;
  body: z.infer<typeof Body>;
}

function fakeBridge(info: WorkerInfo | Error = { port: 1, pid: 1, nodeVersion: "v1", version: "0.6.5" }) {
  const calls: Recorded[] = [];
  const streams: Array<{ query: Record<string, string | number>; closed: boolean }> = [];
  const bridge: WorkerBridge = {
    async ensure() {
      if (info instanceof Error) throw info;
      return info;
    },
    async request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
      calls.push({ method, path, body: Body.parse(body) });
      if (path === "/input/tap") return {
        ok: true, focusedInput: { editable: true, inputType: "password", placeholder: "PIN" },
      };
      if (path === "/input/focus") return {
        ok: true, focusedInput: { editable: true, inputType: "password", placeholder: "Next" },
      };
      if (path === "/form/inspect") return {
        form: {
          signature: "f1:demo",
          isAuthForm: true,
          fields: [
            { id: "ego-field-0", kind: "username", label: "Username", placeholder: null, autocomplete: "username", hasValue: false },
            { id: "ego-field-1", kind: "password", label: "Password", placeholder: null, autocomplete: "current-password", hasValue: false },
          ],
          submitLabel: "Sign in",
          hasOAuthOrCaptcha: false,
        },
        targetId: "t1",
        url: "https://a.test/login",
        title: "Sign in",
      };
      if (path === "/form/submit") return {
        ok: true,
        submitted: true,
        form: null,
        url: "https://a.test/home",
      };
      if (path === "/spaces") {
        return {
          spaces: [
            { id: 1, name: "demo", ownership: "agentDelegatedToUser", recentTabTitles: [] },
            { id: 2, name: "other", ownership: "agent", recentTabTitles: [] },
          ],
        };
      }
      if (path === "/profiles") {
        return { profiles: [{ id: "prof-1", name: "Work" }, { id: "prof-2", name: "Personal" }] };
      }
      if (path.startsWith("/tabs")) {
        return { tabs: [{ targetId: "t1", title: "Tab", url: "https://a.test/" }], activeTargetId: "t1" };
      }
      if (path === "/space/create") return { space: { id: 9, name: "new", ownership: "user" } };
      if (path === "/space/control") return { ok: true, ownership: "user" };
      if (path === "/space/close") return { ok: true };
      if (path === "/tab/create") return { targetId: "t-new" };
      if (path === "/cdp" && Body.parse(body)?.method === "Page.getNavigationHistory") {
        return { result: { entries: [{ id: "h0" }, { id: "h1" }], currentIndex: 1 } };
      }
      return { ok: true };
    },
    openStream(query, _onEvent, _onError) {
      const entry = { query, closed: false };
      streams.push(entry);
      const handle: StreamHandle = {
        close() { entry.closed = true; },
        done: Promise.resolve(),
      };
      return handle;
    },
    async heartbeat() {},
    async dispose() {},
  };
  return { bridge, calls, streams };
}

function controllerWith(bridge: WorkerBridge, overrides: Partial<EgoMobileSettings> = {}) {
  return createController({
    bridge,
    settings: () => ({ ...SETTINGS, ...overrides }),
  });
}

test("status reports availability from the worker", async () => {
  const ok = controllerWith(fakeBridge().bridge);
  const status = await ok.status();
  assert.equal(status.available, true);
  assert.equal(status.version, "0.6.5");

  const down = controllerWith(fakeBridge(new Error("spawn failed")).bridge);
  const failed = await down.status();
  assert.equal(failed.available, false);
  assert.equal(failed.error, "spawn failed");
});

test("spaceCreate falls back to the configured default profile", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge, { defaultProfileId: "work" });
  const result = await controller.spaceCreate({});
  assert.equal(result.space.id, 9);
  const create = fake.calls.find((call) => call.path === "/space/create");
  assert.deepEqual(create?.body, { profileId: "work" });
});

test("take records original ownership and release restores it", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  const taken = await controller.spaceControl({ spaceId: 1, action: "take" });
  assert.equal(taken.ok, true);
  const released = await controller.spaceControl({ spaceId: 1, action: "release" });
  assert.equal(released.ok, true);
  const releaseCall = fake.calls.find((call) => call.path === "/space/control"
    && call.body?.action === "release");
  // Space 1 was agentDelegatedToUser, so release defaults to restore.
  assert.equal(releaseCall?.body?.releaseMode, "restore");
  assert.equal(controller.wasSelfReleased(1), true);
});

test("self-release window expires", async () => {
  const fake = fakeBridge();
  let clock = 1000;
  const controller = createController({
    bridge: fake.bridge,
    settings: () => SETTINGS,
    now: () => clock,
  });
  await controller.spaceControl({ spaceId: 1, action: "take" });
  await controller.spaceControl({ spaceId: 1, action: "release" });
  assert.equal(controller.wasSelfReleased(1), true);
  clock += 16_000;
  assert.equal(controller.wasSelfReleased(1), false);
});

test("tabsList and tabAction cover create, activate and close", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  const tabs = await controller.tabsList({ spaceId: 1 });
  assert.equal(tabs.tabs.length, 1);
  assert.equal(tabs.activeTargetId, "t1");

  const created = await controller.tabAction({ spaceId: 1, action: "create" });
  assert.equal(created.targetId, "t-new");
  const activated = await controller.tabAction({ spaceId: 1, action: "activate", targetId: "t1" });
  assert.equal(activated.ok, true);
  const closed = await controller.tabAction({ spaceId: 1, action: "close", targetId: "t1" });
  assert.equal(closed.ok, true);
  const missing = await controller.tabAction({ spaceId: 1, action: "close" });
  assert.equal(missing.ok, false);
});

test("navigate normalizes goto urls and resolves history entries", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  const unowned = await controller.navigate({ spaceId: 1, targetId: "t1", action: "goto", url: "example.test" });
  assert.equal(unowned.ok, false);
  assert.equal(unowned.reason, "control_lease_required");

  await controller.spaceControl({ spaceId: 1, action: "take" });
  const bad = await controller.navigate({ spaceId: 1, targetId: "t1", action: "goto", url: "javascript:x" });
  assert.equal(bad.ok, false);
  const ok = await controller.navigate({ spaceId: 1, targetId: "t1", action: "goto", url: "example.test" });
  assert.equal(ok.ok, true);
  const goto = fake.calls.find((call) => call.body?.method === "Page.navigate");
  assert.equal(goto?.body?.targetId, "t1");
  assert.equal(goto?.body?.params?.url, "https://example.test/");

  const back = await controller.navigate({ spaceId: 1, targetId: "t1", action: "back" });
  assert.equal(back.ok, true);
  const history = fake.calls.find((call) => call.body?.method === "Page.navigateToHistoryEntry");
  assert.equal(history?.body?.params?.entryId, "h0");
});

test("input dispatches CDP mouse, text, key and dialog events", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  const unowned = await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "tap", x: 5, y: 6 } });
  assert.equal(unowned.ok, false);
  assert.equal(unowned.reason, "control lease required");

  await controller.spaceControl({ spaceId: 1, action: "take" });
  for (const kind of ["tap", "doubleTap"] as const) {
    const before = fake.calls.length;
    const result = await controller.input({ spaceId: 1, targetId: "t1", event: { kind, x: 5, y: 6 } });
    assert.deepEqual(fake.calls.slice(before), [{
      method: "POST", path: "/input/tap",
      body: { spaceId: 1, targetId: "t1", x: 5, y: 6, clickCount: kind === "tap" ? 1 : 2 },
    }]);
    assert.deepEqual(result.focusedInput, { editable: true, inputType: "password", placeholder: "PIN" });
  }
  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "rightClick", x: 5, y: 6 } });
  const presses = fake.calls.filter((call) => call.body?.method === "Input.dispatchMouseEvent");
  assert.equal(presses.length, 2);
  assert.equal(presses[0].body?.targetId, "t1");
  assert.equal(presses[0].body?.params?.type, "mousePressed");
  assert.equal(presses[1].body?.params?.type, "mouseReleased");

  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "insertText", text: "hi" } });
  const text = fake.calls.find((call) => call.body?.method === "Input.insertText");
  assert.equal(text?.body?.params?.text, "hi");

  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "keyPress", key: "Enter" } });
  const keys = fake.calls.filter((call) => call.body?.method === "Input.dispatchKeyEvent");
  assert.equal(keys.length, 2);

  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "dialog", action: "accept" } });
  const dialog = fake.calls.find((call) => call.body?.method === "Page.handleJavaScriptDialog");
  assert.equal(dialog?.body?.params?.accept, true);
});

test("input wheel anchors at the viewport centre, not the corner", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });
  const result = await controller.input({
    spaceId: 1, targetId: "t1", event: { kind: "wheel", deltaX: 0, deltaY: 120 },
  });
  assert.equal(result.ok, true);
  const wheel = fake.calls.find((call) => call.body?.params?.type === "mouseWheel");
  assert.ok(wheel, "wheel dispatches a mouseWheel event");
  const params = wheel.body?.params;
  assert.equal(params?.x, 200);
  assert.equal(params?.y, 300);
  assert.equal(params?.deltaY, 120);
});

test("openStream multiplexes subscribers and closes the worker stream on last leave", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  const eventsA: unknown[] = [];
  const eventsB: unknown[] = [];
  const closeA = controller.openStream(
    { spaceId: 1, targetId: "t1", quality: "medium" },
    (event) => eventsA.push(event),
  );
  const closeB = controller.openStream(
    { spaceId: 1, targetId: "t1", quality: "medium" },
    (event) => eventsB.push(event),
  );
  // Only one worker SSE for the shared room, forwarding JPEG format, quality, and settleMs.
  assert.equal(fake.streams.length, 1);
  assert.equal(fake.streams[0].query.format, "jpeg");
  assert.equal(fake.streams[0].query.quality, 68);
  assert.equal(fake.streams[0].query.settleMs, 240);
  closeA();
  assert.equal(fake.streams[0].closed, false, "stream stays while a subscriber remains");
  closeB();
  assert.equal(fake.streams[0].closed, true, "stream closes when the last viewer leaves");
});

test("emulation records the preset for later clearing", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });
  const result = await controller.emulation({ spaceId: 1, preset: "mobile" });
  assert.equal(result.preset, "mobile");
  await controller.spaceControl({ spaceId: 1, action: "release" });
  const clear = fake.calls.find((call) => call.path.startsWith("/emulation") && call.path.includes("preset=desktop"));
  assert.ok(clear, "release clears mobile emulation");
});

test("dispose clears rooms and timers", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  controller.openStream({ spaceId: 1, targetId: "t1", quality: "low" }, () => {});
  await controller.dispose();
  assert.equal(fake.streams[0].closed, true);
});

test("a lost tap response never replays mouse events through CDP", async () => {
  const fake = fakeBridge();
  const request = fake.bridge.request;
  let attempts = 0;
  fake.bridge.request = async (method, path, body) => {
    if (path === "/input/tap") {
      attempts++;
      throw new Error("lost response");
    }
    return request(method, path, body);
  };
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });
  await assert.rejects(controller.input({
    spaceId: 1, targetId: "t1", event: { kind: "tap", x: 5, y: 6 },
  }), /lost response/);
  assert.equal(attempts, 1);
  assert.ok(!fake.calls.some(call => call.path === "/cdp"));
});

test("keyPress Tab calls /input/focus and returns focusedInput", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });

  const before = fake.calls.length;
  const result = await controller.input({
    spaceId: 1, targetId: "t1", event: { kind: "keyPress", key: "Tab" },
  });
  assert.deepEqual(result, {
    ok: true,
    reason: null,
    focusedInput: { editable: true, inputType: "password", placeholder: "Next" },
  });
  const recent = fake.calls.slice(before);
  assert.equal(recent.filter((call) => call.body?.method === "Input.dispatchKeyEvent").length, 2);
  assert.deepEqual(recent.at(-1), {
    method: "POST",
    path: "/input/focus",
    body: { spaceId: 1, targetId: "t1" },
  });
});

test("keyPress Tab still returns ok: true when /input/focus fails", async () => {
  const fake = fakeBridge();
  const request = fake.bridge.request;
  fake.bridge.request = async (method, path, body) => {
    if (path === "/input/focus") throw new Error("focus probe failed");
    return request(method, path, body);
  };
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });

  const result = await controller.input({
    spaceId: 1, targetId: "t1", event: { kind: "keyPress", key: "Tab" },
  });
  assert.deepEqual(result, { ok: true, reason: null });
});

test("emulation forwards dynamic mobile width and height and omits them for desktop", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });

  await controller.emulation({ spaceId: 1, targetId: "t1", preset: "mobile", width: 393, height: 610 });
  const mobileCall = fake.calls.find((call) => call.path.startsWith("/emulation?"));
  assert.ok(mobileCall);
  assert.match(mobileCall.path, /preset=mobile/);
  assert.match(mobileCall.path, /width=393/);
  assert.match(mobileCall.path, /height=610/);

  await controller.emulation({ spaceId: 1, targetId: "t1", preset: "desktop", width: 393, height: 610 });
  const desktopCall = fake.calls.at(-1);
  assert.ok(desktopCall);
  assert.match(desktopCall.path, /preset=desktop/);
  assert.equal(desktopCall.path.includes("width="), false);
});

test("inspectForm and submitForm enforce control lease and never leak values in errors", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);

  const inspected = await controller.inspectForm({ spaceId: 1, targetId: "t1" });
  assert.equal(inspected.form?.signature, "f1:demo");
  assert.equal(inspected.form?.fields.length, 2);

  const emptyTarget = await controller.inspectForm({ spaceId: 1, targetId: "" });
  assert.equal(emptyTarget.form, null);

  // submitForm requires a control lease before forwarding credentials.
  const unowned = await controller.submitForm({
    spaceId: 1,
    targetId: "t1",
    signature: "f1:demo",
    values: [{ id: "ego-field-1", value: "top-secret-password" }],
  });
  assert.equal(unowned.ok, false);
  assert.equal(unowned.reason, "control lease required");

  await controller.spaceControl({ spaceId: 1, action: "take" });
  const missingSigBefore = fake.calls.length;
  const missingSig = await controller.submitForm({
    spaceId: 1,
    targetId: "t1",
    signature: "   ",
    values: [{ id: "ego-field-1", value: "top-secret-password" }],
  });
  assert.equal(missingSig.ok, false);
  assert.equal(missingSig.reason, "signature required");
  assert.equal(fake.calls.length, missingSigBefore, "never forwards blank signature to worker");

  const ok = await controller.submitForm({
    spaceId: 1,
    targetId: "t1",
    signature: "f1:demo",
    values: [{ id: "ego-field-1", value: "top-secret-password" }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.submitted, true);
  assert.equal(ok.url, "https://a.test/home");

  // Even if the bridge rejects with a message containing a secret value,
  // submitForm returns a sanitized failure with zero leakage.
  const request = fake.bridge.request;
  const leakedSecret = "SUPER_SECRET_PASSWORD_98765";
  fake.bridge.request = async (method, path, body) => {
    if (path === "/form/submit") {
      throw new Error("bridge exploded with " + leakedSecret);
    }
    return request(method, path, body);
  };
  const failed = await controller.submitForm({
    spaceId: 1,
    targetId: "t1",
    signature: "f1:demo",
    values: [{ id: "ego-field-1", value: leakedSecret }],
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.submitted, false);
  assert.equal(failed.reason, "form_submit_failed");
  assert.equal(JSON.stringify(failed).includes(leakedSecret), false);
});

test("inspectForm without targetId suppresses handoff-watcher duplicate alerts via wasSelfReleased", async () => {
  const fake = fakeBridge();
  let clock = 10_000;
  let suppressedDuringPeek = false;
  const baseRequest = fake.bridge.request;
  const controller = createController({
    bridge: {
      ...fake.bridge,
      async request(method, path, body) {
        if (path === "/form/inspect") {
          suppressedDuringPeek = controller.wasSelfReleased(1);
          clock += 20;
        }
        return baseRequest(method, path, body);
      },
    },
    settings: () => SETTINGS,
    now: () => clock,
  });

  assert.equal(controller.wasSelfReleased(1), false);
  const inspected = await controller.inspectForm({ spaceId: 1 });
  assert.equal(suppressedDuringPeek, true, "suppressed before/during the waiting-space peek");
  assert.equal(controller.wasSelfReleased(1), true, "suppressed after the waiting-space peek");
  assert.equal(inspected.form?.signature, "f1:demo");
  assert.equal(inspected.targetId, "t1");
  assert.equal(inspected.url, "https://a.test/login");
  assert.equal(inspected.title, "Sign in");

  const inspectCall = fake.calls.find((call) => call.path === "/form/inspect");
  assert.deepEqual(inspectCall?.body, { spaceId: 1 });

  // Suppression also holds if the worker request rejects mid-peek.
  clock += 20_000;
  assert.equal(controller.wasSelfReleased(1), false);
  fake.bridge.request = async (method, path, body) => {
    if (path === "/form/inspect") {
      throw new Error("peek failed");
    }
    return baseRequest(method, path, body);
  };
  const failedController = createController({
    bridge: fake.bridge,
    settings: () => SETTINGS,
    now: () => clock,
  });
  const failed = await failedController.inspectForm({ spaceId: 1 });
  assert.deepEqual(failed, { form: null });
  assert.equal(failedController.wasSelfReleased(1), true);
});

test("repeated take preserves originalOwnership and controlled inspectForm does not mark selfReleased", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  let space1Ownership: "agentDelegatedToUser" | "agent" = "agentDelegatedToUser";
  fake.bridge.request = async (method, path, body) => {
    if (path === "/spaces") {
      return { spaces: [{ id: 1, name: "demo", ownership: space1Ownership, recentTabTitles: [] }] };
    }
    if (path === "/space/control" && Body.parse(body)?.action === "take") {
      space1Ownership = "agent";
    }
    return baseRequest(method, path, body);
  };
  const controller = controllerWith(fake.bridge);

  await controller.spaceControl({ spaceId: 1, action: "take" });
  // Second take sees space1Ownership === "agent" on the worker, but must preserve originalOwnership.
  await controller.spaceControl({ spaceId: 1, action: "take" });

  // Inspecting while already controlled does not mark selfReleased.
  assert.equal(controller.wasSelfReleased(1), false);
  await controller.inspectForm({ spaceId: 1 });
  assert.equal(controller.wasSelfReleased(1), false);

  await controller.spaceControl({ spaceId: 1, action: "release" });
  const releaseCall = fake.calls.find((call) => call.path === "/space/control" && call.body?.action === "release");
  assert.equal(releaseCall?.body?.releaseMode, "restore", "preserves original agentDelegatedToUser ownership");
});

test("inline submitForm rejects when controlled (space_in_use) and marks selfReleased when uncontrolled", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  let suppressedDuringSubmit = false;
  let clock = 5_000;
  const controller = createController({
    bridge: {
      ...fake.bridge,
      async request(method, path, body) {
        if (path === "/form/submit") {
          suppressedDuringSubmit = controller.wasSelfReleased(1);
          clock += 25;
          fake.calls.push({ method, path, body: Body.parse(body) });
          return { ok: true, submitted: true, completed: true, form: null, url: "https://a.test/home" };
        }
        return baseRequest(method, path, body);
      },
    },
    settings: () => SETTINGS,
    now: () => clock,
  });

  // Uncontrolled inline submit succeeds, forwards mode: "inline", and suppresses watcher alerts.
  const inlineOk = await controller.submitForm({
    spaceId: 1,
    targetId: "t1",
    signature: "f1:demo",
    values: [{ id: "ego-field-1", value: "pw" }],
    mode: "inline",
  });
  assert.equal(inlineOk.ok, true);
  assert.equal(inlineOk.completed, true);
  assert.equal(suppressedDuringSubmit, true);
  assert.equal(controller.wasSelfReleased(1), true);
  const submitCall = fake.calls.find((call) => call.path === "/form/submit");
  assert.equal(submitCall?.body?.mode, "inline");

  // Once BrowserScreen holds a control lease, inline submit refuses with space_in_use.
  await controller.spaceControl({ spaceId: 1, action: "take" });
  const beforeCalls = fake.calls.length;
  const blocked = await controller.submitForm({
    spaceId: 1,
    targetId: "t1",
    signature: "f1:demo",
    values: [{ id: "ego-field-1", value: "pw" }],
    mode: "inline",
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.completed, false);
  assert.equal(blocked.reason, "space_in_use");
  assert.equal(fake.calls.length, beforeCalls, "never forwards inline submit while controlled");
});

test("textDelta input enforces control lease, dispatches to /input/text-delta, and sanitizes errors", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);

  // Without control lease, textDelta is refused and never forwarded.
  const unowned = await controller.input({
    spaceId: 1,
    targetId: "t1",
    event: { kind: "textDelta", deleteCount: 1, insertText: "secret" },
  });
  assert.equal(unowned.ok, false);
  assert.equal(unowned.reason, "control lease required");
  assert.equal(fake.calls.length, 0);

  // With control lease, dispatches directly to POST /input/text-delta.
  await controller.spaceControl({ spaceId: 1, action: "take" });
  const before = fake.calls.length;
  const ok = await controller.input({
    spaceId: 1,
    targetId: "t1",
    event: { kind: "textDelta", deleteCount: 2, insertText: "한글" },
  });
  assert.deepEqual(ok, { ok: true, reason: null });
  assert.deepEqual(fake.calls.slice(before), [{
    method: "POST",
    path: "/input/text-delta",
    body: { spaceId: 1, targetId: "t1", deleteCount: 2, insertText: "한글" },
  }]);

  // Bridge failures return sanitized reason without leaking typed text.
  const baseRequest = fake.bridge.request;
  const leaked = "SUPER_SECRET_DIRECT_TEXT";
  fake.bridge.request = async (method, path, body) => {
    if (path === "/input/text-delta") {
      throw new Error("worker failed on " + leaked);
    }
    return baseRequest(method, path, body);
  };
  const failed = await controller.input({
    spaceId: 1,
    targetId: "t1",
    event: { kind: "textDelta", deleteCount: 0, insertText: leaked },
  });
  assert.deepEqual(failed, { ok: false, reason: "text_delta_failed" });
  assert.equal(JSON.stringify(failed).includes(leaked), false);
});

test("openStream honors host quality setting over default client preset", () => {
  const lowFake = fakeBridge();
  const lowController = controllerWith(lowFake.bridge, { quality: "low" });
  const closeLow = lowController.openStream({ spaceId: 1, targetId: "t1", quality: "medium" }, () => {});
  assert.equal(lowFake.streams[0].query.quality, 52);
  assert.equal(lowFake.streams[0].query.settleMs, 360);
  closeLow();

  const highFake = fakeBridge();
  const highController = controllerWith(highFake.bridge, { quality: "high", frameFormat: "webp" });
  const closeHigh = highController.openStream({ spaceId: 1, targetId: "t1", quality: "low" }, () => {});
  assert.equal(highFake.streams[0].query.format, "webp");
  assert.equal(highFake.streams[0].query.quality, 82);
  assert.equal(highFake.streams[0].query.settleMs, 180);
  closeHigh();
});

test("idleReleaseSeconds releases space control and deletes lease, and interaction resets timer", async () => {
  const fake = fakeBridge();
  const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const controller = createController({
    bridge: fake.bridge,
    settings: () => ({ ...SETTINGS, idleReleaseSeconds: 45 }),
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      scheduled.push(handle);
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      const handle = timer as unknown as { cleared: boolean };
      handle.cleared = true;
    },
  });

  await controller.spaceControl({ spaceId: 1, action: "take" });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 45_000);

  // Activity resets the timer.
  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "keyPress", key: "Tab" } });
  assert.equal(scheduled[0].cleared, true);
  assert.equal(scheduled.length, 2);

  // Firing the active idle timer clears emulation, releases control on worker, and removes lease.
  scheduled[1].fn();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const releaseCalls = fake.calls.filter(
    (call) => call.path === "/space/control" && call.body?.action === "release",
  );
  assert.equal(releaseCalls.length, 1);
  const afterIdle = await controller.navigate({ spaceId: 1, targetId: "t1", action: "reload" });
  assert.equal(afterIdle.ok, false);
  assert.equal(afterIdle.reason, "control_lease_required");
});

test("profilesList returns profiles when online and falls back safely when offline", async () => {
  const okController = controllerWith(fakeBridge().bridge);
  assert.deepEqual(await okController.profilesList(), {
    available: true,
    profiles: [{ id: "prof-1", name: "Work" }, { id: "prof-2", name: "Personal" }],
  });

  const downFake = fakeBridge();
  downFake.bridge.request = async () => {
    throw new Error("offline");
  };
  const downController = controllerWith(downFake.bridge);
  assert.deepEqual(await downController.profilesList(), {
    available: false,
    profiles: [],
  });
});

test("navigate honors custom searchEngineUrl and input wheel/insertText/dialog harden coordinates and errors", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  const leakedSecret = "TOP_SECRET_INSERT_OR_PROMPT";
  fake.bridge.request = async (method, path, body) => {
    if (path === "/cdp") {
      const parsed = Body.parse(body);
      if (parsed?.method === "Input.insertText" || parsed?.method === "Page.handleJavaScriptDialog") {
        throw new Error("raw CDP error containing " + leakedSecret);
      }
    }
    return baseRequest(method, path, body);
  };
  const controller = controllerWith(fake.bridge, {
    searchEngineUrl: "https://duckduckgo.com/?q={query}",
  });
  await controller.spaceControl({ spaceId: 1, action: "take" });

  // Custom searchEngineUrl applies to search phrases.
  const searchNav = await controller.navigate({
    spaceId: 1, targetId: "t1", action: "goto", url: "paseo plugin",
  });
  assert.equal(searchNav.ok, true);
  const navCall = fake.calls.find((call) => call.body?.method === "Page.navigate");
  assert.equal(navCall?.body?.params?.url, "https://duckduckgo.com/?q=paseo%20plugin");

  // Explicit wheel coordinates and mobile emulation viewport center are used dynamically.
  await controller.emulation({ spaceId: 1, targetId: "t1", preset: "mobile", width: 400, height: 800 });
  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "wheel", deltaX: 0, deltaY: 50 } });
  const centerWheel = fake.calls.filter((call) => call.body?.params?.type === "mouseWheel").at(-1);
  assert.equal(centerWheel?.body?.params?.x, 200);
  assert.equal(centerWheel?.body?.params?.y, 400);

  await controller.input({
    spaceId: 1, targetId: "t1", event: { kind: "wheel", deltaX: 0, deltaY: 50, x: 123, y: 456 },
  });
  const explicitWheel = fake.calls.filter((call) => call.body?.params?.type === "mouseWheel").at(-1);
  assert.equal(explicitWheel?.body?.params?.x, 123);
  assert.equal(explicitWheel?.body?.params?.y, 456);

  // insertText and dialog failures throw sanitized errors without leaking user text.
  await assert.rejects(
    controller.input({ spaceId: 1, targetId: "t1", event: { kind: "insertText", text: leakedSecret } }),
    (error: Error) => error.message === "insert_text_failed" && !error.message.includes(leakedSecret),
  );
  await assert.rejects(
    controller.input({
      spaceId: 1, targetId: "t1", event: { kind: "dialog", action: "accept", promptText: leakedSecret },
    }),
    (error: Error) => error.message === "dialog_failed" && !error.message.includes(leakedSecret),
  );
});

test("spaceControl serializes take/release per spaceId, blocks stale idle release by leaseGen, and clears orphaned leases on release error", async () => {
  const fake = fakeBridge();
  const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  let releaseGate: (() => void) | null = null;
  let failRelease = false;
  const baseRequest = fake.bridge.request;
  const order: string[] = [];

  fake.bridge.request = async (method, path, body) => {
    if (path === "/space/control") {
      const parsed = Body.parse(body);
      order.push(`start:${parsed?.action}`);
      if (parsed?.action === "release" && releaseGate) {
        await new Promise<void>((resolve) => {
          const done = releaseGate!;
          releaseGate = null;
          const orig = done;
          void orig;
          setTimeout(() => {
            resolve();
          }, 25);
        });
      }
      if (parsed?.action === "release" && failRelease) {
        order.push("fail:release");
        throw new Error("worker unreachable");
      }
      order.push(`end:${parsed?.action}`);
    }
    return baseRequest(method, path, body);
  };

  const controller = createController({
    bridge: fake.bridge,
    settings: () => ({ ...SETTINGS, idleReleaseSeconds: 30 }),
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      scheduled.push(handle);
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      const handle = timer as unknown as { cleared: boolean };
      handle.cleared = true;
    },
  });

  // 1. Stale idle timer from leaseGen 1 must NOT release leaseGen 2 or stop its stream.
  await controller.spaceControl({ spaceId: 1, action: "take" });
  const gen1Timer = scheduled[0];
  await controller.spaceControl({ spaceId: 1, action: "take" });
  const closeStream = controller.openStream({ spaceId: 1, targetId: "t1", quality: "medium" }, () => {});
  const callsBeforeStale = fake.calls.length;
  gen1Timer.fn();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(fake.streams[0].closed, false, "stale idle release must not stop new take stream");
  assert.equal(
    fake.calls.slice(callsBeforeStale).some((call) => call.path === "/space/control"),
    false,
    "stale idle release must not release gen 2 lease",
  );
  const navActive = await controller.navigate({ spaceId: 1, targetId: "t1", action: "reload" });
  assert.equal(navActive.ok, true);
  closeStream();

  // 2. Concurrent release and take on the same spaceId serialize strictly in order.
  order.length = 0;
  releaseGate = () => {};
  const releasePromise = controller.spaceControl({ spaceId: 1, action: "release" });
  const takePromise = controller.spaceControl({ spaceId: 1, action: "take" });
  await Promise.all([releasePromise, takePromise]);
  assert.deepEqual(order, ["start:release", "end:release", "start:take", "end:take"]);

  // 3. A failed release still clears controlled lease so the space is never orphaned.
  failRelease = true;
  await assert.rejects(controller.spaceControl({ spaceId: 1, action: "release" }), /worker unreachable/);
  const afterFailedRelease = await controller.navigate({ spaceId: 1, targetId: "t1", action: "reload" });
  assert.equal(afterFailedRelease.ok, false);
  assert.equal(afterFailedRelease.reason, "control_lease_required");
});

test("controller input coalesces wheel bursts, bounds discrete overload, and does not block other RPCs", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  let releaseFirstWheel: (() => void) | null = null;
  let wheelCalls = 0;
  let tapCalls = 0;
  let activeTaps = 0;
  let maxActiveTaps = 0;
  let releaseFirstTap: (() => void) | null = null;

  fake.bridge.request = async (method, path, body) => {
    const parsed = Body.parse(body);
    if (path === "/cdp" && parsed?.params?.type === "mouseWheel") {
      wheelCalls += 1;
      if (wheelCalls === 1) {
        await new Promise<void>((resolve) => { releaseFirstWheel = resolve; });
      }
      return baseRequest(method, path, body);
    }
    if (path === "/input/tap") {
      tapCalls += 1;
      activeTaps += 1;
      maxActiveTaps = Math.max(maxActiveTaps, activeTaps);
      try {
        if (tapCalls === 1) {
          await new Promise<void>((resolve) => { releaseFirstTap = resolve; });
        }
        return await baseRequest(method, path, body);
      } finally {
        activeTaps -= 1;
      }
    }
    return baseRequest(method, path, body);
  };

  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });

  // 40 concurrent wheel RPCs must collapse to one in-flight dispatch plus one coalesced pending dispatch.
  const wheels = Array.from({ length: 40 }, (_, index) => controller.input({
    spaceId: 1,
    targetId: "t1",
    event: { kind: "wheel", deltaX: 0, deltaY: index + 1, x: index, y: 7 },
  }));
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(wheelCalls, 1, "only one wheel bridge request in flight");

  // Unrelated control requests remain responsive while input is stalled.
  const tabs = await controller.tabsList({ spaceId: 1 });
  assert.equal(tabs.tabs.length, 1);
  const tabsWhileStalled = await controller.tabAction({ spaceId: 1, action: "activate", targetId: "t1" });
  assert.equal(tabsWhileStalled.ok, true);

  releaseFirstWheel!();
  const wheelResults = await Promise.all(wheels);
  assert.equal(wheelResults.every((result) => result.ok === true), true);
  assert.equal(wheelCalls, 2, "burst coalesced into exactly one follow-up wheel call");
  const wheel = fake.calls.filter((call) => call.body?.params?.type === "mouseWheel").at(-1);
  assert.equal(wheel?.body?.params?.deltaY, 819, "queued wheel deltas are summed (2..40)");
  assert.equal(wheel?.body?.params?.x, 39, "latest wheel coordinates win");

  // Discrete burst: first tap held, at most maxPending queued, excess rejected cleanly.
  const firstTap = controller.input({ spaceId: 1, targetId: "t1", event: { kind: "tap", x: 1, y: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(tapCalls, 1);
  const tapBurst = Array.from({ length: 30 }, (_, index) => controller.input({
    spaceId: 1, targetId: "t1", event: { kind: "tap", x: index + 2, y: 3 },
  }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseFirstTap!();
  const tapResults = await Promise.all([firstTap, ...tapBurst]);
  const rejected = tapResults.filter((result) => result.ok === false);
  assert.ok(rejected.length >= 10, "overflowing discrete inputs reject cleanly");
  assert.equal(rejected.every((result) => result.reason === "input_overloaded"), true);
  assert.ok(tapResults.filter((result) => result.ok === true).length <= 17,
    "accepted discrete inputs stay bounded");
  assert.equal(tapCalls, tapResults.filter((result) => result.ok === true).length);
  assert.equal(maxActiveTaps, 1, "discrete inputs dispatch one at a time");
});

test("controller dialog input bypasses scheduler while a tap is in flight", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  let tapStarted = false;
  let releaseTap: (() => void) | null = null;
  fake.bridge.request = async (method, path, body) => {
    if (path === "/input/tap") {
      tapStarted = true;
      await new Promise<void>((resolve) => { releaseTap = resolve; });
    }
    return baseRequest(method, path, body);
  };
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });

  const tap = controller.input({ spaceId: 1, targetId: "t1", event: { kind: "tap", x: 1, y: 2 } });
  while (!tapStarted) {
    await Promise.resolve();
  }
  assert.ok(releaseTap, "tap dispatch is in flight");

  const dialog = await Promise.race([
    controller.input({ spaceId: 1, targetId: "t1", event: { kind: "dialog", action: "accept" } }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
  ]);
  assert.ok(dialog, "dialog input must not queue behind the paused tap");
  assert.equal(dialog.ok, true);
  assert.ok(fake.calls.some((call) => call.body?.method === "Page.handleJavaScriptDialog"));

  (releaseTap as () => void)();
  const tapResult = await tap;
  assert.equal(tapResult.ok, true);
});

test("controller input maps scheduler reset to space_control_changed", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  let releaseTap: (() => void) | null = null;
  fake.bridge.request = async (method, path, body) => {
    if (path === "/input/tap") {
      await new Promise<void>((resolve) => { releaseTap = resolve; });
    }
    return baseRequest(method, path, body);
  };
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });

  const first = controller.input({ spaceId: 1, targetId: "t1", event: { kind: "tap", x: 1, y: 2 } });
  const second = controller.input({ spaceId: 1, targetId: "t1", event: { kind: "tap", x: 2, y: 3 } });
  while (!releaseTap) {
    await Promise.resolve();
  }
  const released = await controller.spaceControl({ spaceId: 1, action: "release" });
  assert.equal(released.ok, true);
  assert.deepEqual(await first, { ok: false, reason: "space_control_changed" });
  assert.deepEqual(await second, { ok: false, reason: "space_control_changed" });
  (releaseTap as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 5));
});

test("spaceControl release defaults to keep_user for originally user-owned spaces", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  fake.bridge.request = async (method, path, body) => {
    if (path === "/spaces") {
      return { spaces: [{ id: 1, name: "demo", ownership: "user", recentTabTitles: [] }] };
    }
    return baseRequest(method, path, body);
  };
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });
  await controller.spaceControl({ spaceId: 1, action: "release" });
  const release = fake.calls.find((call) => (
    call.path === "/space/control" && call.body?.action === "release"
  ));
  assert.equal(release?.body?.releaseMode, "keep_user");
});

test("controller input preserves input_timeout distinction from worker and transport failures", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  fake.bridge.request = async (method, path, body) => {
    const parsed = Body.parse(body);
    if (path === "/input/tap" || path === "/input/text-delta") {
      throw new Error("input_timeout");
    }
    if (path === "/cdp" && (
      parsed?.method === "Input.insertText"
      || parsed?.method === "Page.handleJavaScriptDialog"
    )) {
      throw new Error("input_timeout");
    }
    return baseRequest(method, path, body);
  };
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });

  assert.deepEqual(
    await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "insertText", text: "x" } }),
    { ok: false, reason: "input_timeout" },
  );
  assert.deepEqual(
    await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "tap", x: 1, y: 2 } }),
    { ok: false, reason: "input_timeout" },
  );
  assert.deepEqual(
    await controller.input({
      spaceId: 1, targetId: "t1", event: { kind: "textDelta", deleteCount: 0, insertText: "x" },
    }),
    { ok: false, reason: "input_timeout" },
  );
  assert.deepEqual(
    await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "dialog", action: "dismiss" } }),
    { ok: false, reason: "input_timeout" },
  );
});

test("refreshCaptcha enforces controlled and inline leases, suppresses duplicate watcher alerts, and sanitizes errors", async () => {
  const fake = fakeBridge();
  const baseRequest = fake.bridge.request;
  let clock = 10_000;
  let suppressedDuringRefresh = false;
  let failRefresh = false;

  const refreshedForm = {
    signature: "f1:captcha",
    isAuthForm: true,
    fields: [
      { id: "ego-field-0", kind: "captcha", label: "Security code", placeholder: null, autocomplete: null, hasValue: false },
    ],
    submitLabel: "Sign in",
    hasOAuthOrCaptcha: false,
    captchaImage: {
      mimeType: "image/png",
      dataBase64: "RlJFU0hfUE5H",
      width: 140,
      height: 48,
      fieldId: "ego-field-0",
      canRefresh: true,
    },
  };

  const controller = createController({
    bridge: {
      ...fake.bridge,
      async request(method, path, body) {
        if (path === "/form/refresh-captcha") {
          if (failRefresh) throw new Error("bridge exploded with SECRET_CAPTCHA_URL");
          suppressedDuringRefresh = controller.wasSelfReleased(1);
          clock += 20;
          fake.calls.push({ method, path, body: Body.parse(body) });
          return { ok: true, form: refreshedForm, url: "https://a.test/login" };
        }
        return baseRequest(method, path, body);
      },
    },
    settings: () => SETTINGS,
    now: () => clock,
  });

  // Controlled mode without lease refuses cleanly.
  const noLease = await controller.refreshCaptcha({ spaceId: 1, targetId: "t1", signature: "f1:captcha" });
  assert.deepEqual(noLease, { ok: false, form: null, reason: "control lease required" });

  // Inline mode when uncontrolled succeeds and marks selfReleased.
  const inlineOk = await controller.refreshCaptcha({
    spaceId: 1, targetId: "t1", signature: "f1:captcha", mode: "inline",
  });
  assert.equal(inlineOk.ok, true);
  assert.equal(inlineOk.form?.captchaImage?.dataBase64, "RlJFU0hfUE5H");
  assert.equal(suppressedDuringRefresh, true);
  assert.equal(controller.wasSelfReleased(1), true);

  // Inline mode refuses with space_in_use once controlled, while controlled mode succeeds.
  await controller.spaceControl({ spaceId: 1, action: "take" });
  const blocked = await controller.refreshCaptcha({
    spaceId: 1, targetId: "t1", signature: "f1:captcha", mode: "inline",
  });
  assert.deepEqual(blocked, { ok: false, form: null, reason: "space_in_use" });

  const controlledOk = await controller.refreshCaptcha({
    spaceId: 1, targetId: "t1", signature: "f1:captcha", mode: "controlled",
  });
  assert.equal(controlledOk.ok, true);

  // Bridge errors never leak raw detail.
  failRefresh = true;
  const failed = await controller.refreshCaptcha({
    spaceId: 1, targetId: "t1", signature: "f1:captcha", mode: "controlled",
  });
  assert.deepEqual(failed, { ok: false, form: null, reason: "refresh_captcha_failed" });
  assert.equal(JSON.stringify(failed).includes("SECRET_CAPTCHA_URL"), false);
});
