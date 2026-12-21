import assert from "node:assert/strict";
import test from "node:test";
import {
  detectSearchEnginePreset,
  parseInterval,
  SEARCH_ENGINE_PRESETS,
  searchEnginePresetUrl,
} from "../client/settings-draft";
import { displayProfile, selectedSpaceTitle } from "../client/space-labels";
import en from "../client/locales/en.json";
import ko from "../client/locales/ko.json";
import {
  applyFocus,
  initialDrawer,
  isSameBannerTarget,
  keyboardTypes,
  reconcileAutoFocusedSpaces,
  resolveEffectiveDisplayMode,
  resolveGatedDisplayMode,
  resolveRetainedBannerSpace,
  resolveShowUnassignedBanner,
  selectBannerSpace,
  shouldSuppressUtilityBlur,
} from "../shared/browser";
import {
  EgoFocusedInputSchema,
  EgoInputEventSchema,
  EgoSummaryEventSchema,
  egoInputRpc,
  normalizeNavigationUrl,
  type EgoSummaryEvent,
} from "../shared/contracts";
import { createDirectInputQueue } from "../shared/direct-input";
import { DEFAULT_SEARCH_ENGINE_URL, isValidSearchEngineUrl } from "../shared/settings";

test("locale keys match and both product titles use Ego Mobile", () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ko).sort());
  assert.equal(en.title, "Ego Mobile");
  assert.equal(ko.title, en.title);
  assert.equal(en.settings, "Ego Mobile Settings");
  assert.equal(ko.settings, "Ego Mobile 설정");
});

test("only the first waiting space for this exact, nonempty agent can appear in chat", () => {
  const owners = [undefined, null, "", "other", "agent", "agent"];
  const summary = EgoSummaryEventSchema.parse({
    type: "summary", available: true, waitingCount: owners.length, totalSpaces: owners.length,
    waitingSpaces: owners.map((ownerAgentId, id) => ({ id, ownerAgentId, name: "Space", recentTabTitles: [] })),
  });
  for (const agent of [undefined, null, "", " ", "missing", "Agent"]) {
    assert.equal(selectBannerSpace(summary, agent), null);
  }
  assert.equal(selectBannerSpace(null, "agent"), null);
  assert.equal(selectBannerSpace(summary, "agent")?.id, 4);
  assert.equal(selectBannerSpace(summary, "other")?.id, 3);
});

test("showUnassignedBanner shows unowned waiting spaces only when no bound space exists, and never shows another agent's space", () => {
  const summary = EgoSummaryEventSchema.parse({
    type: "summary",
    available: true,
    waitingCount: 3,
    totalSpaces: 3,
    waitingSpaces: [
      { id: 10, ownerAgentId: "other-agent", name: "Other", recentTabTitles: [] },
      { id: 11, ownerAgentId: null, name: "Unassigned", recentTabTitles: [] },
      { id: 12, ownerAgentId: "my-agent", name: "Mine", recentTabTitles: [] },
    ],
  });

  // Bound space takes precedence over unassigned space.
  assert.equal(selectBannerSpace(summary, "my-agent", { showUnassigned: true })?.id, 12);
  // Another agent falls back to unassigned space #11 when showUnassigned is true, never #10.
  assert.equal(selectBannerSpace(summary, "third-agent", { showUnassigned: true })?.id, 11);
  // When only another agent's space is waiting, unassigned fallback still returns null.
  const otherOnly = { ...summary, waitingSpaces: [summary.waitingSpaces[0]] };
  assert.equal(selectBannerSpace(otherOnly, "third-agent", { showUnassigned: true }), null);
  // Offline summary never renders a banner.
  assert.equal(selectBannerSpace({ ...summary, available: false }, "my-agent", { showUnassigned: true }), null);
});

test("focus metadata strips extra fields and defaults to text", () => {
  const result = egoInputRpc.output.parse({
    ok: true, reason: null, focusedInput: { editable: true, value: "never-return" },
  });
  assert.deepEqual(result.focusedInput, { editable: true, inputType: "text" });
});

