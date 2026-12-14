import { useCallback, useRef } from "react";
import type { GestureResponderEvent, PanResponderInstance } from "react-native";
import { PanResponder } from "react-native";
import { mapClientPointToPage } from "../shared/geometry.js";

export interface ViewportGestureHandlers {
  onTap(x: number, y: number): void;
  onDoubleTap(x: number, y: number): void;
  onRightClick(x: number, y: number): void;
  onWheel(deltaX: number, deltaY: number): void;
}

export interface ViewportGesture {
  panResponder: PanResponderInstance;
  onLayout(event: { nativeEvent: { layout: { width: number; height: number } } }): void;
  size: { width: number; height: number };
  /** Normalize a pointer event to page CSS pixels inside the viewport. */
  pointFrom(event: GestureResponderEvent): { x: number; y: number };
}

/**
 * Translates raw touches into browser input coordinates. The viewport reports
 * its own size; gestures map touches into that space so CDP receives the same
 * CSS-pixel coordinates the page sees.
 */
export function useViewportGestures(
  handlers: ViewportGestureHandlers,
  frameSize?: { width: number; height: number },
): ViewportGesture {
  const sizeRef = useRef({ width: 0, height: 0 });
  const frameSizeRef = useRef(frameSize ?? { width: 0, height: 0 });
  frameSizeRef.current = frameSize ?? { width: 0, height: 0 };
  const lastTapRef = useRef(0);
  const tapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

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

  const pointFrom = useCallback((event: GestureResponderEvent) => {
    const { locationX, locationY } = event.nativeEvent;
    const viewport = sizeRef.current;
    const frame = frameSizeRef.current;
    if (viewport.width > 0 && viewport.height > 0 && frame.width > 0 && frame.height > 0) {
      const mapped = mapClientPointToPage({ x: locationX, y: locationY }, viewport, frame);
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
        const point = pointFrom(event);
        const now = Date.now();
        if (now - lastTapRef.current < 300) {
          cancelTapTimer();
          handlersRef.current.onDoubleTap(point.x, point.y);
          return;
        }
        lastTapRef.current = now;
        if (tapTimerRef.current !== null) clearTimeout(tapTimerRef.current);
        // Debrief single taps so a double tap can cancel them.
        tapTimerRef.current = setTimeout(() => {
          tapTimerRef.current = null;
          if (lastTapRef.current !== 0) {
            lastTapRef.current = 0;
            handlersRef.current.onTap(point.x, point.y);
          }
        }, 300);
      },
      onPanResponderMove: (_event, gesture) => {
        if (Math.abs(gesture.dx) > 4 || Math.abs(gesture.dy) > 4) {
          cancelTapTimer();
        }
      },
      onPanResponderRelease: (event, gesture) => {
        if (Math.abs(gesture.dy) > 2 || Math.abs(gesture.dx) > 2) {
          cancelTapTimer();
          handlersRef.current.onWheel(-gesture.dx, -gesture.dy);
        }
        void event;
      },
      onPanResponderTerminate: () => {
        cancelTapTimer();
      },
      onPanResponderTerminationRequest: () => true,
    }),
  ).current;

  return { panResponder, onLayout, size: sizeRef.current, pointFrom };
}