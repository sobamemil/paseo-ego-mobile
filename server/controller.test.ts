import assert from "node:assert/strict";
import test from "node:test";
import { createController } from "./controller";
import type { StreamHandle, WorkerBridge, WorkerInfo } from "./worker-manager";
import type { EgoMobileSettings } from "../shared/settings";

const SETTINGS: EgoMobileSettings = {
  egoBrowserPath: "",
  frameFormat: "webp",
  quality: "medium",
  notifyOnHandoff: true,
  handoffPollSeconds: 5,
  defaultProfileId: "",
  idleReleaseSeconds: 120,
};

interface Recorded {
  method: string;
  path: string;
  body?: unknown;
}

function fakeBridge(info: WorkerInfo | Error = { port: 1, pid: 1, nodeVersion: "v1", version: "0.6.5" }) {
  const calls: Recorded[] = [];
  const streams: Array<{ query: Record<string, string | number>; closed: boolean }> = [];
  const bridge: WorkerBridge = {
    async ensure() {
      if (info instanceof Error) throw info;
      return info;
    },
    async request<T = unknown>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
      calls.push({ method, path, body });
      if (path === "/spaces") {
        return {
          spaces: [
            { id: 1, name: "demo", ownership: "agentDelegatedToUser", recentTabTitles: [] },
            { id: 2, name: "other", ownership: "agent", recentTabTitles: [] },
          ],
        } as T;
      }
      if (path.startsWith("/tabs")) {
        return { tabs: [{ targetId: "t1", title: "Tab", url: "https://a.test/" }], activeTargetId: "t1" } as T;
      }
      if (path === "/space/create") return { space: { id: 9, name: "new", ownership: "user" } } as T;
      if (path === "/space/control") return { ok: true, ownership: "user" } as T;
      if (path === "/space/close") return { ok: true } as T;
      if (path === "/tab/create") return { targetId: "t-new" } as T;
      if (path === "/cdp" && (body as { method?: string })?.method === "Page.getNavigationHistory") {
        return { result: { entries: [{ id: "h0" }, { id: "h1" }], currentIndex: 1 } } as T;
      }
      return { ok: true } as T;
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
    && (call.body as { action?: string })?.action === "release");
  // Space 1 was agentDelegatedToUser, so release defaults to restore.
  assert.equal((releaseCall?.body as { releaseMode?: string })?.releaseMode, "restore");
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
  assert.equal(unowned.reason, "control lease required");

  await controller.spaceControl({ spaceId: 1, action: "take" });
  const bad = await controller.navigate({ spaceId: 1, targetId: "t1", action: "goto", url: "javascript:x" });
  assert.equal(bad.ok, false);
  const ok = await controller.navigate({ spaceId: 1, targetId: "t1", action: "goto", url: "example.test" });
  assert.equal(ok.ok, true);
  const goto = fake.calls.find((call) => (call.body as { method?: string })?.method === "Page.navigate");
  assert.equal((goto?.body as { targetId?: string })?.targetId, "t1");
  assert.equal((goto?.body as { params?: { url?: string } })?.params?.url, "https://example.test/");

  const back = await controller.navigate({ spaceId: 1, targetId: "t1", action: "back" });
  assert.equal(back.ok, true);
  const history = fake.calls.find((call) => (call.body as { method?: string })?.method === "Page.navigateToHistoryEntry");
  assert.equal((history?.body as { params?: { entryId?: string } })?.params?.entryId, "h0");
});

test("input dispatches CDP mouse, text, key and dialog events", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  const unowned = await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "tap", x: 5, y: 6 } });
  assert.equal(unowned.ok, false);
  assert.equal(unowned.reason, "control lease required");

  await controller.spaceControl({ spaceId: 1, action: "take" });
  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "tap", x: 5, y: 6 } });
  const presses = fake.calls.filter((call) => (call.body as { method?: string })?.method === "Input.dispatchMouseEvent");
  assert.equal(presses.length, 2);
  assert.equal((presses[0].body as { targetId?: string })?.targetId, "t1");
  assert.equal((presses[0].body as { params?: { type?: string } })?.params?.type, "mousePressed");
  assert.equal((presses[1].body as { params?: { type?: string } })?.params?.type, "mouseReleased");

  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "insertText", text: "hi" } });
  const text = fake.calls.find((call) => (call.body as { method?: string })?.method === "Input.insertText");
  assert.equal((text?.body as { params?: { text?: string } })?.params?.text, "hi");

  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "keyPress", key: "Enter" } });
  const keys = fake.calls.filter((call) => (call.body as { method?: string })?.method === "Input.dispatchKeyEvent");
  assert.equal(keys.length, 2);

  await controller.input({ spaceId: 1, targetId: "t1", event: { kind: "dialog", action: "accept" } });
  const dialog = fake.calls.find((call) => (call.body as { method?: string })?.method === "Page.handleJavaScriptDialog");
  assert.equal((dialog?.body as { params?: { accept?: boolean } })?.params?.accept, true);
});

test("input wheel anchors at the viewport centre, not the corner", async () => {
  const fake = fakeBridge();
  const controller = controllerWith(fake.bridge);
  await controller.spaceControl({ spaceId: 1, action: "take" });
  const result = await controller.input({
    spaceId: 1, targetId: "t1", event: { kind: "wheel", deltaX: 0, deltaY: 120 },
  });
  assert.equal(result.ok, true);
  const wheel = fake.calls.find((call) => (call.body as { params?: { type?: string } })?.params?.type === "mouseWheel");
  assert.ok(wheel, "wheel dispatches a mouseWheel event");
  const params = (wheel?.body as { params?: { x?: number; y?: number; deltaY?: number } }).params;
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
  // Only one worker SSE for the shared room.
  assert.equal(fake.streams.length, 1);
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