import assert from "node:assert/strict";
import test from "node:test";
import {
  EgoFormCaptchaImageSchema,
  EgoFormFieldKindSchema,
  EgoFormSnapshotSchema,
  EgoInputEventSchema,
  EgoStreamEventSchema,
  EgoSummaryEventSchema,
  EgoTaskSpaceSchema,
  MAX_CAPTCHA_IMAGE_BASE64_LENGTH,
  egoEmulationRpc,
  egoWindowOpenRpc,
  egoFormInspectRpc,
  egoFormRefreshCaptchaRpc,
  egoFormSubmitRpc,
  egoNavigateRpc,
  egoProfilesListRpc,
  normalizeNavigationUrl,
} from "../shared/contracts";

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
    { kind: "textDelta", deleteCount: 2, insertText: "한글" },
    { kind: "keyPress", key: "Enter" },
    { kind: "dialog", action: "accept" },
    { kind: "dialog", action: "dismiss", promptText: "answer" },
  ] as const;
  for (const event of events) {
    assert.equal(EgoInputEventSchema.safeParse(event).success, true, event.kind);
  }
  assert.equal(EgoInputEventSchema.safeParse({ kind: "tap", x: 0 }).success, false);
  assert.equal(EgoInputEventSchema.safeParse({ kind: "swipe", dx: 1 }).success, false);
  assert.equal(EgoInputEventSchema.safeParse({ kind: "textDelta", deleteCount: -1, insertText: "" }).success, false);
  assert.equal(EgoInputEventSchema.safeParse({ kind: "textDelta", deleteCount: 201, insertText: "" }).success, false);
  assert.equal(EgoInputEventSchema.safeParse({ kind: "textDelta", deleteCount: 1.5, insertText: "" }).success, false);
  assert.equal(
    EgoInputEventSchema.safeParse({ kind: "textDelta", deleteCount: 0, insertText: "x".repeat(1001) }).success,
    false,
  );
  const tap = EgoInputEventSchema.parse({ kind: "tap", x: 5, y: 5 });
  assert.ok(tap.kind === "tap");
  assert.equal(tap.clickCount, 1);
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
  assert.equal(summary.waitingSpaces[0].ownerStatus, "unassigned");
  assert.equal(summary.waitingSpaces[0].ownerAgentId, undefined);
  assert.deepEqual(summary.spaces, []);
  for (const ownerStatus of ["owned", "unassigned", "archived", "unknown"] as const) {
    assert.equal(
      EgoSummaryEventSchema.parse({
        type: "summary",
        available: true,
        waitingCount: 1,
        totalSpaces: 1,
        waitingSpaces: [{ id: 1, name: "demo", recentTabTitles: [], ownerStatus }],
      }).waitingSpaces[0].ownerStatus,
      ownerStatus,
    );
  }
  assert.equal(
    EgoSummaryEventSchema.safeParse({
      type: "summary",
      available: true,
      waitingCount: 1,
      totalSpaces: 1,
      waitingSpaces: [{ id: 1, name: "demo", recentTabTitles: [], ownerStatus: "stale" }],
    }).success,
    false,
  );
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

