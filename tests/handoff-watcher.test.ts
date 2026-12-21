import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpaceOwnerStore, type SpaceOwnerStore } from "../server/space-owners";
import assert from "node:assert/strict";
import test from "node:test";
import { createHandoffWatcher, sortSpaces } from "../server/handoff-watcher";
import type { WorkerBridge } from "../server/worker-manager";
import { DEFAULT_SEARCH_ENGINE_URL, type EgoMobileSettings } from "../shared/settings";
import type { EgoTaskSpace } from "../shared/contracts";

const SETTINGS: EgoMobileSettings = {
  egoBrowserPath: "",
  frameFormat: "webp",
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

function bridgeWith(spaces: EgoTaskSpace[] | Error): WorkerBridge & { requests: number } {
  const state = { requests: 0 };
  return {
    get requests() { return state.requests; },
    async ensure() { return { port: 1, pid: 1, nodeVersion: "v1", version: "0.6.5" }; },
    async request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
      state.requests += 1;
      if (spaces instanceof Error) throw spaces;
      if (path.startsWith("/spaces")) return { spaces };
      return { ok: true };
    },
    openStream() { return { close() {}, done: Promise.resolve() }; },
    async heartbeat() {},
    async dispose() {},
  };
}

function watcherWith(
  bridge: WorkerBridge,
  options: {
    owners?: SpaceOwnerStore;
    selfReleased?: boolean;
    notifyOnHandoff?: boolean;
  } = {},
) {
  const notifications: Array<{
    body: string;
    spaceId: string;
    open: unknown;
    data: Record<string, string>;
  }> = [];
  const enteredWaitingIds: number[] = [];
  const summaries: Array<{
    available: boolean;
    waitingCount: number;
    totalSpaces: number;
    waitingSpaces: unknown[];
    spaces: unknown[];
  }> = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const watcher = createHandoffWatcher({
    bridge,
    owners: options.owners,
    settings: () => ({
      ...SETTINGS,
      notifyOnHandoff: options.notifyOnHandoff ?? true,
    }),
    wasSelfReleased: () => options.selfReleased ?? false,
    notify: (input) => {
      notifications.push({
        body: input.body,
        spaceId: input.data.spaceId,
        open: input.open,
        data: input.data,
      });
    },
    onSpaceEnteredWaiting: (spaceId) => enteredWaitingIds.push(spaceId),
    onSummary: (summary) => summaries.push(summary),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return setTimeout(() => {}, 0); },
    clearTimer: () => {},
  });
  return { watcher, notifications, enteredWaitingIds, summaries, timers };
}

test("first poll seeds ownership without notifying", async () => {
  const spaces: EgoTaskSpace[] = [
    { id: 1, name: "demo", ownership: "agentDelegatedToUser", recentTabTitles: ["Doc"] },
  ];
  const { watcher, notifications, summaries } = watcherWith(bridgeWith(spaces));
  const summary = await watcher.pollOnce();
  assert.equal(notifications.length, 0, "seeding never notifies");
  assert.equal(summary?.waitingCount, 1);
  assert.equal(summary?.totalSpaces, 1);
  assert.deepEqual(summary?.waitingSpaces[0], {
    ownerAgentId: null,
    ownerStatus: "unassigned",
    id: 1,
    name: "demo",
    recentTabTitles: ["Doc"],
  });
  assert.equal(summaries.length, 1);
});

test("transition into waiting notifies once with the space id", async () => {
  const spaces: EgoTaskSpace[] = [
    { id: 2, name: "handoff", ownership: "agent", recentTabTitles: [] },
  ];
  const bridge = bridgeWith(spaces);
  const { watcher, notifications } = watcherWith(bridge);
  await watcher.pollOnce();
  assert.equal(notifications.length, 0);
  // Agent hands the space to the user.
  spaces[0] = { ...spaces[0], ownership: "agentDelegatedToUser" };
  await watcher.pollOnce();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].spaceId, "2");
  // Staying in waiting does not re-notify.
  await watcher.pollOnce();
  assert.equal(notifications.length, 1);
});

