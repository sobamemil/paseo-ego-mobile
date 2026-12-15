import { useCallback, useEffect, useRef, useState } from "react";
import type { EgoEmulationPreset } from "../shared/contracts";
import type { Size } from "../shared/geometry";
import {
  clampEmulationSize,
  DEFAULT_MOBILE_HEIGHT_PIXELS,
  DEFAULT_MOBILE_WIDTH_PIXELS,
  shouldUpdateEmulationSize,
  type EmulationSize,
} from "../shared/hybrid";

const EMULATION_DEBOUNCE_MILLISECONDS = 250;
const DEFAULT_MOBILE_SIZE: Readonly<EmulationSize> = Object.freeze({
  width: DEFAULT_MOBILE_WIDTH_PIXELS,
  height: DEFAULT_MOBILE_HEIGHT_PIXELS,
});

export interface EmulationRequest {
  spaceId: number;
  targetId?: string;
  preset: EgoEmulationPreset;
  width?: number;
  height?: number;
}

export interface ViewportEmulationOptions {
  readonly spaceId: number;
  readonly targetId: string | null;
  readonly controlled: boolean;
  readonly compact: boolean;
  readonly keyboardVisible: boolean;
  readonly emulate: (input: EmulationRequest) => Promise<{ ok: boolean; preset: EgoEmulationPreset }>;
}

export interface ViewportEmulationHandle {
  readonly onViewportSize: (size: Size) => void;
  readonly toggleEmulation: (preset: EgoEmulationPreset) => Promise<void>;
  readonly resetTargetEmulation: () => void;
}

/**
 * Keep mobile viewport emulation matched to the full (non-keyboard) container.
 * Size updates observed while the keyboard is shown are deferred and flushed on
 * dismiss, and refs commit only after the RPC succeeds so failures can retry.
 */
export function useViewportEmulation(options: ViewportEmulationOptions): ViewportEmulationHandle {
  const { spaceId, targetId, controlled, compact, keyboardVisible, emulate } = options;
  const [preferredPreset, setPreferredPreset] = useState<EgoEmulationPreset | null>(null);
  const [viewportSize, setViewportSize] = useState<EmulationSize | null>(null);

  const keyboardVisibleRef = useRef(keyboardVisible);
  keyboardVisibleRef.current = keyboardVisible;
  const pendingSizeRef = useRef<EmulationSize | null>(null);
  const lastEmulatedSize = useRef<EmulationSize | null>(null);
  const lastEmulatedPreset = useRef<EgoEmulationPreset | null>(null);
  const lastEmulatedTarget = useRef<string | null>(null);
  const requestSeq = useRef(0);

  const commitViewportSize = useCallback((clamped: EmulationSize) => {
    setViewportSize((previous) => (shouldUpdateEmulationSize(previous, clamped) ? clamped : previous));
  }, []);

  const onViewportSize = useCallback((size: Size) => {
    const clamped = clampEmulationSize(size.width, size.height);
    if (keyboardVisibleRef.current) {
      pendingSizeRef.current = clamped;
      return;
    }
    pendingSizeRef.current = null;
    commitViewportSize(clamped);
  }, [commitViewportSize]);

  useEffect(() => {
    if (keyboardVisible || !pendingSizeRef.current) {
      return;
    }
    const deferred = pendingSizeRef.current;
    pendingSizeRef.current = null;
    commitViewportSize(deferred);
  }, [keyboardVisible, commitViewportSize]);

  const resetTargetEmulation = useCallback(() => {
    requestSeq.current += 1;
    lastEmulatedSize.current = null;
    lastEmulatedPreset.current = null;
  }, []);

  useEffect(() => {
    if (!controlled || !targetId) {
      return;
    }
    if (lastEmulatedTarget.current !== targetId) {
      lastEmulatedTarget.current = targetId;
      lastEmulatedSize.current = null;
      lastEmulatedPreset.current = null;
    }
    const preset = preferredPreset ?? (compact ? "mobile" : null);
    if (!preset) {
      return;
    }
    if (preset === "desktop") {
      if (lastEmulatedPreset.current === "desktop") {
        return;
      }
      const seq = ++requestSeq.current;
      void emulate({ spaceId, targetId, preset: "desktop" }).then((result) => {
        if (result.ok && requestSeq.current === seq) {
          lastEmulatedPreset.current = "desktop";
          lastEmulatedSize.current = null;
        }
      }).catch(() => {});
      return;
    }
    const nextSize = compact ? (viewportSize ?? DEFAULT_MOBILE_SIZE) : DEFAULT_MOBILE_SIZE;
    if (lastEmulatedPreset.current === "mobile"
      && !shouldUpdateEmulationSize(lastEmulatedSize.current, nextSize)) {
      return;
    }
    const timer = setTimeout(() => {
      const seq = ++requestSeq.current;
      void emulate({
        spaceId,
        targetId,
        preset: "mobile",
        width: nextSize.width,
        height: nextSize.height,
      }).then((result) => {
        if (result.ok && requestSeq.current === seq) {
          lastEmulatedPreset.current = "mobile";
          lastEmulatedSize.current = nextSize;
        }
      }).catch(() => {});
    }, EMULATION_DEBOUNCE_MILLISECONDS);
    return () => clearTimeout(timer);
  }, [controlled, targetId, spaceId, compact, preferredPreset, viewportSize, emulate]);

  const toggleEmulation = useCallback(async (preset: EgoEmulationPreset) => {
    if (!targetId) {
      return;
    }
    const seq = ++requestSeq.current;
    if (preset === "mobile") {
      const nextSize = compact ? (viewportSize ?? DEFAULT_MOBILE_SIZE) : DEFAULT_MOBILE_SIZE;
      const result = await emulate({
        spaceId,
        targetId,
        preset,
        width: nextSize.width,
        height: nextSize.height,
      });
      if (result.ok && requestSeq.current === seq) {
        lastEmulatedPreset.current = "mobile";
        lastEmulatedSize.current = nextSize;
      }
    } else {
      const result = await emulate({ spaceId, targetId, preset });
      if (result.ok && requestSeq.current === seq) {
        lastEmulatedPreset.current = "desktop";
        lastEmulatedSize.current = null;
      }
    }
    setPreferredPreset(preset);
  }, [compact, emulate, spaceId, targetId, viewportSize]);

  return { onViewportSize, toggleEmulation, resetTargetEmulation };
}
