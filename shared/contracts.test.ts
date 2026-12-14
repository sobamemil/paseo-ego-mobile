import assert from "node:assert/strict";
import test from "node:test";
import {
  EgoInputEventSchema,
  EgoStreamEventSchema,
  EgoSummaryEventSchema,
  EgoTaskSpaceSchema,
  egoNavigateRpc,
  normalizeNavigationUrl,
} from "./contracts";

const examples = [
  ["example.test", "https://example.test/"],
  ["Example.Test/docs?q=one#top", "https://example.test/docs?q=one#top"],
  [" https://example.test ", "https://example.test/"],
  ["http://example.test:8080/path", "http://example.test:8080/path"],
  ["localhost:5173/demo", "http://localhost:5173/demo"],
  ["127.0.0.1:9911", "http://127.0.0.1:9911/"],
  ["[::1]:3000", "http://[::1]:3000/"],
  ["::1/path", "http://[::1]/path"],
  ["예시.테스트", new URL("https://예시.테스트").href],
] as const;
for (const [input, url] of examples) {
  test("normalizes " + input, () => {
    assert.deepEqual(normalizeNavigationUrl(input), { ok: true, url });
  });
}

test("turns a plain phrase into an escaped search query, without performing it", () => {
  const input = "Paseo 두 단어 + more";
  const result = normalizeNavigationUrl(input);
  assert.ok(result.ok);
  const url = new URL(result.url);
  assert.equal(url.origin, "https://www.google.com");
  assert.equal(url.pathname, "/search");
  assert.equal(url.searchParams.get("q"), input);
});

test("rejects unsafe schemes, ambiguous syntax and nonstandard addresses", () => {
  for (const input of [
    "", "   ", "javascript:void(0)", "JAVASCRIPT:example", "file:///example.txt",
    "data:text/plain,example", "chrome://example", "ego://example", "vbscript:example",
    "ftp://example.test", "//example.test", "https:example.test", "https:///example.test",
    "https://example.test\\other.test", "https://example.test/\nother", "https://example.test:\t123",
    "https://%65xample.test", "https://example.test:65536", "https://2130706433/",
    "http://0x7f000001/", "http://127.1", "127.002.0.1", "999.0.0.1", "https://[::gg]",
    "word".repeat(1000),
  ]) {
    const result = normalizeNavigationUrl(input);
    assert.equal(result.ok, false, input);
    assert.equal("url" in result, false, input);
  }
});

test("rejects userinfo and never returns the rejected value", () => {
  const plain = "sample-user";
  const result = normalizeNavigationUrl("https://" + plain + "@example.test");
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(result).includes(plain), false);
});

// ---------------------------------------------------------------------------
// Contract schemas
// ---------------------------------------------------------------------------

test("input events cover every interaction kind", () => {
  const events = [
    { kind: "tap", x: 10, y: 20 },
    { kind: "doubleTap", x: 1, y: 2 },
    { kind: "rightClick", x: 3, y: 4 },
    { kind: "wheel", deltaX: 0, deltaY: -120 },
    { kind: "insertText", text: "hello" },
    { kind: "keyPress", key: "Enter" },
    { kind: "dialog", action: "accept" },
    { kind: "dialog", action: "dismiss", promptText: "answer" },
  ] as const;
  for (const event of events) {
    assert.equal(EgoInputEventSchema.safeParse(event).success, true, event.kind);
  }
  assert.equal(EgoInputEventSchema.safeParse({ kind: "tap", x: 0 }).success, false);
  assert.equal(EgoInputEventSchema.safeParse({ kind: "swipe", dx: 1 }).success, false);
  assert.equal(
    (EgoInputEventSchema.parse({ kind: "tap", x: 5, y: 5 }) as { clickCount: number }).clickCount,
    1,
    "tap defaults to a single click",
  );
});

test("navigate input requires a url only for goto", () => {
  const input = egoNavigateRpc.input;
  assert.equal(input.safeParse({ spaceId: 1, targetId: "t", action: "reload" }).success, true);
  assert.equal(input.safeParse({ spaceId: 1, targetId: "t", action: "goto" }).success, true);
  assert.equal(input.safeParse({ spaceId: 1, action: "goto", url: "https://a.test" }).success, false);
  assert.equal(input.safeParse({ spaceId: 1, targetId: "t", action: "jump" }).success, false);
});

test("task spaces tolerate missing profile metadata and tab titles", () => {
  const space = EgoTaskSpaceSchema.parse({ id: 7, name: "demo", ownership: "agent" });
  assert.deepEqual(space.recentTabTitles, []);
  assert.equal(space.profileId, undefined);
  assert.equal(
    EgoTaskSpaceSchema.safeParse({ id: 7, name: "demo", ownership: "human" }).success,
    false,
  );
});

test("stream and summary events parse their documented shapes", () => {
  const frame = EgoStreamEventSchema.parse({
    type: "frame",
    sequence: 2,
    mimeType: "image/webp",
    dataBase64: "AAAA",
    width: 640,
    height: 480,
    capturedAt: 1,
  });
  assert.equal(frame.type, "frame");
  const state = EgoStreamEventSchema.parse({
    type: "state",
    url: "https://a.test/",
    title: "A",
    canGoBack: false,
    canGoForward: false,
    tabs: [],
    activeTargetId: null,
    dialog: null,
    emulation: null,
    controlled: true,
    ownership: "user",
  });
  assert.equal(state.type, "state");
  const summary = EgoSummaryEventSchema.parse({
    type: "summary",
    available: true,
    waitingCount: 1,
    totalSpaces: 2,
    waitingSpaces: [{ id: 3, name: "demo", recentTabTitles: ["Doc"] }],
  });
  assert.equal(summary.waitingCount, 1);
  assert.deepEqual(summary.spaces, []);
  const summaryWithSpaces = EgoSummaryEventSchema.parse({
    type: "summary",
    available: true,
    waitingCount: 1,
    totalSpaces: 2,
    waitingSpaces: [{ id: 3, name: "demo", recentTabTitles: ["Doc"] }],
    spaces: [
      { id: 3, name: "demo", ownership: "agentDelegatedToUser", recentTabTitles: ["Doc"] },
      { id: 1, name: "working", ownership: "agent", recentTabTitles: [] },
    ],
  });
  assert.equal(summaryWithSpaces.spaces.length, 2);
  assert.equal(
    EgoStreamEventSchema.safeParse({ type: "frame", sequence: 1 }).success,
    false,
  );
});
