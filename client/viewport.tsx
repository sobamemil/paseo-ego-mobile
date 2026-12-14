import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { FrameImage } from "./frame-image";
import { useViewportGestures } from "./use-viewport-gesture";
import type { EgoInputEvent } from "../shared/contracts";

export interface ViewportProps {
  frame: { dataBase64: string; mimeType: string; width: number; height: number } | null;
  theme: PluginTheme;
  compact: boolean;
  controlled: boolean;
  onInput(event: EgoInputEvent): void;
}

/**
 * The live browser surface: latest frame plus a gesture layer that turns
 * taps, double taps, long-press right clicks, and drags into CDP input events.
 */
export function Viewport({ frame, theme, compact, controlled, onInput }: ViewportProps) {
  const [size, setSize] = useState({ width: 0, height: 0 });

  const onTap = useCallback((x: number, y: number) => {
    onInput({ kind: "tap", x, y, clickCount: 1 });
  }, [onInput]);
  const onDoubleTap = useCallback((x: number, y: number) => {
    onInput({ kind: "doubleTap", x, y });
  }, [onInput]);
  const onRightClick = useCallback((x: number, y: number) => {
    onInput({ kind: "rightClick", x, y });
  }, [onInput]);
  const onWheel = useCallback((deltaX: number, deltaY: number) => {
    onInput({ kind: "wheel", deltaX, deltaY });
  }, [onInput]);

  const gestures = useViewportGestures({ onTap, onDoubleTap, onRightClick, onWheel });
  const onLayout = useCallback((event: { nativeEvent: { layout: { width: number; height: number } } }) => {
    gestures.onLayout(event);
    setSize({
      width: event.nativeEvent.layout.width,
      height: event.nativeEvent.layout.height,
    });
  }, [gestures]);

  const pressHandlers = useMemo(
    () => ({
      onStartShouldSetResponder: () => true,
      onResponderGrant: (event: { nativeEvent: { locationX: number; locationY: number } }) => {
        void event;
      },
    }),
    [],
  );
  void pressHandlers;

  const containerStyle = useMemo(() => ({
    flex: 1,
    backgroundColor: theme.colors.surface0,
    overflow: "hidden" as const,
  }), [theme]);

  return (
    <View
      style={containerStyle}
      onLayout={onLayout}
      {...gestures.panResponder.panHandlers}
      accessibilityLabel="Browser viewport"
    >
      {frame ? (
        <FrameImage
          dataBase64={frame.dataBase64}
          mimeType={frame.mimeType}
          width={size.width}
          height={size.height}
          theme={theme}
          compact={compact}
        />
      ) : (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: theme.colors.foregroundMuted }}>
            {controlled ? "…" : ""}
          </Text>
        </View>
      )}
      {!controlled ? (
        <View
          style={{
            position: "absolute",
            top: compact ? 6 : 10,
            right: compact ? 6 : 10,
            backgroundColor: theme.colors.surface2,
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 8,
            padding: compact ? 4 : 6,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Icon name="Hand" size={14} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            read only
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** Small icon-only toolbar button used by the browser screen. */
export function ViewportButton({
  icon,
  label,
  theme,
  compact,
  onPress,
  disabled,
}: {
  icon: string;
  label: string;
  theme: PluginTheme;
  compact: boolean;
  onPress(): void;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        padding: compact ? 6 : 8,
        opacity: disabled ? 0.4 : 1,
      }}
    >
      <Icon name={icon} size={compact ? 18 : 20} color={theme.colors.foreground} />
    </Pressable>
  );
}