test("self-released spaces are suppressed", async () => {
  const spaces: EgoTaskSpace[] = [
    { id: 3, name: "mine", ownership: "agent", recentTabTitles: [] },
  ];
  const { watcher, notifications, enteredWaitingIds } = watcherWith(bridgeWith(spaces), { selfReleased: true });
  await watcher.pollOnce();
  spaces[0] = { ...spaces[0], ownership: "agentDelegatedToUser" };
  await watcher.pollOnce();
  assert.equal(notifications.length, 0);
  assert.deepEqual(enteredWaitingIds, [3], "entering waiting still resets resume dedup even inside self-release window");
});

test("notifications respect the settings toggle", async () => {
  const spaces: EgoTaskSpace[] = [
    { id: 4, name: "quiet", ownership: "agent", recentTabTitles: [] },
  ];
  const { watcher, notifications } = watcherWith(bridgeWith(spaces), { notifyOnHandoff: false });
  await watcher.pollOnce();
  spaces[0] = { ...spaces[0], ownership: "agentDelegatedToUser" };
  await watcher.pollOnce();
  assert.equal(notifications.length, 0);
});

test("offline polls publish empty offline summary, resolve null, and back off without notifying", async () => {
  const bridge = bridgeWith(new Error("ECONNRESET"));
  const { watcher, notifications, summaries, timers } = watcherWith(bridge);
  watcher.start();
  const summary = await watcher.pollOnce();
  assert.equal(summary, null);
  assert.equal(notifications.length, 0);
  const offlineSummary = summaries.at(-1);
  assert.deepEqual(offlineSummary, {
    available: false,
    waitingCount: 0,
    totalSpaces: 0,
    waitingSpaces: [],
    spaces: [],
  });
  // Backoff is base interval times four, capped at sixty seconds.
  const backoff = timers[timers.length - 1];
  assert.ok(backoff);
  assert.equal(backoff.ms, SETTINGS.handoffPollSeconds * 1000 * 4);
  watcher.stop();
});

test("notification fallback uses locale-neutral #id when space name is empty and polls /spaces?passive=1", async () => {
  const seenPaths: string[] = [];
  const spaces: EgoTaskSpace[] = [
    { id: 7, name: "", ownership: "agent", recentTabTitles: [] },
  ];
  const bridge: WorkerBridge = {
    async ensure() { return { port: 1, pid: 1, nodeVersion: "v1", version: "0.6.5" }; },
    async request(_method, path) {
      seenPaths.push(path);
      return { spaces };
    },
    openStream() { return { close() {}, done: Promise.resolve() }; },
    async heartbeat() {},
    async dispose() {},
  };
  const { watcher, notifications } = watcherWith(bridge);
  await watcher.pollOnce();
  spaces[0] = { ...spaces[0], ownership: "agentDelegatedToUser" };
  await watcher.pollOnce();
  assert.equal(seenPaths[0], "/spaces?passive=1");
  assert.equal(notifications[0].body, "#7");
});

test("start and stop guard the polling loop", async () => {
  const spaces: EgoTaskSpace[] = [];
  const { watcher } = watcherWith(bridgeWith(spaces));
  watcher.start();
  watcher.start();
  await watcher.pollOnce();
  watcher.stop();
  // After stop, schedule() is a no-op and no timers fire.
  const summary = await watcher.pollOnce();
  assert.equal(summary?.waitingCount, 0);
});

test("new space created in waiting state after seeding notifies once", async () => {
  const spaces: EgoTaskSpace[] = [
    { id: 1, name: "existing", ownership: "agent", recentTabTitles: [] },
  ];
  const { watcher, notifications } = watcherWith(bridgeWith(spaces));
  await watcher.pollOnce();
  assert.equal(notifications.length, 0);
  spaces.push({ id: 9, name: "instant-handoff", ownership: "agentDelegatedToUser", recentTabTitles: [] });
  await watcher.pollOnce();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].spaceId, "9");
});

test("sortSpaces orders waiting, user, agent, then ascending id", () => {
  const input: EgoTaskSpace[] = [
    { id: 5, name: "agent-5", ownership: "agent", recentTabTitles: [] },
    { id: 4, name: "user-4", ownership: "user", recentTabTitles: [] },
    { id: 3, name: "waiting-3", ownership: "agentDelegatedToUser", recentTabTitles: [] },
    { id: 2, name: "agent-2", ownership: "agent", recentTabTitles: [] },
    { id: 1, name: "waiting-1", ownership: "agentDelegatedToUser", recentTabTitles: [] },
  ];
  const sorted = sortSpaces(input);
  assert.deepEqual(sorted.map((s) => s.id), [1, 3, 4, 2, 5]);
});

