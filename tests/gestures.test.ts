import assert from "node:assert/strict";
import test from "node:test";
import { classifyTap, VIEWPORT_RESPONDER_POLICY, wheelStep } from "../shared/gestures";

test("the first release dispatches immediately and only a nearby second release doubles", () => {
  const tap = { x: 0, y: 0, at: 0 };
  assert.equal(classifyTap(null, tap), "tap");
  assert.equal(classifyTap(tap, { x: 24, y: 0, at: 240 }), "doubleTap");
  assert.equal(classifyTap(tap, { x: 20, y: 20, at: 100 }), "tap");
  assert.equal(classifyTap(tap, { x: 0, y: 0, at: 241 }), "tap");
});

test("live wheels respect slop, throttle incremental deltas and flush only the remainder", () => {
  assert.equal(wheelStep(null, { x: 0, y: 6 }, 0), null);
  const first = wheelStep(null, { x: 10, y: -20 }, 1);
  assert.ok(first);
  assert.equal(first.deltaX, -13.5);
  assert.equal(first.deltaY, 27);
  assert.equal(wheelStep(first.state, { x: 15, y: -25 }, 48), null);
  const second = wheelStep(first.state, { x: 20, y: -30 }, 49);
  assert.ok(second);
  assert.equal(second.deltaX, -13.5);
  assert.equal(second.deltaY, 13.5);
  assert.equal(wheelStep(second.state, { x: 20, y: -30 }, 50, true), null);
  const end = wheelStep(second.state, { x: 20, y: -32 }, 50, true);
  assert.equal(end?.deltaY, 2.7);
  assert.equal(wheelStep(null, { x: 0, y: 10 }, 50, true)?.deltaY, -13.5);
});

test("viewport responder policy captures touches and refuses parent termination", () => {
  assert.equal(VIEWPORT_RESPONDER_POLICY.onStartShouldSetPanResponder(), true);
  assert.equal(VIEWPORT_RESPONDER_POLICY.onStartShouldSetPanResponderCapture(), true);
  assert.equal(VIEWPORT_RESPONDER_POLICY.onMoveShouldSetPanResponder(), true);
  assert.equal(VIEWPORT_RESPONDER_POLICY.onMoveShouldSetPanResponderCapture(), true);
  assert.equal(VIEWPORT_RESPONDER_POLICY.onPanResponderTerminationRequest(), false);
  assert.equal(VIEWPORT_RESPONDER_POLICY.onShouldBlockNativeResponder(), true);
});
