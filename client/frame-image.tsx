import { useLayoutEffect, useMemo, useState } from "react";
import { Image, View, type ImageStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import type { Zoom } from "../shared/geometry";

type Slot = 0 | 1;
type FrameSlot = { uri: string; loaded: boolean };
type FrameSlots = [FrameSlot, FrameSlot];
type BufferState = { slots: FrameSlots; activeSlot: Slot; requestedSlot: Slot };

function requestFrame(state: BufferState, uri: string): BufferState {
  const { slots, activeSlot } = state;
  if (slots[state.requestedSlot].uri === uri) return state;
  if (slots[activeSlot].uri === uri) return { ...state, requestedSlot: activeSlot };

  const back = activeSlot === 0 ? 1 : 0;
  if (slots[back].uri === uri) {
    // A cached image need not emit another load event when displayed again.
    return { slots, requestedSlot: back, activeSlot: slots[back].loaded ? back : activeSlot };
  }
  const next: FrameSlots = [...slots];
  next[back] = { uri, loaded: false };
  return { slots: next, requestedSlot: back, activeSlot };
}

function finishFrame(state: BufferState, slot: Slot, source: FrameSlot): BufferState {
  // Match the request object, not just its URI. An older load may use the same URI.
  if (state.slots[slot] !== source || source.loaded) return state;
  const slots: FrameSlots = [...state.slots];
  slots[slot] = { ...source, loaded: true };
  const activeSlot = state.requestedSlot === slot ? slot : state.activeSlot;
  return { ...state, slots, activeSlot };
}

export interface FrameImageProps {
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
  theme: PluginTheme;
  compact: boolean;
  zoom?: Zoom;
  label?: string;
  style?: ImageStyle;
}

/** Keep the current image visible until the requested image has loaded. */
export function FrameImage({
  dataBase64,
  mimeType,
  width,
  height,
  theme,
  zoom,
  label,
  style,
}: FrameImageProps) {
  const uri = useMemo(
    () => "data:" + mimeType + ";base64," + dataBase64,
    [mimeType, dataBase64],
  );
  const [{ slots, activeSlot }, setBuffer] = useState<BufferState>(() => ({
    slots: [{ uri, loaded: false }, { uri: "", loaded: false }],
    activeSlot: 0,
    requestedSlot: 0,
  }));
  useLayoutEffect(() => {
    setBuffer(previous => requestFrame(previous, uri));
  }, [uri]);

  const baseStyle: ImageStyle = {
    position: "absolute",
    top: 0,
    left: 0,
    width: width || "100%",
    height: height || "100%",
    resizeMode: "contain",
    backgroundColor: theme.colors.surface1,
  };

  return (
    <View
      pointerEvents="none"
      style={{
        flex: 1,
        transform: zoom ? [{ translateX: zoom.x }, { translateY: zoom.y }, { scale: zoom.scale }] : undefined,
      }}
    >
      {([0, 1] as const).map((slot) => {
        const source = slots[slot];
        if (!source.uri) return null;
        const isActive = activeSlot === slot;
        return (
          <Image
            key={slot}
            source={{ uri: source.uri }}
            accessible={isActive}
            accessibilityLabel={isActive ? label : undefined}
            onLoad={() => setBuffer(previous => finishFrame(previous, slot, source))}
            style={[baseStyle, style, { opacity: isActive ? 1 : 0 }]}
          />
        );
      })}
    </View>
  );
}
