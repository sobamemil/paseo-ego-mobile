import { Platform } from "react-native";

export const isWeb = Platform.OS === "web";

export interface WebWheelEvent {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly localX: number;
  readonly localY: number;
}

interface DomWheelTarget {
  addEventListener?: (
    type: string,
    listener: (event: unknown) => void,
    options?: { passive?: boolean },
  ) => void;
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
  getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
}

interface RawDomWheelEvent {
  readonly deltaX?: unknown;
  readonly deltaY?: unknown;
  readonly deltaMode?: unknown;
  readonly clientX?: unknown;
  readonly clientY?: unknown;
  readonly preventDefault?: () => void;
}

const LINE_HEIGHT_PIXELS = 16;
const PAGE_HEIGHT_PIXELS = 400;

/** Attach a non-passive DOM wheel listener on web only; native platforms return a no-op. */
export function attachWebWheelListener(
  target: unknown,
  onWheel: (event: WebWheelEvent) => void,
): () => void {
  if (Platform.OS !== "web" || !target || typeof target !== "object") {
    return () => {};
  }
  const element = target as DomWheelTarget;
  if (typeof element.addEventListener !== "function" || typeof element.removeEventListener !== "function") {
    return () => {};
  }

  const listener = (rawEvent: unknown) => {
    if (!rawEvent || typeof rawEvent !== "object") {
      return;
    }
    const wheelEvent = rawEvent as RawDomWheelEvent;
    const rawDeltaX = typeof wheelEvent.deltaX === "number" && Number.isFinite(wheelEvent.deltaX)
      ? wheelEvent.deltaX
      : 0;
    const rawDeltaY = typeof wheelEvent.deltaY === "number" && Number.isFinite(wheelEvent.deltaY)
      ? wheelEvent.deltaY
      : 0;
    if (!rawDeltaX && !rawDeltaY) {
      return;
    }
    if (typeof wheelEvent.preventDefault === "function") {
      wheelEvent.preventDefault();
    }
    const multiplier = wheelEvent.deltaMode === 1
      ? LINE_HEIGHT_PIXELS
      : wheelEvent.deltaMode === 2
        ? PAGE_HEIGHT_PIXELS
        : 1;
    const rect = typeof element.getBoundingClientRect === "function"
      ? element.getBoundingClientRect()
      : { left: 0, top: 0, width: 0, height: 0 };
    const localX = typeof wheelEvent.clientX === "number" && Number.isFinite(wheelEvent.clientX)
      ? wheelEvent.clientX - rect.left
      : rect.width / 2;
    const localY = typeof wheelEvent.clientY === "number" && Number.isFinite(wheelEvent.clientY)
      ? wheelEvent.clientY - rect.top
      : rect.height / 2;
    onWheel({
      deltaX: rawDeltaX * multiplier,
      deltaY: rawDeltaY * multiplier,
      localX,
      localY,
    });
  };

  element.addEventListener("wheel", listener, { passive: false });
  return () => {
    element.removeEventListener?.("wheel", listener);
  };
}

/** Schedule a short post-press task on web (such as refocusing the hidden input). */
export function scheduleWebRefocus(callback: () => void): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const timer = setTimeout(callback, 0);
  return () => clearTimeout(timer);
}