test("editable taps open and mask, empty automatic drawers close, manual drawers and drafts stay", () => {
  const password = EgoFocusedInputSchema.parse({ editable: true, inputType: "password", placeholder: "PIN" });
  const email = EgoFocusedInputSchema.parse({ editable: true, inputType: "email" });
  const outside = EgoFocusedInputSchema.parse({ editable: false });
  const open = applyFocus(initialDrawer, password);
  assert.equal(open.mode, "auto");
  assert.equal(open.masked, true);
  assert.equal(open.field?.placeholder, "PIN");
  assert.equal(applyFocus(open, email).masked, false);
  assert.equal(keyboardTypes[email.inputType], "email-address");
  assert.deepEqual(applyFocus(open, outside), initialDrawer);
  const manualOutside = applyFocus({ ...open, mode: "manual" }, outside);
  assert.equal(manualOutside.mode, "manual");
  assert.equal(manualOutside.field, null);
  assert.equal(manualOutside.masked, false, "clears masked when leaving password field with empty text");
  const draft = { ...open, text: "draft" };
  assert.deepEqual(applyFocus(draft, outside), draft);
  assert.equal(applyFocus(draft, email).masked, true);
});

test("interval drafts only accept whole seconds within each setting's limits", () => {
  for (const [field, min, max] of [
    ["handoffPollSeconds", 3, 60],
    ["idleReleaseSeconds", 30, 900],
  ] as const) {
    for (const draft of ["", " ", "-5", "3.5", "3e1", "0x30", String(min - 1), String(max + 1)]) {
      assert.equal(parseInterval(field, draft), null);
    }
    assert.equal(parseInterval(field, String(min)), min);
    assert.equal(parseInterval(field, String(max)), max);
  }
});

test("profile labels fall back to the translated name, not an ID", () => {
  for (const locale of [en, ko]) {
    for (const name of ["", " ", null, undefined]) {
      assert.equal(displayProfile(name, locale.defaultProfile), locale.defaultProfile);
      assert.equal(displayProfile(name, locale.defaultProfile, 0), `${locale.defaultProfile} 1`);
      assert.equal(displayProfile(name, locale.defaultProfile, 2), `${locale.defaultProfile} 3`);
    }
    assert.equal(displayProfile("  Work  ", locale.defaultProfile), "Work");
    assert.equal(displayProfile("  Work  ", locale.defaultProfile, 0), "Work");
    assert.match(locale.settingsRange, /{{min}}.*{{max}}/);
  }
});

test("unassigned banner stays disabled while settings are loading and native blur suppression stays off", () => {
  const summary = EgoSummaryEventSchema.parse({
    type: "summary",
    available: true,
    waitingCount: 1,
    totalSpaces: 1,
    waitingSpaces: [{ id: 5, ownerAgentId: null, name: "Unowned", recentTabTitles: [] }],
  });

  // Loading / invalid settings must evaluate showUnassignedBanner to false so nothing flickers.
  const loadingShowUnassigned = resolveShowUnassignedBanner("loading", true);
  assert.equal(loadingShowUnassigned, false);
  assert.equal(selectBannerSpace(summary, "agent-1", { showUnassigned: loadingShowUnassigned }), null);
  assert.equal(resolveShowUnassignedBanner("invalid", true), false);
  assert.equal(resolveShowUnassignedBanner("ready", false), false);
  assert.equal(resolveShowUnassignedBanner("ready", true), true);

  // Native platforms must never suppress onBlur buffer resets on utility key presses.
  assert.equal(shouldSuppressUtilityBlur(false, true), false);
  assert.equal(shouldSuppressUtilityBlur(false, false), false);
  assert.equal(shouldSuppressUtilityBlur(true, true), true);
  assert.equal(shouldSuppressUtilityBlur(true, false), false);
});

test("panel title follows space zero, renaming, going offline and returning to the list", () => {
  const summary = EgoSummaryEventSchema.parse({
    type: "summary", available: true, waitingCount: 1, totalSpaces: 1,
    waitingSpaces: [{ id: 0, name: "  Work  ", recentTabTitles: [] }],
  });
  assert.equal(selectedSpaceTitle(summary, 0), "Work");
  summary.waitingSpaces[0].name = "Records";
  assert.equal(selectedSpaceTitle(summary, 0), "Records");
  assert.equal(selectedSpaceTitle(summary, 1), null);
  assert.equal(selectedSpaceTitle(summary, null), null);
  assert.equal(selectedSpaceTitle({ ...summary, available: false }, 0), null);
  assert.equal(selectedSpaceTitle(null, 0), null);
});

