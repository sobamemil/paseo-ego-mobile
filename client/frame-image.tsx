import { useEffect, useMemo, useState } from "react";
import { Image, View, type ImageStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";

type FrameSlot = { uri: string; loaded: boolean };
type FrameSlots = [FrameSlot, FrameSlot];

export interface FrameImageProps {
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
  theme: PluginTheme;
  compact: boolean;
  style?: ImageStyle;
}

/**
 * Renders the latest screencast frame using double-buffered Image slots.
 * Incoming frames load into the hidden back slot and promote on onLoad.
 */
export function FrameImage({
  dataBase64,
  mimeType,
  width,
  height,
  theme,
  compact,
  style,
}: FrameImageProps) {
  const uri = useMemo(
    () => "data:" + mimeType + ";base64," + dataBase64,
    [mimeType, dataBase64],
  );
  const [slots, setSlots] = useState<FrameSlots>([
    { uri, loaded: false },
    { uri: "", loaded: false },
  ]);
  const [activeSlot, setActiveSlot] = useState<0 | 1>(0);

  useEffect(() => {
    if (slots[activeSlot].uri === uri) return;
    const backSlot = activeSlot === 0 ? 1 : 0;
    const back = slots[backSlot];
    if (back.uri === uri) {
      // A cached source will not emit onLoad again when the frame repeats.
      if (back.loaded) setActiveSlot(backSlot);
      return;
    }
    const next: FrameSlots = [...slots];
    next[backSlot] = { uri, loaded: false };
    setSlots(next);
  }, [uri, activeSlot, slots]);

  const baseStyle: ImageStyle = {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: width || undefined,
    height: height || undefined,
    resizeMode: "contain",
    backgroundColor: theme.colors.surface1,
  };

  return (
    <View style={{ position: "relative", flex: 1, margin: compact ? 4 : 8 }}>
      {([0, 1] as const).map((slot) => {
        const slotUri = slots[slot].uri;
        if (!slotUri) return null;
        const isActive = activeSlot === slot;
        return (
          <Image
            key={slot}
            source={{ uri: slotUri }}
            accessibilityLabel={isActive ? "Browser frame" : undefined}
            onLoad={() => {
              setSlots((prev) => {
                if (prev[slot].uri !== slotUri || prev[slot].loaded) return prev;
                const next: FrameSlots = [...prev];
                next[slot] = { uri: slotUri, loaded: true };
                return next;
              });
            }}
            style={[baseStyle, style, { opacity: isActive ? 1 : 0 }]}
          />
        );
      })}
    </View>
  );
}