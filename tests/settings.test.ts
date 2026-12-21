import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_SEARCH_ENGINE_URL,
  DeviceDisplayModeSchema,
  EgoMobileDeviceSettingsSchema,
  EgoMobileSettingsSchema,
  egoMobileDeviceSettings,
  egoMobileSettings,
  QUALITY_MAP,
} from "../shared/settings";

test("is host-scoped with safe defaults", () => {
  assert.equal(egoMobileSettings.scope, "host");
  const parsed = EgoMobileSettingsSchema.parse({});
  assert.deepEqual(parsed, {
    egoBrowserPath: "",
    frameFormat: "jpeg",
    quality: "medium",
    notifyOnHandoff: true,
    handoffPollSeconds: 5,
    defaultProfileId: "",
    idleReleaseSeconds: 120,
    enableAgentBindingHook: true,
    autoResumeAgent: true,
    showUnassignedBanner: false,
    searchEngineUrl: DEFAULT_SEARCH_ENGINE_URL,
  });
});

test("device display settings are device-scoped with safe auto defaults", () => {
  assert.equal(egoMobileDeviceSettings.id, "ego-mobile-device");
  assert.equal(egoMobileDeviceSettings.scope, "device");
  assert.equal(egoMobileDeviceSettings.version, 1);
  assert.equal(egoMobileDeviceSettings.schema, EgoMobileDeviceSettingsSchema);
  assert.deepEqual(EgoMobileDeviceSettingsSchema.parse({}), {
    displayMode: "auto",
    autoFocusDesktopApp: true,
  });
  assert.deepEqual(EgoMobileDeviceSettingsSchema.parse({ displayMode: "hidden", autoFocusDesktopApp: false }), {
    displayMode: "hidden",
    autoFocusDesktopApp: false,
  });
});

test("device display settings accept every explicit mode and reject invalid values", () => {
  for (const mode of ["auto", "desktop_app", "mobile_stream", "hidden"] as const) {
    assert.equal(DeviceDisplayModeSchema.parse(mode), mode);
    assert.equal(EgoMobileDeviceSettingsSchema.parse({ displayMode: mode }).displayMode, mode);
  }
  assert.equal(EgoMobileDeviceSettingsSchema.safeParse({ displayMode: "desktop" }).success, false);
  assert.equal(EgoMobileDeviceSettingsSchema.safeParse({ displayMode: "stream" }).success, false);
  assert.equal(EgoMobileDeviceSettingsSchema.safeParse({ displayMode: "auto", autoFocusDesktopApp: "yes" }).success, false);
});

test("accepts supported formats, qualities and bounds", () => {
  const parsed = EgoMobileSettingsSchema.parse({
    egoBrowserPath: "/opt/ego-browser",
    frameFormat: "webp",
    quality: "low",
    notifyOnHandoff: false,
    handoffPollSeconds: 60,
    defaultProfileId: "work",
    idleReleaseSeconds: 900,
  });
  assert.equal(parsed.frameFormat, "webp");
  assert.equal(parsed.quality, "low");
  assert.equal(parsed.handoffPollSeconds, 60);
  assert.equal(parsed.idleReleaseSeconds, 900);
});

test("rejects unsupported values and out-of-range numbers", () => {
  assert.equal(EgoMobileSettingsSchema.safeParse({ frameFormat: "svg" }).success, false);
  assert.equal(EgoMobileSettingsSchema.safeParse({ quality: "ultra" }).success, false);
  assert.equal(EgoMobileSettingsSchema.safeParse({ handoffPollSeconds: 2 }).success, false);
  assert.equal(EgoMobileSettingsSchema.safeParse({ handoffPollSeconds: 61 }).success, false);
  assert.equal(EgoMobileSettingsSchema.safeParse({ idleReleaseSeconds: 29 }).success, false);
  assert.equal(EgoMobileSettingsSchema.safeParse({ idleReleaseSeconds: 901 }).success, false);
  assert.equal(EgoMobileSettingsSchema.safeParse({ handoffPollSeconds: 4.5 }).success, false);
});

test("quality presets map to low-latency JPEG quality and settle timings", () => {
  assert.deepEqual(QUALITY_MAP, {
    low: { quality: 52, settleMs: 360 },
    medium: { quality: 68, settleMs: 240 },
    high: { quality: 82, settleMs: 180 },
  });
  assert.ok(QUALITY_MAP.low.quality < QUALITY_MAP.medium.quality);
  assert.ok(QUALITY_MAP.medium.quality < QUALITY_MAP.high.quality);
  assert.ok(QUALITY_MAP.low.settleMs > QUALITY_MAP.medium.settleMs);
  assert.ok(QUALITY_MAP.medium.settleMs > QUALITY_MAP.high.settleMs);
});

test("validates searchEngineUrl and normalizes empty strings to default", () => {
  assert.equal(
    EgoMobileSettingsSchema.parse({ searchEngineUrl: "" }).searchEngineUrl,
    DEFAULT_SEARCH_ENGINE_URL,
  );
  assert.equal(
    EgoMobileSettingsSchema.parse({ searchEngineUrl: "   " }).searchEngineUrl,
    DEFAULT_SEARCH_ENGINE_URL,
  );
  assert.equal(
    EgoMobileSettingsSchema.parse({ searchEngineUrl: "https://kagi.com/search?q={query}" }).searchEngineUrl,
    "https://kagi.com/search?q={query}",
  );
  assert.equal(
    EgoMobileSettingsSchema.safeParse({ searchEngineUrl: "javascript:alert(1)" }).success,
    false,
  );
  assert.equal(
    EgoMobileSettingsSchema.safeParse({ searchEngineUrl: "not-a-url" }).success,
    false,
  );
});