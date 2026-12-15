import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { EgoInputEvent } from "../shared/contracts";
import { keyboardTypes, type DrawerState } from "../shared/browser";
import { IconButton } from "./browser-header";
import { messages } from "./messages";

const keys = [
  ["Enter", "enter", "Enter"], ["Backspace", "backspace", "⌫"],
  ["Tab", "tab", "Tab"], ["Escape", "escape", "Esc"],
] as const;

interface DrawerProps {
  theme: PluginTheme;
  state: DrawerState;
  setState: Dispatch<SetStateAction<DrawerState>>;
  disabled: boolean;
  onInput(event: EgoInputEvent): Promise<boolean>;
  onClose(): void;
}

export function KeyboardDrawer({ theme, state, setState, disabled, onInput, onClose }: DrawerProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const input = useRef<TextInput>(null);
  const previousField = useRef(state.field);
  const [sending, setSending] = useState(false);
  const { text, field, masked } = state;
  const canSend = !disabled && !!text && !sending;
  const hint = field?.placeholder || t("typeText");

  useLayoutEffect(() => {
    const fieldChanged = previousField.current !== field;
    previousField.current = field;
    if (fieldChanged && field?.editable && !disabled && !input.current?.isFocused?.()) {
      input.current?.focus();
    }
  }, [field, disabled]);

  async function send() {
    if (!canSend) return;
    setSending(true);
    try {
      if (await onInput({ kind: "insertText", text })) {
        setState(prev => prev.text === text ? { ...prev, text: "" } : prev);
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <View style={{
      paddingHorizontal: 10, paddingTop: 8, gap: 3, backgroundColor: c.surface1,
      borderTopWidth: 1, borderTopColor: c.border,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View style={{
          flexDirection: "row", alignItems: "center", flex: 1, paddingLeft: 12,
          borderRadius: 14, backgroundColor: c.surface2, borderColor: c.border, borderWidth: 1,
        }}>
          <TextInput
            ref={input} autoFocus value={text} placeholder={hint} accessibilityLabel={hint}
            editable={!disabled} placeholderTextColor={c.foregroundMuted}
            onChangeText={value => setState(prev => ({ ...prev, text: value }))}
            onSubmitEditing={send} returnKeyType="send" submitBehavior="submit"
            secureTextEntry={masked} keyboardType={masked ? "default" : keyboardTypes[field?.inputType ?? "text"]}
            autoCapitalize="none" autoCorrect={false} autoComplete="off" spellCheck={false}
            style={{ color: c.foreground, flex: 1, minHeight: 42, fontSize: 16, paddingVertical: 4 }}
          />
          <IconButton theme={theme} icon={masked ? "Eye" : "EyeOff"} size={18}
            label={t(masked ? "showText" : "hideText")}
            onPress={() => setState(prev => ({ ...prev, masked: !prev.masked }))} />
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel={t("send")} onPress={send}
          disabled={!canSend} style={{
            width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center",
            backgroundColor: c.accent, opacity: canSend ? 1 : 0.4,
          }}>
          <Icon name="ArrowUp" color={c.accentForeground} size={22} />
        </Pressable>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        {keys.map(([key, label, short]) => (
          <Pressable key={key} accessibilityRole="button" accessibilityLabel={t(label)}
            disabled={disabled || sending} onPress={() => {
              if (key === "Tab") setState(prev => ({ ...prev, masked: true }));
              void onInput({ kind: "keyPress", key });
            }}
            style={{ height: 40, minWidth: 40, justifyContent: "center" }}>
            <View style={{ backgroundColor: c.surface2, borderRadius: 8, alignItems: "center", padding: 7 }}>
              <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "500" }}>{short}</Text>
            </View>
          </Pressable>
        ))}
        <Pressable accessibilityRole="button" onPress={onClose} style={{
          flexDirection: "row", marginLeft: "auto", height: 40, minWidth: 40, alignItems: "center", gap: 3,
        }}>
          <Text style={{ color: c.foreground, fontSize: 13 }}>{t("closeKeyboard")}</Text>
          <Icon name="ChevronDown" size={16} color={c.foregroundMuted} />
        </Pressable>
      </View>
    </View>
  );
}
