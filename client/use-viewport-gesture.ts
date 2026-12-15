import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PanResponder, type LayoutChangeEvent, type View } from "react-native";
import {
  constrainZoom, DEFAULT_ZOOM, mapClientPointToPage, pinchZoom,
  type Point, type Size, type Zoom,
} from "../shared/geometry";
import {
  classifyTap, moved, VIEWPORT_RESPONDER_POLICY, WHEEL_THROTTLE_MS, wheelStep,
  type ScrollState, type Tap,
} from "../shared/gestures";
import { attachWebWheelListener } from "./web";

export interface ViewportGestureHandlers {
  onTap(x: number, y: number): void;
  onDoubleTap(x: number, y: number): void;
  onRightClick(x: number, y: number): void;
  onWheel(deltaX: number, deltaY: number, x?: number, y?: number): void;
}

function touchPairMetrics([a, b]: readonly { locationX: number; locationY: number }[]) {
  return {
    distance: Math.hypot(b.locationX - a.locationX, b.locationY - a.locationY),
    anchor: { x: (a.locationX + b.locationX) / 2, y: (a.locationY + b.locationY) / 2 },
  };
}

export function useViewportGestures(
  handlers: ViewportGestureHandlers,
  frameSize: Size,
  resetKey?: string,
) {
  const frame = useRef(frameSize);
  frame.current = frameSize;
  const callbacks = useRef(handlers);
  callbacks.current = handlers;
  const viewportRef = useRef<View | null>(null);
  const size = useRef<Size>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<Zoom>(DEFAULT_ZOOM);
  const current = useRef<Zoom>(DEFAULT_ZOOM);
  const previousTap = useRef<Tap | null>(null);

  const update = useCallback((next: Zoom) => {
    current.current = next;
    setZoom(next);
  }, []);
  const resetZoom = useCallback(() => {
    previousTap.current = null;
    update(DEFAULT_ZOOM);
  }, [update]);
  useEffect(resetZoom, [resetKey, resetZoom]);

  const onLayout = useCallback(({ nativeEvent }: LayoutChangeEvent) => {
    size.current = nativeEvent.layout;
    update(constrainZoom(current.current, size.current, frame.current));
  }, [update]);

  useEffect(() => {
    let pendingDeltaX = 0;
    let pendingDeltaY = 0;
    let pendingLocal: Point | null = null;
    let lastDispatchedAt = 0;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flush = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!pendingDeltaX && !pendingDeltaY) {
        return;
      }
      const deltaX = pendingDeltaX;
      const deltaY = pendingDeltaY;
      const local = pendingLocal;
      pendingDeltaX = 0;
      pendingDeltaY = 0;
      pendingLocal = null;
      lastDispatchedAt = Date.now();
      const pagePoint = local
        ? mapClientPointToPage(local, size.current, frame.current, current.current)
        : null;
      callbacks.current.onWheel(deltaX, deltaY, pagePoint?.x, pagePoint?.y);
    };

    const detach = attachWebWheelListener(viewportRef.current, (event) => {
      pendingDeltaX += event.deltaX;
      pendingDeltaY += event.deltaY;
      pendingLocal = { x: event.localX, y: event.localY };
      const elapsed = Date.now() - lastDispatchedAt;
      if (elapsed >= WHEEL_THROTTLE_MS) {
        flush();
      } else if (!flushTimer) {
        flushTimer = setTimeout(flush, WHEEL_THROTTLE_MS - elapsed);
      }
    });

    return () => {
      detach();
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    };
  }, []);

  const panResponder = useMemo(() => {
    let pinch: ReturnType<typeof touchPairMetrics> | null = null;
    let scroll: ScrollState | null = null;
    let pan: Point | null = null;
    let started = 0;

    function drag(position: Point, release: boolean) {
      if (!pan && !scroll && !moved(position)) return false;
      previousTap.current = null;
      if (current.current.scale > 1.02) {
        const x = current.current.x + position.x - (pan?.x ?? 0);
        const y = current.current.y + position.y - (pan?.y ?? 0);
        pan = position;
        update(constrainZoom({ scale: current.current.scale, x, y }, size.current, frame.current));
      } else {
        const step = wheelStep(scroll, position, Date.now(), release);
        if (step) {
          scroll = step.state;
          callbacks.current.onWheel(step.deltaX, step.deltaY);
        }
      }
      return true;
    }

    return PanResponder.create({
      ...VIEWPORT_RESPONDER_POLICY,
      onPanResponderGrant: () => {
        started = Date.now();
        pinch = scroll = pan = null;
      },
      onPanResponderStart: ({ nativeEvent: { touches } }) => {
        if (touches.length >= 2) {
          previousTap.current = null;
          pinch = touchPairMetrics(touches);
        }
      },
      onPanResponderMove: ({ nativeEvent: { touches } }, gesture) => {
        if (touches.length >= 2) {
          previousTap.current = null;
          const next = touchPairMetrics(touches);
          if (pinch && pinch.distance > 0 && next.distance > 0) {
            const scaled = pinchZoom(current.current, pinch.anchor,
              next.distance / pinch.distance, size.current, frame.current);
            update(constrainZoom({
              scale: scaled.scale,
              x: scaled.x + next.anchor.x - pinch.anchor.x,
              y: scaled.y + next.anchor.y - pinch.anchor.y,
            }, size.current, frame.current));
          }
          pinch = next;
        } else if (!pinch) {
          drag({ x: gesture.dx, y: gesture.dy }, false);
        }
      },
      onPanResponderRelease: ({ nativeEvent }, gesture) => {
        if (pinch || drag({ x: gesture.dx, y: gesture.dy }, true)) return;
        const local = { x: nativeEvent.locationX, y: nativeEvent.locationY };
        const point = mapClientPointToPage(local, size.current, frame.current, current.current);
        if (!point) {
          previousTap.current = null;
          return;
        }
        const tap = { ...local, at: Date.now() };
        if (tap.at - started >= 500) {
          previousTap.current = null;
          callbacks.current.onRightClick(point.x, point.y);
        } else if (classifyTap(previousTap.current, tap) === "doubleTap") {
          previousTap.current = null;
          callbacks.current.onDoubleTap(point.x, point.y);
        } else {
          previousTap.current = tap;
          callbacks.current.onTap(point.x, point.y);
        }
      },
      onPanResponderTerminate: () => { previousTap.current = null; },
    });
  }, [update]);

  return { panResponder, zoom, resetZoom, onLayout, viewportRef };
}