test("form snapshot and form RPC schemas enforce kinds, field caps, and value bounds", () => {
  for (const kind of ["username", "email", "password", "otp", "captcha", "text"] as const) {
    assert.equal(EgoFormFieldKindSchema.safeParse(kind).success, true);
  }
  assert.equal(EgoFormFieldKindSchema.safeParse("credit-card").success, false);

  const validField = {
    id: "ego-field-0",
    kind: "otp" as const,
    label: "Verification code",
    placeholder: null,
    autocomplete: "one-time-code",
    hasValue: false,
    inputMode: "numeric" as const,
  };
  const validSnapshot = {
    signature: "f1:abc",
    isAuthForm: true,
    fields: [validField],
    submitLabel: "Sign in",
    hasOAuthOrCaptcha: true,
  };
  assert.equal(EgoFormSnapshotSchema.safeParse(validSnapshot).success, true);
  assert.equal(
    EgoFormSnapshotSchema.safeParse({
      ...validSnapshot,
      fields: Array.from({ length: 7 }, (_, index) => ({ ...validField, id: "ego-field-" + index })),
    }).success,
    false,
  );

  const stateWithForm = EgoStreamEventSchema.parse({
    type: "state",
    url: "https://news.ycombinator.com/login",
    title: "Login",
    canGoBack: false,
    canGoForward: false,
    tabs: [],
    activeTargetId: "t1",
    dialog: null,
    emulation: "mobile",
    controlled: true,
    ownership: "user",
    form: validSnapshot,
  });
  assert.equal(stateWithForm.type, "state");
  assert.equal(stateWithForm.form?.signature, "f1:abc");
  assert.equal(stateWithForm.form?.fields[0].inputMode, "numeric");

  assert.equal(egoFormInspectRpc.input.safeParse({ spaceId: 1, targetId: "t1" }).success, true);
  assert.equal(egoFormInspectRpc.input.safeParse({ spaceId: 1 }).success, true);
  assert.equal(egoFormInspectRpc.input.safeParse({ spaceId: -1 }).success, false);
  assert.equal(egoFormInspectRpc.input.safeParse({ spaceId: 1, targetId: "" }).success, false);
  assert.equal(egoFormInspectRpc.output.safeParse({ form: null }).success, true);
  assert.equal(
    egoFormInspectRpc.output.safeParse({
      form: validSnapshot,
      targetId: "t1",
      url: "https://a.test/login",
      title: "Login",
    }).success,
    true,
  );

  const submitParsed = egoFormSubmitRpc.input.parse({
    spaceId: 1,
    targetId: "t1",
    signature: "f1:abc",
    values: [{ id: "ego-field-0", value: "demo" }],
  });
  assert.equal(submitParsed.submit, true);
  assert.equal(submitParsed.mode, "controlled");
  assert.equal(
    egoFormSubmitRpc.input.parse({
      spaceId: 1,
      targetId: "t1",
      signature: "f1:abc",
      values: [{ id: "ego-field-0", value: "demo" }],
      mode: "inline",
    }).mode,
    "inline",
  );
  assert.equal(
    egoFormSubmitRpc.input.safeParse({
      spaceId: 1,
      targetId: "t1",
      signature: "f1:abc",
      values: [{ id: "ego-field-0", value: "demo" }],
      mode: "other",
    }).success,
    false,
  );
  assert.equal(
    egoFormSubmitRpc.output.safeParse({
      ok: true,
      submitted: true,
      form: null,
      url: "https://a.test/home",
      completed: true,
    }).success,
    true,
  );
  assert.equal(
    egoFormSubmitRpc.input.safeParse({
      spaceId: 1,
      targetId: "t1",
      values: [{ id: "ego-field-0", value: "demo" }],
    }).success,
    false,
    "signature is required",
  );
  assert.equal(
    egoFormSubmitRpc.input.safeParse({
      spaceId: 1,
      targetId: "t1",
      signature: "",
      values: [{ id: "ego-field-0", value: "demo" }],
    }).success,
    false,
    "empty signature is rejected",
  );
  assert.equal(
    egoFormSubmitRpc.input.safeParse({
      spaceId: 1,
      targetId: "t1",
      signature: "f1:abc",
      values: [{ id: "ego-field-0", value: "x".repeat(1001) }],
    }).success,
    false,
  );
  assert.equal(
    egoFormSubmitRpc.input.safeParse({
      spaceId: 1,
      targetId: "t1",
      signature: "f1:abc",
      values: Array.from({ length: 7 }, (_, index) => ({ id: "ego-field-" + index, value: "v" })),
    }).success,
    false,
  );
});

test("emulation input validates optional mobile width and height bounds", () => {
  assert.equal(
    egoEmulationRpc.input.safeParse({ spaceId: 1, targetId: "t1", preset: "mobile", width: 393, height: 610 }).success,
    true,
  );
  assert.equal(
    egoEmulationRpc.input.safeParse({ spaceId: 1, targetId: "t1", preset: "mobile", width: 319, height: 610 }).success,
    false,
  );
  assert.equal(
    egoEmulationRpc.input.safeParse({ spaceId: 1, targetId: "t1", preset: "mobile", width: 1601, height: 610 }).success,
    false,
  );
  assert.equal(
    egoEmulationRpc.input.safeParse({ spaceId: 1, targetId: "t1", preset: "mobile", width: 390, height: 319 }).success,
    false,
  );
  assert.equal(
    egoEmulationRpc.input.safeParse({ spaceId: 1, targetId: "t1", preset: "mobile", width: 390, height: 2401 }).success,
    false,
  );
});

