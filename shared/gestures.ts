import { constrainZoom, type Point, type Size, type Zoom } from "./geometry";

export const WHEEL_THROTTLE_MS = 48;
export const IOS_SCROLL_CANVAS_SIZE = 16384;
export const IOS_SCROLL_BUFFER = 8192;
export const IOS_TAP_SLOP = 10;

export interface Tap extends Point { at: number }
export interface ScrollState { sent: Point; at: number }
export interface NativeScrollMetrics {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}
export type NativeScrollStep =
  | { readonly kind: "zoom"; readonly zoom: Zoom }
  | { readonly kind: "scroll"; readonly fingerDelta: Point };

export function normalizeNativeScale(scale: number): number {
  return Number.isFinite(scale) && scale > 0 ? Math.min(4, Math.max(1, scale)) : 1;
}

/** Center offset inside the oversized iOS ScrollView canvas for a given zoom scale. */
export function nativeScrollCenter(scale = 1): Point {
  const safeScale = normalizeNativeScale(scale);
  const offset = IOS_SCROLL_BUFFER * safeScale;
  return { x: offset, y: offset };
}

/** Convert a touch location on the zoomed iOS ScrollView canvas back to viewport coordinates. */
export function mapNativeScrollTouchToLocal(
  location: Point,
  metrics: NativeScrollMetrics,
): Point {
  const scale = normalizeNativeScale(metrics.scale);
  return {
    x: location.x * scale - metrics.x,
    y: location.y * scale - metrics.y,
  };
}

/**
 * Translate native iOS UIScrollView scroll/zoom changes into constrained
 * FrameImage zoom/pan state (when zooming or zoomed) or remote wheel deltas (at 1x).
 */
export function stepNativeScrollGesture(
  currentZoom: Zoom,
  previous: NativeScrollMetrics,
  next: NativeScrollMetrics,
  container: Size,
  frame: Size,
): NativeScrollStep {
  if (
    !Number.isFinite(previous.x) || !Number.isFinite(previous.y)
    || !Number.isFinite(next.x) || !Number.isFinite(next.y)
  ) {
    return { kind: "scroll", fingerDelta: { x: 0, y: 0 } };
  }
  const prevScale = normalizeNativeScale(previous.scale);
  const nextScale = normalizeNativeScale(next.scale);
  const isZooming = Math.abs(nextScale - prevScale) > 0.0005;
  if (isZooming || currentZoom.scale > 1.02 || nextScale > 1.02) {
    const factor = nextScale / prevScale;
    const halfW = container.width / 2;
    const halfH = container.height / 2;
    const prevCenterX = (previous.x + halfW) / prevScale;
    const prevCenterY = (previous.y + halfH) / prevScale;
    const nextCenterX = (next.x + halfW) / nextScale;
    const nextCenterY = (next.y + halfH) / nextScale;
    const x = currentZoom.x * factor - (nextCenterX - prevCenterX) * nextScale;
    const y = currentZoom.y * factor - (nextCenterY - prevCenterY) * nextScale;
    return {
      kind: "zoom",
      zoom: constrainZoom({ scale: nextScale, x, y }, container, frame),
    };
  }
  return {
    kind: "scroll",
    fingerDelta: { x: previous.x - next.x, y: previous.y - next.y },
  };
}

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
