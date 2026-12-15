import { isWeb } from "./web";
import { useEffect, useRef, useState, type RefObject } from "react";
import { Dimensions, Keyboard, Platform, type KeyboardEvent, type View } from "react-native";
import { computeKeyboardOverlap } from "../shared/hybrid";

export interface KeyboardInsetState {
  readonly inset: number;
  readonly visible: boolean;
  readonly containerRef: RefObject<View | null>;
}

/**
 * Measure exact overlap between the container's bottom edge and a docked soft
 * keyboard. Guards async measureInWindow callbacks with a monotonic sequence
 * counter, tracks iOS frame changes, and always returns 0 on web.
 */
export function useKeyboardInset(): KeyboardInsetState {
  const containerRef = useRef<View | null>(null);
  const [inset, setInset] = useState(0);

  useEffect(() => {
    if (isWeb) {
      return;
    }

    const lifecycle = { active: true, seq: 0 };

    function updateFromEvent(event: KeyboardEvent) {
      const seq = ++lifecycle.seq;
      const keyboardHeight = event.endCoordinates?.height ?? 0;
      const windowHeight = Dimensions.get("window").height;
      const keyboardTop = event.endCoordinates?.screenY ?? 0;
      if (keyboardHeight <= 0 || (windowHeight > 0 && keyboardTop >= windowHeight)) {
        if (lifecycle.active) {
          setInset(0);
        }
        return;
      }
      const view = containerRef.current;
      if (view && typeof view.measureInWindow === "function") {
        view.measureInWindow((_x, y, _width, height) => {
          if (!lifecycle.active || seq !== lifecycle.seq) {
            return;
          }
          const containerBottom = height > 0 ? y + height : windowHeight;
          setInset(computeKeyboardOverlap({
            windowHeight,
            containerBottom,
            keyboardTop,
            keyboardHeight,
          }));
        });
        return;
      }
      if (lifecycle.active && seq === lifecycle.seq) {
        setInset(computeKeyboardOverlap({
          windowHeight,
          containerBottom: windowHeight,
          keyboardTop,
          keyboardHeight,
        }));
      }
    }

    function clearInset() {
      lifecycle.seq += 1;
      if (lifecycle.active) {
        setInset(0);
      }
    }

    const showEvents: ReadonlyArray<
      "keyboardWillShow" | "keyboardDidShow" | "keyboardWillChangeFrame" | "keyboardDidChangeFrame"
    > = Platform.OS === "ios"
      ? ["keyboardWillShow", "keyboardDidShow", "keyboardWillChangeFrame", "keyboardDidChangeFrame"]
      : ["keyboardDidShow"];
    const hideEvents: ReadonlyArray<"keyboardWillHide" | "keyboardDidHide"> = Platform.OS === "ios"
      ? ["keyboardWillHide", "keyboardDidHide"]
      : ["keyboardDidHide"];

    const subscriptions = [
      ...showEvents.map((eventName) => Keyboard.addListener(eventName, updateFromEvent)),
      ...hideEvents.map((eventName) => Keyboard.addListener(eventName, clearInset)),
    ];

    return () => {
      lifecycle.active = false;
      lifecycle.seq += 1;
      for (const subscription of subscriptions) {
        subscription.remove();
      }
    };
  }, []);

  return {
    inset,
    visible: inset > 0,
    containerRef,
  };
}