test("search engine presets detect Google, DuckDuckGo, Naver, and custom templates", () => {
  assert.equal(detectSearchEnginePreset(""), "google");
  assert.equal(detectSearchEnginePreset("   "), "google");
  assert.equal(detectSearchEnginePreset(DEFAULT_SEARCH_ENGINE_URL), "google");
  assert.equal(detectSearchEnginePreset(searchEnginePresetUrl("google")), "google");
  assert.equal(detectSearchEnginePreset("https://duckduckgo.com/?q={query}"), "duckduckgo");
  assert.equal(detectSearchEnginePreset("https://search.naver.com/search.naver?query={query}"), "naver");
  assert.equal(detectSearchEnginePreset("  https://search.naver.com/search.naver?query={query}  "), "naver");
  assert.equal(detectSearchEnginePreset("https://kagi.com/search?q={query}"), "custom");
  assert.equal(detectSearchEnginePreset("https://example.com/find"), "custom");

  for (const preset of SEARCH_ENGINE_PRESETS) {
    const url = searchEnginePresetUrl(preset.id);
    assert.equal(url, preset.url);
    assert.equal(isValidSearchEngineUrl(url), true);
    assert.equal(url.includes("{query}"), true);
    const nav = normalizeNavigationUrl("paseo test", url);
    assert.equal(nav.ok, true);
  }
});

test("locale placeholders match between en and ko and avoid legacy or banned text", () => {
  const placeholderNames = (text: string): string[] =>
    Array.from(text.matchAll(/{{([a-zA-Z0-9_]+)}}/g), (match) => match[1]).sort();

  for (const key of Object.keys(en) as Array<keyof typeof en>) {
    assert.deepEqual(
      placeholderNames(en[key]),
      placeholderNames(ko[key]),
      `placeholder mismatch for ${key}`,
    );
    assert.equal(/[—~]/.test(en[key]), false, `unexpected punctuation in en.${key}`);
    assert.equal(/[—~]/.test(ko[key]), false, `unexpected punctuation in ko.${key}`);
  }
  assert.equal(/\bPATH\b/i.test(en.settingsPathHint), false);
  assert.equal(/\bPATH\b/i.test(ko.settingsPathHint), false);
  assert.equal(en.paste, "Paste");
  assert.equal(ko.paste, "붙여넣기");
  assert.equal(en.pastePlaceholder, "Paste text here");
  assert.equal(ko.pastePlaceholder, "여기에 붙여넣기");
});

test("inline paste textDelta flushes pending deltas first and preserves exact whitespace", async () => {
  const wire: string[] = [];
  const resolvers: Array<(ok: boolean) => void> = [];
  const queue = createDirectInputQueue((delta) => {
    wire.push(`delta:${delta.deleteCount}:${delta.insertText}`);
    return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
  }, { useSentinel: false });

  queue.update("pre");
  const pastedSecret = "  p@ss word! ";
  const pasteEvent = EgoInputEventSchema.parse({
    kind: "textDelta",
    deleteCount: 0,
    insertText: pastedSecret,
  });
  const pastePromise = queue.enqueueKey(
    () => {
      assert.equal(pasteEvent.kind, "textDelta");
      wire.push(`paste:${pasteEvent.deleteCount}:${pasteEvent.insertText}`);
      return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
    },
    { cancelOnDeltaFailure: false, nextUseSentinel: false },
  );

  // Typing queued right after paste waits behind the paste textDelta in a fresh empty segment.
  queue.update("!");
  assert.deepEqual(wire, ["delta:0:pre"]);

  resolvers.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(wire, ["delta:0:pre", `paste:0:${pastedSecret}`]);

  resolvers.shift()!(true);
  assert.equal(await pastePromise, true);
  assert.deepEqual(wire, ["delta:0:pre", `paste:0:${pastedSecret}`, "delta:0:!"]);

  resolvers.shift()!(true);
  assert.equal(await queue.flush(), true);
});

