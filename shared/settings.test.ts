import assert from "node:assert/strict";
import test from "node:test";
import { EgoMobileSettingsSchema, egoMobileSettings, QUALITY_CDP } from "./settings";

test("is host-scoped with safe defaults", () => {
  assert.equal(egoMobileSettings.scope, "host");
  const parsed = EgoMobileSettingsSchema.parse({});
  assert.deepEqual(parsed, {
    egoBrowserPath: "",
    frameFormat: "webp",
    quality: "medium",
    notifyOnHandoff: true,
    handoffPollSeconds: 5,
    defaultProfileId: "",
    idleReleaseSeconds: 120,
  });
});

test("accepts supported formats, qualities and bounds", () => {
  const parsed = EgoMobileSettingsSchema.parse({
    egoBrowserPath: "/opt/ego-browser",
    frameFormat: "jpeg",
    quality: "low",
    notifyOnHandoff: false,
    handoffPollSeconds: 60,
    defaultProfileId: "work",
    idleReleaseSeconds: 900,
  });
  assert.equal(parsed.frameFormat, "jpeg");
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

test("quality presets map to CDP stream and settle values", () => {
  assert.ok(QUALITY_CDP.low.stream < QUALITY_CDP.medium.stream);
  assert.ok(QUALITY_CDP.medium.stream < QUALITY_CDP.high.stream);
  assert.ok(QUALITY_CDP.low.settle < QUALITY_CDP.medium.settle);
  assert.ok(QUALITY_CDP.medium.settle < QUALITY_CDP.high.settle);
});