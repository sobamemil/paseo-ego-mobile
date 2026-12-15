import type { Point } from "./geometry";

export const WHEEL_THROTTLE_MS = 48;
export interface Tap extends Point { at: number }
export interface ScrollState { sent: Point; at: number }

export function classifyTap(previous: Tap | null, current: Tap) {
  if (previous && current.at >= previous.at && current.at - previous.at <= 240 &&
      Math.hypot(current.x - previous.x, current.y - previous.y) <= 24) {
    return "doubleTap";
  }
  return "tap";
}

export function moved(point: Point) {
  return Math.hypot(point.x, point.y) > 6;
}

export interface ViewportResponderPolicy {
  readonly onStartShouldSetPanResponder: () => boolean;
  readonly onStartShouldSetPanResponderCapture: () => boolean;
  readonly onMoveShouldSetPanResponder: () => boolean;
  readonly onMoveShouldSetPanResponderCapture: () => boolean;
  readonly onPanResponderTerminationRequest: () => boolean;
  readonly onShouldBlockNativeResponder: () => boolean;
}

/**
 * Lock the viewport PanResponder so parent swipe-back or drawer responders
 * cannot steal pan, scroll, or pinch gestures from the browser stream.
 */
export const VIEWPORT_RESPONDER_POLICY: ViewportResponderPolicy = {
  onStartShouldSetPanResponder: () => true,
  onStartShouldSetPanResponderCapture: () => true,
  onMoveShouldSetPanResponder: () => true,
  onMoveShouldSetPanResponderCapture: () => true,
  onPanResponderTerminationRequest: () => false,
  onShouldBlockNativeResponder: () => true,
};

/** PanResponder gives cumulative displacement, so keep the last dispatched position. */
export function wheelStep(previous: ScrollState | null, position: Point, at: number, release = false) {
  if (!previous && !moved(position)) return null;
  if (previous && !release && at - previous.at < WHEEL_THROTTLE_MS) return null;
  const x = position.x - (previous?.sent.x ?? 0);
  const y = position.y - (previous?.sent.y ?? 0);
  if (!x && !y) return null;
  return { state: { sent: position, at }, deltaX: x * -1.35, deltaY: y * -1.35 };
}
