import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { EgoInputEvent } from "../shared/contracts";

export interface InputBarProps {
  theme: PluginTheme;
  compact: boolean;
  disabled: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  onNavigate(action: "back" | "forward" | "reload"): void;
  onGo(url: string): void;
  onInput(event: EgoInputEvent): void;
  onToggleEmulation(preset: "desktop" | "mobile"): void;
  emulation: "desktop" | "mobile" | null;
}

const QUICK_KEYS = ["Enter", "Tab", "Backspace", "Escape", "ArrowUp", "ArrowDown"] as const;

/**
 * Bottom control bar: address field, history navigation, text insertion,
 * quick keys, and the desktop/mobile emulation toggle.
 */
export function InputBar({
  theme,
  compact,
  disabled,
  canGoBack,
  canGoForward,
  onNavigate,
  onGo,
  onInput,
  onToggleEmulation,
  emulation,
}: InputBarProps) {
  const [address, setAddress] = useState("");
  const [text, setText] = useState("");
  const [masked, setMasked] = useState(false);

  const submitAddress = useCallback(() => {
    const value = address.trim();
    if (!value) return;
    onGo(value);
  }, [address, onGo]);

  const insertText = useCallback(() => {
    const value = text;
    if (!value) return;
    onInput({ kind: "insertText", text: value });
    setText("");
  }, [text, onInput]);

  const styles = useMemo(() => ({
    bar: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: compact ? 4 : 6,
      paddingHorizontal: compact ? 6 : 10,
      paddingVertical: compact ? 4 : 6,
      backgroundColor: theme.colors.surface1,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    row: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: compact ? 4 : 6,
      paddingHorizontal: compact ? 6 : 10,
      paddingVertical: compact ? 3 : 5,
      backgroundColor: theme.colors.surface1,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    field: {
      flex: 1,
      color: theme.colors.foreground,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: compact ? 4 : 6,
      fontSize: compact ? 13 : 14,
      backgroundColor: theme.colors.surface0,
    },
    button: {
      padding: compact ? 5 : 7,
      borderRadius: 8,
      backgroundColor: theme.colors.surface2,
    },
    key: {
      paddingHorizontal: compact ? 6 : 8,
      paddingVertical: compact ? 3 : 5,
      borderRadius: 6,
      backgroundColor: theme.colors.surface2,
    },
    keyText: { color: theme.colors.foregroundMuted, fontSize: 11 },
    activeKey: { backgroundColor: theme.colors.accent },
    activeKeyText: { color: theme.colors.accentForeground, fontSize: 11 },
  }), [theme, compact]);

  return (
    <View>
      <View style={styles.bar}>
        <Pressable
          accessibilityLabel="Back"
          disabled={disabled || !canGoBack}
          onPress={() => onNavigate("back")}
          style={[styles.button, { opacity: canGoBack && !disabled ? 1 : 0.4 }]}
        >
          <Icon name="ArrowLeft" size={compact ? 16 : 18} color={theme.colors.foreground} />
        </Pressable>
        <Pressable
          accessibilityLabel="Forward"
          disabled={disabled || !canGoForward}
          onPress={() => onNavigate("forward")}
          style={[styles.button, { opacity: canGoForward && !disabled ? 1 : 0.4 }]}
        >
          <Icon name="ArrowRight" size={compact ? 16 : 18} color={theme.colors.foreground} />
        </Pressable>
        <Pressable
          accessibilityLabel="Reload"
          disabled={disabled}
          onPress={() => onNavigate("reload")}
          style={[styles.button, { opacity: disabled ? 0.4 : 1 }]}
        >
          <Icon name="RotateCw" size={compact ? 16 : 18} color={theme.colors.foreground} />
        </Pressable>
        <TextInput
          style={styles.field}
          value={address}
          onChangeText={setAddress}
          onSubmitEditing={submitAddress}
          placeholder="Address or search"
          placeholderTextColor={theme.colors.foregroundMuted}
          editable={!disabled}
          accessibilityLabel="Address or search"
        />
        <Pressable
          accessibilityLabel="Go"
          disabled={disabled}
          onPress={submitAddress}
          style={[styles.button, { opacity: disabled ? 0.4 : 1 }]}
        >
          <Icon name="Globe" size={compact ? 16 : 18} color={theme.colors.foreground} />
        </Pressable>
        <Pressable
          accessibilityLabel={emulation === "mobile" ? "Desktop site" : "Mobile site"}
          disabled={disabled}
          onPress={() => onToggleEmulation(emulation === "mobile" ? "desktop" : "mobile")}
          style={[
            styles.button,
            emulation === "mobile" ? styles.activeKey : null,
            { opacity: disabled ? 0.4 : 1 },
          ]}
        >
          <Icon
            name={emulation === "mobile" ? "Smartphone" : "Monitor"}
            size={compact ? 16 : 18}
            color={emulation === "mobile" ? theme.colors.accentForeground : theme.colors.foreground}
          />
        </Pressable>
      </View>
      <View style={styles.row}>
        <TextInput
          style={[styles.field, { flex: 1 }]}
          value={text}
          onChangeText={setText}
          placeholder={masked ? "Type password" : "Type text"}
          placeholderTextColor={theme.colors.foregroundMuted}
          editable={!disabled}
          secureTextEntry={masked}
          autoCapitalize={masked ? "none" : "sentences"}
          autoCorrect={!masked}
          accessibilityLabel={masked ? "Type password" : "Type text"}
        />
        <Pressable
          accessibilityLabel={masked ? "Show typed text" : "Mask typed text"}
          disabled={disabled}
          onPress={() => setMasked((current) => !current)}
          style={[
            styles.button,
            masked ? styles.activeKey : null,
            { opacity: disabled ? 0.4 : 1 },
          ]}
        >
          <Icon
            name={masked ? "EyeOff" : "Eye"}
            size={compact ? 16 : 18}
            color={masked ? theme.colors.accentForeground : theme.colors.foreground}
          />
        </Pressable>
        <Pressable
          accessibilityLabel="Insert"
          disabled={disabled || !text}
          onPress={insertText}
          style={[styles.button, { opacity: disabled || !text ? 0.4 : 1 }]}
        >
          <Icon name="Send" size={compact ? 16 : 18} color={theme.colors.foreground} />
        </Pressable>
      </View>
      <View style={[styles.row, { flexWrap: "wrap" }]}>
        {QUICK_KEYS.map((key) => (
          <Pressable
            key={key}
            accessibilityLabel={"Press " + key}
            disabled={disabled}
            onPress={() => onInput({ kind: "keyPress", key })}
            style={[styles.key, { opacity: disabled ? 0.4 : 1 }]}
          >
            <Text style={styles.keyText}>{key}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}