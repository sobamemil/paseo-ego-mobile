import { useCallback } from "react";
import { Pressable, Text, View, type LayoutChangeEvent } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Loading } from "@getpaseo/plugin/client/ui";
import type { EgoInputEvent } from "../shared/contracts";
import type { Size } from "../shared/geometry";
import { FrameImage } from "./frame-image";
import { messages } from "./messages";
import { useViewportGestures } from "./use-viewport-gesture";

export interface ViewportProps {
  frame: { dataBase64: string; mimeType: string; width: number; height: number } | null;
  theme: PluginTheme;
  compact: boolean;
  controlled: boolean;
  resetKey?: string;
  onInput(event: EgoInputEvent): void;
  onSizeChange?(size: Size): void;
}

export function Viewport({
  frame, theme, compact, controlled, resetKey, onInput, onSizeChange,
}: ViewportProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const gestures = useViewportGestures({
    onTap: (x, y) => onInput({ kind: "tap", x, y, clickCount: 1 }),
    onDoubleTap: (x, y) => onInput({ kind: "doubleTap", x, y }),
    onRightClick: (x, y) => onInput({ kind: "rightClick", x, y }),
    onWheel: (deltaX, deltaY, x, y) => onInput({ kind: "wheel", deltaX, deltaY, x, y }),
  }, frame ?? { width: 0, height: 0 }, resetKey);
  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    gestures.onLayout(event);
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) {
      onSizeChange?.({ width, height });
    }
  }, [gestures.onLayout, onSizeChange]);
  const pill = {
    flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12,
    backgroundColor: c.surface2, borderColor: c.border, borderWidth: 1, borderRadius: 22,
  } as const;

  return (
    <View style={{ flex: 1, overflow: "hidden", backgroundColor: c.surface0 }}>
      <View ref={gestures.viewportRef} style={{ flex: 1 }} onLayout={handleLayout}
        accessibilityLabel={t("viewport")} {...gestures.panResponder.panHandlers}>
        {frame ? (
          <FrameImage
            label={t("frame")} dataBase64={frame.dataBase64} mimeType={frame.mimeType}
            zoom={gestures.zoom} theme={theme}
          />
        ) : <Loading />}
      </View>
      <View pointerEvents="box-none" style={{
        position: "absolute", top: compact ? 8 : 12, right: compact ? 8 : 12,
        alignItems: "flex-end", gap: 6,
      }}>
        {!controlled && (
          <View pointerEvents="none" style={[pill, { height: 32 }]}>
            <Icon name="Eye" size={14} color={c.foregroundMuted} />
            <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("readOnly")}</Text>
          </View>
        )}
        {gestures.zoom.scale > 1.05 && (
          <Pressable accessibilityRole="button" accessibilityLabel={t("resetZoom")}
            onPress={gestures.resetZoom} style={[pill, { minHeight: 40 }]}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>
              {gestures.zoom.scale.toFixed(1)}×
            </Text>
            <Icon name="RotateCcw" size={15} color={c.foregroundMuted} />
          </Pressable>
        )}
      </View>
    </View>
  );
}