test("banner selection excludes archived and unknown ownerStatus from both owned and unassigned paths", () => {
  const summary = EgoSummaryEventSchema.parse({
    type: "summary",
    available: true,
    waitingCount: 4,
    totalSpaces: 4,
    waitingSpaces: [
      { id: 20, ownerAgentId: "agent-1", ownerStatus: "archived", name: "Archived", recentTabTitles: [] },
      { id: 21, ownerAgentId: "agent-1", ownerStatus: "unknown", name: "Unknown", recentTabTitles: [] },
      { id: 22, ownerAgentId: null, ownerStatus: "unassigned", name: "Open", recentTabTitles: [] },
      { id: 23, ownerAgentId: null, ownerStatus: "archived", name: "Hidden", recentTabTitles: [] },
    ],
  });
  assert.equal(selectBannerSpace(summary, "agent-1"), null);
  assert.equal(selectBannerSpace(summary, "agent-1", { showUnassigned: true })?.id, 22);
  assert.equal(selectBannerSpace({ ...summary, waitingSpaces: [summary.waitingSpaces[0], summary.waitingSpaces[2]] }, "agent-1"), null);
  assert.equal(selectBannerSpace({ ...summary, waitingSpaces: [summary.waitingSpaces[0], summary.waitingSpaces[2]] }, "agent-1", { showUnassigned: true })?.id, 22);
  // An unassigned fallback must be explicitly unassigned (unknown and archived are rejected).
  const fallbackOnly = { ...summary, waitingSpaces: [summary.waitingSpaces[1], summary.waitingSpaces[3]] };
  assert.equal(selectBannerSpace(fallbackOnly, "agent-1", { showUnassigned: true }), null);
  const ownedUnknown = { ...summary, waitingSpaces: [summary.waitingSpaces[1]] };
  assert.equal(selectBannerSpace(ownedUnknown, "agent-1", { showUnassigned: true }), null);
});

test("resolveEffectiveDisplayMode maps auto per runtime and preserves explicit modes", () => {
  assert.equal(resolveEffectiveDisplayMode("auto", "native_mobile"), "mobile_stream");
  assert.equal(resolveEffectiveDisplayMode("auto", "mobile_web"), "mobile_stream");
  assert.equal(resolveEffectiveDisplayMode("auto", "desktop_electron"), "desktop_app");
  assert.equal(resolveEffectiveDisplayMode("auto", "desktop_web"), "desktop_app");
  const runtimes = ["native_mobile", "mobile_web", "desktop_electron", "desktop_web"] as const;
  for (const mode of ["desktop_app", "mobile_stream", "hidden"] as const) {
    for (const runtime of runtimes) {
      assert.equal(resolveEffectiveDisplayMode(mode, runtime), mode, `${mode} on ${runtime}`);
    }
  }
});

test("resolveGatedDisplayMode fails closed until device settings are ready", () => {
  for (const status of ["loading", "error", "uninitialized"]) {
    for (const mode of ["auto", "desktop_app", "mobile_stream", "hidden"] as const) {
      for (const runtime of ["native_mobile", "desktop_web"] as const) {
        assert.equal(resolveGatedDisplayMode(status, mode, runtime), null, `${status}/${mode}/${runtime}`);
      }
    }
  }
  assert.equal(resolveGatedDisplayMode("ready", undefined, "desktop_web"), null);
  assert.equal(resolveGatedDisplayMode("ready", "hidden", "desktop_web"), "hidden");
  assert.equal(resolveGatedDisplayMode("ready", "desktop_app", "mobile_web"), "desktop_app");
  assert.equal(resolveGatedDisplayMode("ready", "mobile_stream", "desktop_electron"), "mobile_stream");
  assert.equal(resolveGatedDisplayMode("ready", "auto", "mobile_web"), "mobile_stream");
  assert.equal(resolveGatedDisplayMode("ready", "auto", "native_mobile"), "mobile_stream");
  assert.equal(resolveGatedDisplayMode("ready", "auto", "desktop_web"), "desktop_app");
  assert.equal(resolveGatedDisplayMode("ready", "auto", "desktop_electron"), "desktop_app");
});

test("isSameBannerTarget rejects switched chat agents and waiting spaces", () => {
  const current = { agentId: "agent-a", spaceId: 10 };
  assert.equal(isSameBannerTarget(current, { agentId: "agent-a", spaceId: 10 }), true);
  assert.equal(isSameBannerTarget(current, { agentId: "agent-b", spaceId: 10 }), false);
  assert.equal(isSameBannerTarget(current, { agentId: "agent-a", spaceId: 11 }), false);
  assert.equal(isSameBannerTarget(current, { agentId: "agent-b", spaceId: 11 }), false);
  assert.equal(isSameBannerTarget({ agentId: "agent-a", spaceId: null }, { agentId: "agent-a", spaceId: 10 }), false);
  assert.equal(isSameBannerTarget({ agentId: "agent-a", spaceId: null }, { agentId: "agent-a", spaceId: null }), true);
});

