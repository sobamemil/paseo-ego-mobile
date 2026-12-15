import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_ZOOM, mapClientPointToPage } from "../shared/geometry";
import {
  classifyTap, IOS_SCROLL_BUFFER, mapNativeScrollTouchToLocal, nativeScrollCenter,
  stepNativeScrollGesture, VIEWPORT_RESPONDER_POLICY, wheelStep,
} from "../shared/gestures";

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

test("native iOS scroll helpers map zoomed canvas touches back to exact viewport points", () => {
  assert.deepEqual(nativeScrollCenter(1), { x: IOS_SCROLL_BUFFER, y: IOS_SCROLL_BUFFER });
  assert.deepEqual(nativeScrollCenter(2), { x: IOS_SCROLL_BUFFER * 2, y: IOS_SCROLL_BUFFER * 2 });

  // At scale 1 with contentOffset (1600, 1600), tapping viewport (180, 240) hits canvas (1780, 1840).
  assert.deepEqual(
    mapNativeScrollTouchToLocal({ x: 1780, y: 1840 }, { x: 1600, y: 1600, scale: 1 }),
    { x: 180, y: 240 },
  );
  // At scale 2 with contentOffset (3200, 3200), tapping viewport (180, 240) hits unscaled canvas (1690, 1720).
  assert.deepEqual(
    mapNativeScrollTouchToLocal({ x: 1690, y: 1720 }, { x: 3200, y: 3200, scale: 2 }),
    { x: 180, y: 240 },
  );
});

test("stepNativeScrollGesture preserves pinch anchor, pans zoomed view, and scrolls at 1x", () => {
  const container = { width: 400, height: 600 };
  const frame = { width: 800, height: 1200 };

  // At 1x, dragging finger right decreases contentOffset.x => positive fingerDelta.x (scrolls page left).
  const scrollStep = stepNativeScrollGesture(
    DEFAULT_ZOOM,
    { x: 1600, y: 1600, scale: 1 },
    { x: 1560, y: 1640, scale: 1 },
    container,
    frame,
  );
  assert.deepEqual(scrollStep, { kind: "scroll", fingerDelta: { x: 40, y: -40 } });

  // Pinching from 1x to 2x anchored at viewport (100, 200): UIKit keeps (1600 + 100)/1 = 1700 under x=100,
  // so offset1.x = 1700*2 - 100 = 3300; (1600 + 200)/1 = 1800 under y=200 => offset1.y = 1800*2 - 200 = 3400.
  const anchor = { x: 100, y: 200 };
  const pageBefore = mapClientPointToPage(anchor, container, frame, DEFAULT_ZOOM);
  const zoomed = stepNativeScrollGesture(
    DEFAULT_ZOOM,
    { x: 1600, y: 1600, scale: 1 },
    { x: 3300, y: 3400, scale: 2 },
    container,
    frame,
  );
  assert.equal(zoomed.kind, "zoom");
  assert.deepEqual(zoomed.zoom, { scale: 2, x: 100, y: 100 });
  assert.deepEqual(mapClientPointToPage(anchor, container, frame, zoomed.zoom), pageBefore);

  // Panning right by 40pt at 2x (contentOffset.x drops 3200 -> 3160) increases zoom.x by +40pt.
  const panned = stepNativeScrollGesture(
    { scale: 2, x: 0, y: 0 },
    { x: 3200, y: 3200, scale: 2 },
    { x: 3160, y: 3220, scale: 2 },
    container,
    frame,
  );
  assert.deepEqual(panned, { kind: "zoom", zoom: { scale: 2, x: 40, y: -20 } });

  // Pinching back down to 1x resets cleanly to DEFAULT_ZOOM.
  const unzoomed = stepNativeScrollGesture(
    { scale: 1.2, x: 20, y: -10 },
    { x: 1920, y: 1920, scale: 1.2 },
    { x: 1600, y: 1600, scale: 1 },
    container,
    frame,
  );
  assert.deepEqual(unzoomed, { kind: "zoom", zoom: DEFAULT_ZOOM });

  // Non-finite metrics degrade safely without NaN propagation.
  assert.deepEqual(
    stepNativeScrollGesture(DEFAULT_ZOOM, { x: Number.NaN, y: 0, scale: 1 }, { x: 0, y: 0, scale: 1 }, container, frame),
    { kind: "scroll", fingerDelta: { x: 0, y: 0 } },
  );
});
