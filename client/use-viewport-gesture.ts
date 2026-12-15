import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PanResponder, Platform, type GestureResponderEvent, type LayoutChangeEvent,
  type NativeScrollEvent, type NativeSyntheticEvent, type ScrollView, type View,
} from "react-native";
import {
  constrainZoom, DEFAULT_ZOOM, mapClientPointToPage, pinchZoom,
  type Point, type Size, type Zoom,
} from "../shared/geometry";
import {
  classifyTap, IOS_SCROLL_BUFFER, IOS_SCROLL_CANVAS_SIZE, IOS_TAP_SLOP,
  mapNativeScrollTouchToLocal, moved, nativeScrollCenter, normalizeNativeScale,
  stepNativeScrollGesture, VIEWPORT_RESPONDER_POLICY, WHEEL_THROTTLE_MS, wheelStep,
  type NativeScrollMetrics, type ScrollState, type Tap,
} from "../shared/gestures";
import { attachWebWheelListener } from "./web";

export interface ViewportGestureHandlers {
  onTap(x: number, y: number): void;
  onDoubleTap(x: number, y: number): void;
  onRightClick(x: number, y: number): void;
  onWheel(deltaX: number, deltaY: number, x?: number, y?: number): void;
}

const IOS_RECENTER_IDLE_MS = 40;
const IOS_RECENTER_MOMENTUM_FALLBACK_MS = 250;
const IOS_RECENTER_ZOOM_IDLE_MS = 180;
const IOS_RECENTER_GUARD_MS = 180;
const IOS_MOUNT_CENTER_GUARD_MS = 150;

function touchPairMetrics([a, b]: readonly { locationX: number; locationY: number }[]) {
  return {
    distance: Math.hypot(b.locationX - a.locationX, b.locationY - a.locationY),
    anchor: { x: (a.locationX + b.locationX) / 2, y: (a.locationY + b.locationY) / 2 },
  };
}

function readScrollMetrics(event: NativeSyntheticEvent<NativeScrollEvent>): NativeScrollMetrics {
  const { contentOffset, zoomScale } = event.nativeEvent;
  return {
    x: Number.isFinite(contentOffset.x) ? contentOffset.x : IOS_SCROLL_BUFFER,
    y: Number.isFinite(contentOffset.y) ? contentOffset.y : IOS_SCROLL_BUFFER,
    scale: normalizeNativeScale(zoomScale),
  };
}