test("retained banner space stays bound to the active session and current ownership", () => {
  const space = {
    id: 40,
    name: "Owned",
    recentTabTitles: [],
    ownerAgentId: "agent-a",
    ownerStatus: "owned" as const,
  };
  const retained = { agentId: "agent-a", space };
  const summary = EgoSummaryEventSchema.parse({
    type: "summary",
    available: true,
    waitingCount: 1,
    totalSpaces: 1,
    waitingSpaces: [space],
  });
  assert.equal(resolveRetainedBannerSpace(retained, "agent-a", summary)?.id, 40);
  assert.equal(resolveRetainedBannerSpace(retained, "agent-b", summary), null);
  assert.equal(resolveRetainedBannerSpace(null, "agent-a", summary), null);
  // Transiently unavailable summaries do not discard the retained space for the same session.
  assert.equal(
    resolveRetainedBannerSpace(retained, "agent-a", { ...summary, available: false })?.id,
    40,
  );
  // Ownership moves away from the chat agent or becomes archived/unknown.
  for (const moved of [
    { ownerAgentId: "agent-b", ownerStatus: "owned" as const },
    { ownerAgentId: null, ownerStatus: "unassigned" as const },
    { ownerAgentId: null, ownerStatus: "owned" as const },
    { ownerAgentId: "agent-a", ownerStatus: "archived" as const },
    { ownerAgentId: "agent-a", ownerStatus: "unknown" as const },
  ]) {
    const changed = EgoSummaryEventSchema.parse({
      type: "summary",
      available: true,
      waitingCount: 1,
      totalSpaces: 1,
      waitingSpaces: [{ ...space, ...moved }],
    });
    assert.equal(
      resolveRetainedBannerSpace(retained, "agent-a", changed),
      null,
      `${moved.ownerStatus}:${String(moved.ownerAgentId)}`,
    );
  }
  // Unassigned retention survives while still unassigned, but not after another agent claims it.
  const unassignedSpace = { ...space, ownerAgentId: null, ownerStatus: "unassigned" as const };
  const unassignedRetained = { agentId: "agent-a", space: unassignedSpace };
  const unassignedSummary = EgoSummaryEventSchema.parse({
    ...summary,
    waitingSpaces: [unassignedSpace],
  });
  assert.equal(
    resolveRetainedBannerSpace(unassignedRetained, "agent-a", unassignedSummary)?.id,
    40,
  );
  const claimedSummary = EgoSummaryEventSchema.parse({
    ...summary,
    waitingSpaces: [{ ...unassignedSpace, ownerAgentId: "agent-b", ownerStatus: "owned" }],
  });
  assert.equal(resolveRetainedBannerSpace(unassignedRetained, "agent-a", claimedSummary), null);
  const adoptedSummary = EgoSummaryEventSchema.parse({
    ...summary,
    waitingSpaces: [{ ...unassignedSpace, ownerAgentId: "agent-a", ownerStatus: "owned" }],
  });
  assert.equal(resolveRetainedBannerSpace(unassignedRetained, "agent-a", adoptedSummary)?.id, 40);
});

test("retained banner space is discarded when waiting exits and summary.spaces ownership changes", () => {
  const space = {
    id: 41,
    name: "Owned",
    recentTabTitles: [],
    ownerAgentId: "agent-a",
    ownerStatus: "owned" as const,
  };
  const retained = { agentId: "agent-a", space };
  const summaryBase = {
    type: "summary" as const,
    available: true,
    waitingCount: 0,
    totalSpaces: 1,
    waitingSpaces: [],
  };
  const sameOwner = EgoSummaryEventSchema.parse({
    ...summaryBase,
    spaces: [{
      id: 41,
      name: "Owned",
      ownership: "agentDelegatedToUser",
      recentTabTitles: [],
      ownerAgentId: "agent-a",
      ownerStatus: "owned",
    }],
  });
  assert.equal(resolveRetainedBannerSpace(retained, "agent-a", sameOwner)?.id, 41);

  const moved = EgoSummaryEventSchema.parse({
    ...summaryBase,
    spaces: [{
      id: 41,
      name: "Owned",
      ownership: "agent",
      recentTabTitles: [],
      ownerAgentId: "agent-b",
      ownerStatus: "owned",
    }],
  });
  assert.equal(resolveRetainedBannerSpace(retained, "agent-a", moved), null);

  for (const ownerStatus of ["archived", "unknown"] as const) {
    const discarded = EgoSummaryEventSchema.parse({
      ...summaryBase,
      spaces: [{
        id: 41,
        name: "Owned",
        ownership: "agent",
        recentTabTitles: [],
        ownerAgentId: null,
        ownerStatus,
      }],
    });
    assert.equal(
      resolveRetainedBannerSpace(retained, "agent-a", discarded),
      null,
      ownerStatus,
    );
  }
});