test("each successful poll updates both owner lists, prunes, and fails closed on invalid edits", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ego-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "owners.json");
  const owners = createSpaceOwnerStore({ filePath });
  owners.set(1, "a");
  owners.set(2, "b");
  const { watcher } = watcherWith(bridgeWith([
    { id: 1, name: "demo", ownership: "agentDelegatedToUser", recentTabTitles: [] },
  ]), { owners });
  assert.equal((await watcher.pollOnce())?.spaces[0].ownerAgentId, "a");
  assert.equal(owners.get(2), null);
  writeFileSync(filePath, '{"1":"another"}');
  const summary = await watcher.pollOnce();
  assert.equal(summary?.waitingSpaces[0].ownerAgentId, "another");
  assert.equal(summary?.spaces[0].ownerAgentId, "another");
  writeFileSync(filePath, "{");
  const malformedSummary = await watcher.pollOnce();
  assert.equal(malformedSummary?.waitingSpaces[0].ownerAgentId, null);
  assert.equal(malformedSummary?.waitingSpaces[0].ownerStatus, "unknown");
  assert.equal(malformedSummary?.spaces[0].ownerAgentId, null);
  assert.equal(owners.get(1), null);
  assert.equal(owners.getEntry(1), null);
  assert.equal(owners.getResumeAgentId(1), null);
  assert.equal(owners.isHealthy(), false);
});

test("pollOnce called during an in-flight poll schedules one immediate follow-up poll", async () => {
  let pollCount = 0;
  let releaseFirstPoll: (() => void) | null = null;
  let spaces: EgoTaskSpace[] = [
    { id: 1, name: "waiting", ownership: "agentDelegatedToUser", recentTabTitles: [] },
  ];
  const bridge: WorkerBridge = {
    async ensure() { return { port: 1, pid: 1, nodeVersion: "v1", version: "0.6.5" }; },
    async request(_method, path) {
      if (path.startsWith("/spaces")) {
        pollCount += 1;
        if (pollCount === 1) {
          await new Promise<void>((resolve) => { releaseFirstPoll = resolve; });
        }
        return { spaces };
      }
      return { ok: true };
    },
    openStream() { return { close() {}, done: Promise.resolve() }; },
    async heartbeat() {},
    async dispose() {},
  };

  const { watcher, summaries } = watcherWith(bridge);
  const first = watcher.pollOnce();
  assert.equal(pollCount, 1);

  // Ownership changes while the first poll is in flight and triggers another pollOnce.
  spaces = [{ id: 1, name: "waiting", ownership: "agent", recentTabTitles: [] }];
  const second = watcher.pollOnce();
  assert.equal(pollCount, 1, "does not overlap concurrent worker requests");

  releaseFirstPoll!();
  await Promise.all([first, second]);

  // Give microtasks a turn to finish the queued repoll.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(pollCount, 2, "runs one immediate follow-up poll");
  assert.equal(summaries.length, 2);
  assert.equal(summaries[1].waitingCount, 0, "follow-up poll publishes updated post-submit state");
});