test("searchEngineUrl overrides default search URL and egoProfilesListRpc parses profiles", () => {
  const custom = normalizeNavigationUrl("paseo docs", "https://duckduckgo.com/?q={query}");
  assert.deepEqual(custom, { ok: true, url: "https://duckduckgo.com/?q=paseo%20docs" });

  const invalid = normalizeNavigationUrl("javascript:alert(1)");
  assert.deepEqual(invalid, { ok: false, reason: "invalid_scheme" });

  const profiles = egoProfilesListRpc.output.parse({
    available: true,
    profiles: [{ id: "p1", name: "Work" }],
  });
  assert.equal(profiles.available, true);
  assert.equal(profiles.profiles[0].name, "Work");

  const withFallback = EgoFormFieldKindSchema.parse("otp");
  assert.equal(withFallback, "otp");
  const snapshot = EgoFormSnapshotSchema.parse({
    signature: "f1:xyz",
    isAuthForm: true,
    fields: [{
      id: "ego-field-0",
      kind: "password",
      label: "",
      fallbackKind: "password",
      placeholder: null,
      autocomplete: null,
      hasValue: false,
    }],
    submitLabel: null,
    hasOAuthOrCaptcha: false,
  });
  assert.equal(snapshot.fields[0].fallbackKind, "password");

  assert.equal(
    EgoInputEventSchema.safeParse({ kind: "wheel", deltaX: 0, deltaY: 120, x: 100, y: 200 }).success,
    true,
  );
});

test("captcha image schema enforces allowed raster MIME types, dimensions, and base64 cap", () => {
  const valid = {
    mimeType: "image/png" as const,
    dataBase64: "iVBORw0KGgo=",
    width: 140,
    height: 48,
    fieldId: "ego-field-2",
    canRefresh: true,
  };
  assert.equal(EgoFormCaptchaImageSchema.safeParse(valid).success, true);
  assert.equal(EgoFormCaptchaImageSchema.safeParse({ ...valid, mimeType: "image/svg+xml" }).success, false);
  assert.equal(EgoFormCaptchaImageSchema.safeParse({ ...valid, dataBase64: "" }).success, false);
  assert.equal(EgoFormCaptchaImageSchema.safeParse({ ...valid, dataBase64: "not valid base64!" }).success, false);
  assert.equal(EgoFormCaptchaImageSchema.safeParse({ ...valid, dataBase64: "ABC" }).success, false);
  assert.equal(
    EgoFormCaptchaImageSchema.safeParse({ ...valid, dataBase64: "A".repeat(MAX_CAPTCHA_IMAGE_BASE64_LENGTH + 1) }).success,
    false,
  );
  assert.equal(EgoFormCaptchaImageSchema.safeParse({ ...valid, width: 10 }).success, false);
  assert.equal(EgoFormCaptchaImageSchema.safeParse({ ...valid, width: 700 }).success, false);
  assert.equal(EgoFormCaptchaImageSchema.safeParse({ ...valid, height: 10 }).success, false);
  assert.equal(EgoFormCaptchaImageSchema.safeParse({ ...valid, height: 400 }).success, false);

  const parsedInput = egoFormRefreshCaptchaRpc.input.parse({
    spaceId: 1,
    targetId: "t1",
    signature: "f1:abc",
  });
  assert.equal(parsedInput.mode, "controlled");
  assert.equal(
    egoFormRefreshCaptchaRpc.input.safeParse({ spaceId: 1, targetId: "", signature: "f1:abc" }).success,
    false,
  );
  assert.equal(
    egoFormRefreshCaptchaRpc.output.safeParse({ ok: true, form: null, reason: "form_changed" }).success,
    true,
  );
});

test("egoWindowOpenRpc validates optional spaceId and window result shape", () => {
  assert.equal(egoWindowOpenRpc.name, "ego.window.open");
  assert.equal(egoWindowOpenRpc.input.safeParse({}).success, true);
  const parsed = egoWindowOpenRpc.input.parse({ spaceId: 7 });
  assert.equal(parsed.spaceId, 7);
  assert.equal(egoWindowOpenRpc.input.safeParse({ spaceId: 0 }).success, true);
  assert.equal(egoWindowOpenRpc.input.parse({ spaceId: 0 }).spaceId, 0);
  assert.equal(egoWindowOpenRpc.input.safeParse({ spaceId: -3 }).success, false);
  assert.equal(egoWindowOpenRpc.input.safeParse({ spaceId: 1.5 }).success, false);
  assert.equal(egoWindowOpenRpc.output.safeParse({ ok: true }).success, true);
  assert.equal(egoWindowOpenRpc.output.safeParse({ ok: false, reason: "unsupported_platform" }).success, true);
  assert.equal(egoWindowOpenRpc.output.safeParse({ ok: "yes" }).success, false);
});