test("reconcileAutoFocusedSpaces keeps dedupe across reconnects and clears only explicitly exited spaces", () => {
  const summaryFor = (ids: readonly number[]): EgoSummaryEvent => EgoSummaryEventSchema.parse({
    type: "summary",
    available: true,
    waitingCount: ids.length,
    totalSpaces: ids.length,
    waitingSpaces: ids.map((id) => ({
      id,
      name: `Space ${id}`,
      ownerAgentId: "agent-a",
      ownerStatus: "owned",
      recentTabTitles: [],
    })),
  });
  const offline = EgoSummaryEventSchema.parse({
    type: "summary",
    available: false,
    waitingCount: 0,
    totalSpaces: 0,
    waitingSpaces: [],
  });
  const focused: ReadonlySet<number> = new Set([30]);
  const empty: ReadonlySet<number> = new Set();

  // Reconnect / transient undefined / unavailable summaries never reset dedupe.
  assert.equal(reconcileAutoFocusedSpaces(null, focused), focused);
  assert.equal(reconcileAutoFocusedSpaces(undefined, focused), focused);
  assert.equal(reconcileAutoFocusedSpaces(offline, focused), focused);
  assert.equal(reconcileAutoFocusedSpaces(summaryFor([30, 31]), focused), focused);
  assert.equal(reconcileAutoFocusedSpaces(summaryFor([31]), empty), empty);

  // Explicit fresh summary without an auto-focused space removes only that ID.
  const withoutThirty = reconcileAutoFocusedSpaces(summaryFor([31]), new Set([30, 31]));
  assert.deepEqual([...withoutThirty], [31]);
  assert.deepEqual([...reconcileAutoFocusedSpaces(summaryFor([32]), focused)], []);

  // Exit-and-reenter clears the ID so a later waiting summary can auto-focus it again.
  let autoFocused: ReadonlySet<number> = reconcileAutoFocusedSpaces(summaryFor([30]), focused);
  assert.equal(autoFocused.has(30), true);
  autoFocused = reconcileAutoFocusedSpaces(summaryFor([31]), autoFocused);
  assert.deepEqual([...autoFocused], []);
  autoFocused = new Set([...autoFocused, 30]);
  assert.deepEqual([...autoFocused], [30]);
});

test("auto-focus dedupe does not reopen spaces after waiting order changes", () => {
  const summaryFor = (ids: readonly number[]): EgoSummaryEvent => EgoSummaryEventSchema.parse({
    type: "summary",
    available: true,
    waitingCount: ids.length,
    totalSpaces: ids.length,
    waitingSpaces: ids.map((id) => ({
      id,
      name: `Space ${id}`,
      ownerAgentId: "agent-a",
      ownerStatus: "owned",
      recentTabTitles: [],
    })),
  });
  const openCalls: number[] = [];
  let autoFocused: ReadonlySet<number> = new Set();
  const applySummary = (summary: EgoSummaryEvent) => {
    autoFocused = reconcileAutoFocusedSpaces(summary, autoFocused);
    const selected = selectBannerSpace(summary, "agent-a");
    if (!selected || autoFocused.has(selected.id)) {
      return;
    }
    autoFocused = new Set([...autoFocused, selected.id]);
    openCalls.push(selected.id);
  };

  applySummary(summaryFor([1, 2]));
  applySummary(summaryFor([2, 1]));
  applySummary(summaryFor([1, 2]));

  assert.deepEqual(openCalls, [1, 2]);
  assert.deepEqual([...autoFocused].sort((a, b) => a - b), [1, 2]);
});