test("archived and unknown ownership tombstones are excluded from notification and marked in summary", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ego-watch-tombstones-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const orderPath = join(dir, "owners.json");
  const owners = createSpaceOwnerStore({ filePath: orderPath });

  const spaces: EgoTaskSpace[] = [
    { id: 20, name: "archived-space", ownership: "agent", recentTabTitles: [] },
    { id: 21, name: "unknown-space", ownership: "agent", recentTabTitles: [] },
  ];
  const { watcher, notifications } = watcherWith(bridgeWith(spaces), { owners });
  await watcher.pollOnce();

  // Archived tombstone: owner becomes null and status archived, transition stays silent.
  owners.set(20, "owner-archived");
  owners.archiveAgent("owner-archived");
  spaces[0] = { ...spaces[0], ownership: "agentDelegatedToUser" };
  let summary = await watcher.pollOnce();
  const archivedWaiting = summary?.waitingSpaces.find((space) => space.id === 20);
  assert.equal(archivedWaiting?.ownerAgentId, null);
  assert.equal(archivedWaiting?.ownerStatus, "archived");
  assert.equal(summary?.spaces.find((space) => space.id === 20)?.ownerAgentId, null);
  assert.equal(notifications.length, 0);

  // Malformed disk makes ownership unknown and suppresses notification.
  owners.set(21, "owner-missing");
  writeFileSync(orderPath, "{");
  spaces[1] = { ...spaces[1], ownership: "agentDelegatedToUser" };
  summary = await watcher.pollOnce();
  const unknownWaiting = summary?.waitingSpaces.find((space) => space.id === 21);
  assert.equal(unknownWaiting?.ownerAgentId, null);
  assert.equal(unknownWaiting?.ownerStatus, "unknown");
  assert.equal(summary?.spaces.find((space) => space.id === 21)?.ownerAgentId, null);
  assert.equal(notifications.length, 0);
});

test("handoff notifications open the bound agent or the browser screen with spaceId", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ego-watch-open-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  owners.set(30, "owner-agent", { resumeAgentId: "child-agent" });

  const spaces: EgoTaskSpace[] = [
    { id: 30, name: "owned-space", ownership: "agent", recentTabTitles: [] },
    { id: 31, name: "unassigned-space", ownership: "agent", recentTabTitles: [] },
  ];
  const { watcher, notifications } = watcherWith(bridgeWith(spaces), { owners });
  await watcher.pollOnce();

  spaces[0] = { ...spaces[0], ownership: "agentDelegatedToUser" };
  spaces[1] = { ...spaces[1], ownership: "agentDelegatedToUser" };
  await watcher.pollOnce();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(notifications.length, 2);
  const owned = notifications.find((entry) => entry.spaceId === "30");
  const unassigned = notifications.find((entry) => entry.spaceId === "31");
  assert.deepEqual(owned?.open, { type: "agent", agentId: "owner-agent" });
  assert.deepEqual(unassigned?.open, {
    type: "screen",
    screenId: "browser",
    params: { spaceId: "31" },
  });
  assert.deepEqual(unassigned?.data, { spaceId: "31" });
});

test("unhealthy metadata suppresses handoff notification until repaired", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ego-watch-health-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "owners.json");
  const owners = createSpaceOwnerStore({ filePath });
  owners.set(40, "agent-40");
  writeFileSync(filePath, "{");
  const spaces: EgoTaskSpace[] = [
    { id: 40, name: "recovered", ownership: "agent", recentTabTitles: [] },
  ];
  const { watcher, notifications } = watcherWith(bridgeWith(spaces), { owners });
  await watcher.pollOnce();
  spaces[0] = { ...spaces[0], ownership: "agentDelegatedToUser" };
  await watcher.pollOnce();
  assert.equal(notifications.length, 0, "unhealthy metadata suppresses handoff notification");
  writeFileSync(filePath, '{"40":"agent-40"}');
  await watcher.pollOnce();
  assert.equal(notifications.length, 0, "still waiting does not re-notify after recovery");
  assert.equal(owners.isHealthy(), true);
  assert.equal(owners.get(40), "agent-40");
});

test("disk read failures mark ownership unknown and suppress handoff notification", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ego-watch-read-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "owners.json");
  const owners = createSpaceOwnerStore({ filePath });
  owners.set(41, "agent-41");
  rmSync(filePath);
  mkdirSync(filePath);
  const spaces: EgoTaskSpace[] = [
    { id: 41, name: "unreadable", ownership: "agent", recentTabTitles: [] },
  ];
  const { watcher, notifications } = watcherWith(bridgeWith(spaces), { owners });
  await watcher.pollOnce();
  spaces[0] = { ...spaces[0], ownership: "agentDelegatedToUser" };
  const summary = await watcher.pollOnce();
  assert.equal(summary?.waitingSpaces[0].ownerAgentId, null);
  assert.equal(summary?.waitingSpaces[0].ownerStatus, "unknown");
  assert.equal(notifications.length, 0);
  assert.equal(owners.isHealthy(), false);
  assert.equal(owners.get(41), null);
});