export function useViewportGestures(
  handlers: ViewportGestureHandlers,
  frameSize: Size,
  resetKey?: string,
) {
  const useNativeIosScroll = Platform.OS === "ios";
  const frame = useRef(frameSize);
  frame.current = frameSize;
  const callbacks = useRef(handlers);
  callbacks.current = handlers;
  const viewportRef = useRef<View | null>(null);
  const scrollRef = useRef<ScrollView | null>(null);
  const size = useRef<Size>({ width: 0, height: 0 });
  const [zoom, setZoom] = useState<Zoom>(DEFAULT_ZOOM);
  const [scrollResetKey, setScrollResetKey] = useState(0);
  const current = useRef<Zoom>(DEFAULT_ZOOM);
  const previousTap = useRef<Tap | null>(null);
  const prevResetKeyRef = useRef(resetKey);

  const scrollMetricsRef = useRef<NativeScrollMetrics>({
    x: IOS_SCROLL_BUFFER, y: IOS_SCROLL_BUFFER, scale: 1,
  });
  const scrollMountedCenteredRef = useRef(false);
  const scrollRecenteringRef = useRef(false);
  const scrollRecenterTargetRef = useRef<Point>(nativeScrollCenter(1));
  const scrollRecenterSentAtRef = useRef(0);
  const scrollRecenterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollWheelStateRef = useRef<ScrollState | null>(null);
  const scrollWheelAccumRef = useRef<Point>({ x: 0, y: 0 });
  const iosActiveTouchesRef = useRef(0);
  const iosDraggingRef = useRef(false);
  const iosMomentumRef = useRef(false);
  const iosTouchRef = useRef<{ startedAt: number; pageX: number; pageY: number } | null>(null);

  const clearIosTimers = useCallback(() => {
    if (scrollRecenterTimerRef.current) {
      clearTimeout(scrollRecenterTimerRef.current);
      scrollRecenterTimerRef.current = null;
    }
    if (scrollEndTimerRef.current) {
      clearTimeout(scrollEndTimerRef.current);
      scrollEndTimerRef.current = null;
    }
  }, []);

  const update = useCallback((next: Zoom) => {
    current.current = next;
    setZoom(next);
  }, []);

  const resetZoom = useCallback(() => {
    previousTap.current = null;
    iosTouchRef.current = null;
    iosActiveTouchesRef.current = 0;
    iosDraggingRef.current = false;
    iosMomentumRef.current = false;
    clearIosTimers();
    scrollMetricsRef.current = { x: IOS_SCROLL_BUFFER, y: IOS_SCROLL_BUFFER, scale: 1 };
    scrollMountedCenteredRef.current = false;
    scrollRecenteringRef.current = false;
    scrollRecenterTargetRef.current = nativeScrollCenter(1);
    scrollRecenterSentAtRef.current = 0;
    scrollWheelStateRef.current = null;
    scrollWheelAccumRef.current = { x: 0, y: 0 };
    update(DEFAULT_ZOOM);
    if (useNativeIosScroll) {
      setScrollResetKey((value) => value + 1);
    }
  }, [clearIosTimers, update, useNativeIosScroll]);

  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) {
      return;
    }
    prevResetKeyRef.current = resetKey;
    resetZoom();
  }, [resetKey, resetZoom]);
  useEffect(() => clearIosTimers, [clearIosTimers]);

  const dispatchTapPoint = useCallback((local: Point, startedAt: number) => {
    const point = mapClientPointToPage(local, size.current, frame.current, current.current);
    if (!point) {
      previousTap.current = null;
      return;
    }
    const tap = { ...local, at: Date.now() };
    if (tap.at - startedAt >= 500) {
      previousTap.current = null;
      callbacks.current.onRightClick(point.x, point.y);
    } else if (classifyTap(previousTap.current, tap) === "doubleTap") {
      previousTap.current = null;
      callbacks.current.onDoubleTap(point.x, point.y);
    } else {
      previousTap.current = tap;
      callbacks.current.onTap(point.x, point.y);
    }
  }, []);

  const centerIosScrollOnReady = useCallback(() => {
    if (!useNativeIosScroll || scrollMountedCenteredRef.current) {
      return;
    }
    const target = nativeScrollCenter(1);
    scrollRecenteringRef.current = true;
    scrollRecenterTargetRef.current = target;
    scrollRecenterSentAtRef.current = Date.now();
    scrollRef.current?.scrollTo({ x: target.x, y: target.y, animated: false });
    if (scrollRecenterTimerRef.current) clearTimeout(scrollRecenterTimerRef.current);
    scrollRecenterTimerRef.current = setTimeout(() => {
      scrollRecenterTimerRef.current = null;
      scrollRecenteringRef.current = false;
      scrollMountedCenteredRef.current = true;
    }, IOS_MOUNT_CENTER_GUARD_MS);
  }, [useNativeIosScroll]);

  const recenterIosScroll = useCallback(() => {
    if (scrollEndTimerRef.current) {
      clearTimeout(scrollEndTimerRef.current);
      scrollEndTimerRef.current = null;
    }
    if (iosActiveTouchesRef.current > 0 || iosDraggingRef.current || iosMomentumRef.current) {
      return;
    }
    if (scrollWheelStateRef.current) {
      const flush = wheelStep(scrollWheelStateRef.current, scrollWheelAccumRef.current, Date.now(), true);
      if (flush) {
        callbacks.current.onWheel(flush.deltaX, flush.deltaY);
      }
    }
    scrollWheelStateRef.current = null;
    scrollWheelAccumRef.current = { x: 0, y: 0 };

    const activeScale = scrollMetricsRef.current.scale;
    const target = nativeScrollCenter(activeScale);
    if (
      Math.abs(scrollMetricsRef.current.x - target.x) <= 2
      && Math.abs(scrollMetricsRef.current.y - target.y) <= 2
    ) {
      return;
    }
    scrollRecenteringRef.current = true;
    scrollRecenterTargetRef.current = target;
    scrollRecenterSentAtRef.current = Date.now();
    scrollRef.current?.scrollTo({ x: target.x, y: target.y, animated: false });
    if (scrollRecenterTimerRef.current) clearTimeout(scrollRecenterTimerRef.current);
    scrollRecenterTimerRef.current = setTimeout(() => {
      scrollRecenterTimerRef.current = null;
      scrollRecenteringRef.current = false;
    }, IOS_RECENTER_GUARD_MS);
  }, []);

  const scheduleIosRecenter = useCallback((delayMs: number) => {
    if (scrollEndTimerRef.current) clearTimeout(scrollEndTimerRef.current);
    scrollEndTimerRef.current = setTimeout(recenterIosScroll, delayMs);
  }, [recenterIosScroll]);

  const applyNativeScrollStep = useCallback((next: NativeScrollMetrics) => {
    const prev = scrollMetricsRef.current;
    scrollMetricsRef.current = next;
    const scaleChanged = Math.abs(next.scale - prev.scale) > 0.0005;
    const step = stepNativeScrollGesture(current.current, prev, next, size.current, frame.current);
    if (step.kind === "zoom") {
      scrollWheelStateRef.current = null;
      scrollWheelAccumRef.current = { x: 0, y: 0 };
      update(step.zoom);
      if (
        scaleChanged
        && !iosDraggingRef.current
        && !iosMomentumRef.current
        && iosActiveTouchesRef.current === 0
      ) {
        scheduleIosRecenter(IOS_RECENTER_ZOOM_IDLE_MS);
      }
    } else if (step.fingerDelta.x !== 0 || step.fingerDelta.y !== 0) {
      scrollWheelAccumRef.current = {
        x: scrollWheelAccumRef.current.x + step.fingerDelta.x,
        y: scrollWheelAccumRef.current.y + step.fingerDelta.y,
      };
      const wheel = wheelStep(scrollWheelStateRef.current, scrollWheelAccumRef.current, Date.now(), false);
      if (wheel) {
        scrollWheelStateRef.current = wheel.state;
        callbacks.current.onWheel(wheel.deltaX, wheel.deltaY);
      }
    }
  }, [scheduleIosRecenter, update]);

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

  const iosScrollHandlers = useMemo(() => ({
    onContentSizeChange: (contentWidth: number, contentHeight: number) => {
      if (contentWidth >= IOS_SCROLL_CANVAS_SIZE && contentHeight >= IOS_SCROLL_CANVAS_SIZE) {
        centerIosScrollOnReady();
      }
    },
    onScrollBeginDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      clearIosTimers();
      iosDraggingRef.current = true;
      iosMomentumRef.current = false;
      scrollMountedCenteredRef.current = true;
      scrollRecenteringRef.current = false;
      iosTouchRef.current = null;
      previousTap.current = null;
      scrollWheelStateRef.current = null;
      scrollWheelAccumRef.current = { x: 0, y: 0 };
      scrollMetricsRef.current = readScrollMetrics(event);
    },
    onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const next = readScrollMetrics(event);
      const isScaleChange = Math.abs(next.scale - scrollMetricsRef.current.scale) > 0.0005;
      const target = scrollRecenterTargetRef.current;
      const landedOnRecenterTarget = Math.abs(next.x - target.x) < 4 && Math.abs(next.y - target.y) < 4;

      if (scrollRecenteringRef.current && !isScaleChange) {
        scrollMetricsRef.current = next;
        if (landedOnRecenterTarget) {
          if (scrollRecenterTimerRef.current) {
            clearTimeout(scrollRecenterTimerRef.current);
            scrollRecenterTimerRef.current = null;
          }
          scrollRecenteringRef.current = false;
          scrollMountedCenteredRef.current = true;
          scrollRecenterSentAtRef.current = 0;
        }
        return;
      }
      // Absorb a delayed async scrollTo landing right after a new drag started.
      if (
        !isScaleChange
        && scrollRecenterSentAtRef.current > 0
        && Date.now() - scrollRecenterSentAtRef.current <= IOS_RECENTER_GUARD_MS
        && landedOnRecenterTarget
      ) {
        scrollRecenterSentAtRef.current = 0;
        scrollMetricsRef.current = next;
        return;
      }
      if (isScaleChange) {
        scrollMountedCenteredRef.current = true;
        scrollRecenteringRef.current = false;
        scrollRecenterSentAtRef.current = 0;
      } else if (!scrollMountedCenteredRef.current) {
        scrollMetricsRef.current = next;
        return;
      }
      applyNativeScrollStep(next);
    },
    onScrollEndDrag: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      iosDraggingRef.current = false;
      const next = readScrollMetrics(event);
      if (!scrollRecenteringRef.current && scrollMountedCenteredRef.current) {
        applyNativeScrollStep(next);
      } else {
        scrollMetricsRef.current = next;
      }
      const vx = Math.abs(event.nativeEvent.velocity?.x ?? 0);
      const vy = Math.abs(event.nativeEvent.velocity?.y ?? 0);
      scheduleIosRecenter(vx < 0.05 && vy < 0.05 ? IOS_RECENTER_IDLE_MS : IOS_RECENTER_MOMENTUM_FALLBACK_MS);
    },
    onMomentumScrollBegin: () => {
      iosMomentumRef.current = true;
      if (scrollEndTimerRef.current) {
        clearTimeout(scrollEndTimerRef.current);
        scrollEndTimerRef.current = null;
      }
    },
    onMomentumScrollEnd: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      iosMomentumRef.current = false;
      const next = readScrollMetrics(event);
      if (!scrollRecenteringRef.current && scrollMountedCenteredRef.current) {
        applyNativeScrollStep(next);
      } else {
        scrollMetricsRef.current = next;
      }
      recenterIosScroll();
    },
  }), [applyNativeScrollStep, centerIosScrollOnReady, clearIosTimers, recenterIosScroll, scheduleIosRecenter]);

  const iosTouchHandlers = useMemo(() => ({
    onTouchStart: ({ nativeEvent }: GestureResponderEvent) => {
      iosActiveTouchesRef.current = nativeEvent.touches.length;
      if (scrollEndTimerRef.current) {
        clearTimeout(scrollEndTimerRef.current);
        scrollEndTimerRef.current = null;
      }
      if (nativeEvent.touches.length > 1) {
        iosTouchRef.current = null;
        previousTap.current = null;
        return;
      }
      iosTouchRef.current = {
        startedAt: Date.now(),
        pageX: nativeEvent.pageX,
        pageY: nativeEvent.pageY,
      };
    },
    onTouchMove: ({ nativeEvent }: GestureResponderEvent) => {
      iosActiveTouchesRef.current = nativeEvent.touches.length;
      const touch = iosTouchRef.current;
      if (!touch) return;
      if (
        nativeEvent.touches.length > 1
        || Math.hypot(nativeEvent.pageX - touch.pageX, nativeEvent.pageY - touch.pageY) > IOS_TAP_SLOP
      ) {
        iosTouchRef.current = null;
      }
    },
    onTouchCancel: () => {
      iosActiveTouchesRef.current = 0;
      iosTouchRef.current = null;
    },
    onTouchEnd: ({ nativeEvent }: GestureResponderEvent) => {
      iosActiveTouchesRef.current = nativeEvent.touches.length;
      const touch = iosTouchRef.current;
      iosTouchRef.current = null;
      if (
        nativeEvent.touches.length === 0
        && !scrollRecenteringRef.current
        && !iosDraggingRef.current
        && !iosMomentumRef.current
      ) {
        scheduleIosRecenter(IOS_RECENTER_IDLE_MS);
      }
      if (!touch || nativeEvent.touches.length > 0) return;
      const { pageX, pageY, locationX, locationY } = nativeEvent;
      if (Math.hypot(pageX - touch.pageX, pageY - touch.pageY) > IOS_TAP_SLOP) {
        return;
      }
      const startedAt = touch.startedAt;
      const fallbackLocal = mapNativeScrollTouchToLocal(
        { x: locationX, y: locationY },
        scrollMetricsRef.current,
      );
      const viewport = viewportRef.current;
      if (viewport && typeof viewport.measureInWindow === "function" && Number.isFinite(pageX) && Number.isFinite(pageY)) {
        viewport.measureInWindow((wx, wy) => {
          if (Number.isFinite(wx) && Number.isFinite(wy)) {
            dispatchTapPoint({ x: pageX - wx, y: pageY - wy }, startedAt);
          } else {
            dispatchTapPoint(fallbackLocal, startedAt);
          }
        });
        return;
      }
      dispatchTapPoint(fallbackLocal, startedAt);
    },
  }), [dispatchTapPoint, scheduleIosRecenter]);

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
        dispatchTapPoint({ x: nativeEvent.locationX, y: nativeEvent.locationY }, started);
      },
      onPanResponderTerminate: () => { previousTap.current = null; },
    });
  }, [dispatchTapPoint, update]);

  return {
    useNativeIosScroll,
    panResponder,
    scrollRef,
    scrollResetKey,
    iosScrollHandlers,
    iosTouchHandlers,
    zoom,
    resetZoom,
    onLayout,
    viewportRef,
  };
}
