import { useCallback, useEffect, useRef, useState } from "react";
import type { GestureResponderEvent, PanResponderInstance } from "react-native";
import { PanResponder } from "react-native";
import {
  constrainZoom,
  DEFAULT_ZOOM,
  mapClientPointToPage,
  pinchZoom,
  type Point,
  type Size,
  type Zoom,
} from "../shared/geometry.js";

export interface ViewportGestureHandlers {
  onTap(x: number, y: number): void;
  onDoubleTap(x: number, y: number): void;
  onRightClick(x: number, y: number): void;
  onWheel(deltaX: number, deltaY: number): void;
}

export interface ViewportGesture {
  panResponder: PanResponderInstance;
  onLayout(event: { nativeEvent: { layout: { width: number; height: number } } }): void;
  size: Size;
  zoom: Zoom;
  resetZoom(): void;
  /** Normalize a pointer event to page CSS pixels inside the viewport. */
  pointFrom(event: GestureResponderEvent): Point;
}

function touchPairMetrics(touches: readonly { locationX: number; locationY: number }[]) {
  const a = touches[0];
  const b = touches[1];
  const dx = b.locationX - a.locationX;
  const dy = b.locationY - a.locationY;
  return {
    distance: Math.hypot(dx, dy),
    anchor: { x: (a.locationX + b.locationX) / 2, y: (a.locationY + b.locationY) / 2 },
  };
}

/**
 * Translates raw touches into browser input coordinates, 2-finger pinch-zoom,
 * and zoomed pan. Maps touches through the current zoom so CDP receives exact
 * page CSS-pixel coordinates.
 */
export function useViewportGestures(
  handlers: ViewportGestureHandlers,
  frameSize?: Size,
  resetKey?: string,
): ViewportGesture {
  const sizeRef = useRef<Size>({ width: 0, height: 0 });
  const frameSizeRef = useRef<Size>(frameSize ?? { width: 0, height: 0 });
  frameSizeRef.current = frameSize ?? { width: 0, height: 0 };

  const [zoom, setZoom] = useState<Zoom>(DEFAULT_ZOOM);
  const zoomRef = useRef<Zoom>(DEFAULT_ZOOM);
  const updateZoom = useCallback((next: Zoom) => {
    zoomRef.current = next;
    setZoom(next);
  }, []);

  const resetZoom = useCallback(() => {
    updateZoom({ ...DEFAULT_ZOOM });
  }, [updateZoom]);

  useEffect(() => {
    resetZoom();
  }, [resetKey, resetZoom]);

  const lastTapRef = useRef(0);
  const tapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const pinchDistRef = useRef<number | null>(null);
  const didPinchRef = useRef(false);
  const didMoveRef = useRef(false);
  const lastPanRef = useRef<Point>({ x: 0, y: 0 });

  const cancelTapTimer = useCallback(() => {
    if (tapTimerRef.current !== null) {
      clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
    }
    lastTapRef.current = 0;
  }, []);

  const onLayout = useCallback((event: { nativeEvent: { layout: { width: number; height: number } } }) => {
    const { width, height } = event.nativeEvent.layout;
    sizeRef.current = { width, height };
  }, []);

  const pointFrom = useCallback((event: GestureResponderEvent): Point => {
    const { locationX, locationY } = event.nativeEvent;
    const viewport = sizeRef.current;
    const frame = frameSizeRef.current;
    if (viewport.width > 0 && viewport.height > 0 && frame.width > 0 && frame.height > 0) {
      const mapped = mapClientPointToPage({ x: locationX, y: locationY }, viewport, frame, zoomRef.current);
      if (mapped) return mapped;
    }
    return { x: locationX, y: locationY };
  }, []);

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_event, gesture) =>
        Math.abs(gesture.dy) > 2 || Math.abs(gesture.dx) > 2,
      onPanResponderGrant: (event) => {
        didPinchRef.current = false;
        didMoveRef.current = false;
        pinchDistRef.current = null;
        lastPanRef.current = { x: 0, y: 0 };
        if (event.nativeEvent.touches.length >= 2) {
          cancelTapTimer();
          didPinchRef.current = true;
          pinchDistRef.current = touchPairMetrics(event.nativeEvent.touches).distance;
        }
      },
      onPanResponderMove: (event, gesture) => {
        const touches = event.nativeEvent.touches;
        const viewport = sizeRef.current;
        const frame = frameSizeRef.current;
        if (touches.length >= 2) {
          cancelTapTimer();
          didPinchRef.current = true;
          const { distance, anchor } = touchPairMetrics(touches);
          const prevDist = pinchDistRef.current;
          pinchDistRef.current = distance;
          if (prevDist && prevDist > 0 && distance > 0) {
            const next = pinchZoom(zoomRef.current, anchor, distance / prevDist, viewport, frame);
            updateZoom(next);
          }
          return;
        }
        if (Math.abs(gesture.dx) > 6 || Math.abs(gesture.dy) > 6) {
          cancelTapTimer();
          didMoveRef.current = true;
          if (zoomRef.current.scale > 1.02) {
            const stepX = gesture.dx - lastPanRef.current.x;
            const stepY = gesture.dy - lastPanRef.current.y;
            lastPanRef.current = { x: gesture.dx, y: gesture.dy };
            const next = constrainZoom(
              { scale: zoomRef.current.scale, x: zoomRef.current.x + stepX, y: zoomRef.current.y + stepY },
              viewport,
              frame,
            );
            updateZoom(next);
          }
        }
      },
      onPanResponderRelease: (event, gesture) => {
        pinchDistRef.current = null;
        if (didPinchRef.current) return;
        if (didMoveRef.current || Math.abs(gesture.dx) > 6 || Math.abs(gesture.dy) > 6) {
          cancelTapTimer();
          if (zoomRef.current.scale <= 1.02) {
            handlersRef.current.onWheel(-gesture.dx, -gesture.dy);
          }
          return;
        }
        const point = pointFrom(event);
        const now = Date.now();
        if (now - lastTapRef.current < 220) {
          cancelTapTimer();
          handlersRef.current.onDoubleTap(point.x, point.y);
          return;
        }
        lastTapRef.current = now;
        if (tapTimerRef.current !== null) clearTimeout(tapTimerRef.current);
        tapTimerRef.current = setTimeout(() => {
          tapTimerRef.current = null;
          if (lastTapRef.current !== 0) {
            lastTapRef.current = 0;
            handlersRef.current.onTap(point.x, point.y);
          }
        }, 160);
      },
      onPanResponderTerminate: () => {
        pinchDistRef.current = null;
        cancelTapTimer();
      },
      onPanResponderTerminationRequest: () => true,
    }),
  ).current;

  return { panResponder, onLayout, size: sizeRef.current, zoom, resetZoom, pointFrom };
}
