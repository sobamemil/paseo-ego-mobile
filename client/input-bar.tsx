import { useCallback, useMemo, useState } from "react";
import { Modal, Pressable, Text, TextInput, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { EgoInputEvent } from "../shared/contracts";
import { messages } from "./messages";

export interface InputBarProps {
  theme: PluginTheme;
  compact: boolean;
  disabled: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  currentUrl: string;
  emulation: "desktop" | "mobile" | null;
  onNavigate(action: "back" | "forward" | "reload"): void;
  onGo(url: string): void;
  onInput(event: EgoInputEvent): void;
  onToggleEmulation(preset: "desktop" | "mobile"): void;
  onNewTab(): void;
  onResetZoom(): void;
}

const QUICK_KEYS = [
  { key: "Enter", labelKey: "enter" as const, short: "Enter" },
  { key: "Backspace", labelKey: "backspace" as const, short: "⌫" },
  { key: "Tab", labelKey: "tab" as const, short: "Tab" },
  { key: "Escape", labelKey: "escape" as const, short: "Esc" },
];

function hostnameFrom(raw: string): string {
  if (!raw) return "";
  try {
    return new URL(raw).hostname || raw;
  } catch {
    return raw;
  }
}

/**
 * Sleek 50px Safari-style bottom dock with on-demand keyboard drawer,
 * inline URL editor, and a More actions modal.
 */
export function InputBar({
  theme,
  compact,
  disabled,
  canGoBack,
  canGoForward,
  currentUrl,
  emulation,
  onNavigate,
  onGo,
  onInput,
  onToggleEmulation,
  onNewTab,
  onResetZoom,
}: InputBarProps) {
  const { t } = useTranslation(messages);
  const [editingUrl, setEditingUrl] = useState(false);
  const [address, setAddress] = useState("");
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [text, setText] = useState("");
  const [masked, setMasked] = useState(false);

  const startUrlEdit = useCallback(() => {
    setAddress(currentUrl);
    setEditingUrl(true);
  }, [currentUrl]);

  const submitAddress = useCallback(() => {
    const value = address.trim();
    setEditingUrl(false);
    if (value) onGo(value);
  }, [address, onGo]);

  const insertText = useCallback(() => {
    if (!text) return;
    onInput({ kind: "insertText", text });
    setText("");
  }, [text, onInput]);

  const styles = useMemo(() => ({
    dock: {
      height: 50,
      flexShrink: 0,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: compact ? 6 : 8,
      paddingHorizontal: compact ? 8 : 12,
      backgroundColor: theme.colors.surface1,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    iconBtn: {
      width: 34,
      height: 34,
      borderRadius: 8,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    urlPill: {
      flex: 1,
      height: 34,
      borderRadius: 10,
      paddingHorizontal: 10,
      backgroundColor: theme.colors.surface0,
      borderWidth: 1,
      borderColor: theme.colors.border,
      justifyContent: "center" as const,
    },
    urlInput: {
      flex: 1,
      height: 34,
      borderRadius: 10,
      paddingHorizontal: 10,
      color: theme.colors.foreground,
      backgroundColor: theme.colors.surface0,
      borderWidth: 1,
      borderColor: theme.colors.accent,
      fontSize: 13,
    },
    drawer: {
      paddingHorizontal: 10,
      paddingVertical: 8,
      gap: 6,
      backgroundColor: theme.colors.surface1,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    drawerRow: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
    },
    keyPill: {
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 7,
      backgroundColor: theme.colors.surface2,
    },
    accentBtn: {
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 8,
      backgroundColor: theme.colors.accent,
    },
  }), [theme, compact]);

  const hostLabel = hostnameFrom(currentUrl) || t("addressPlaceholder");

  return (
    <View style={{ flexShrink: 0 }}>
      {keyboardOpen ? (
        <View style={styles.drawer}>
          <View style={styles.drawerRow}>
            <TextInput
              style={styles.urlInput}
              value={text}
              onChangeText={setText}
              onSubmitEditing={insertText}
              placeholder={t("typeText")}
              placeholderTextColor={theme.colors.foregroundMuted}
              secureTextEntry={masked}
              editable={!disabled}
              accessibilityLabel={t("typeText")}
              autoFocus
            />
            <Pressable
              accessibilityLabel={t("typeText")}
              onPress={() => setMasked((v) => !v)}
              style={[styles.iconBtn, { backgroundColor: theme.colors.surface2 }]}
            >
              <Icon name={masked ? "EyeOff" : "Eye"} size={16} color={theme.colors.foreground} />
            </Pressable>
            <Pressable
              accessibilityLabel={t("send")}
              disabled={disabled || !text}
              onPress={insertText}
              style={[styles.accentBtn, { opacity: disabled || !text ? 0.4 : 1 }]}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
                {t("send")}
              </Text>
            </Pressable>
          </View>
          <View style={styles.drawerRow}>
            {QUICK_KEYS.map((item) => (
              <Pressable
                key={item.key}
                accessibilityLabel={t(item.labelKey)}
                disabled={disabled}
                onPress={() => onInput({ kind: "keyPress", key: item.key })}
                style={[styles.keyPill, { opacity: disabled ? 0.4 : 1 }]}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{item.short}</Text>
              </Pressable>
            ))}
          </View>
        </View>
      ) : null}

      {editingUrl ? (
        <View style={styles.dock}>
          <TextInput
            style={styles.urlInput}
            value={address}
            onChangeText={setAddress}
            onSubmitEditing={submitAddress}
            placeholder={t("addressPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="go"
            autoFocus
            accessibilityLabel={t("addressPlaceholder")}
          />
          <Pressable accessibilityLabel={t("go")} onPress={submitAddress} style={styles.accentBtn}>
            <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
              {t("go")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityLabel={t("cancel")}
            onPress={() => setEditingUrl(false)}
            style={[styles.iconBtn, { backgroundColor: theme.colors.surface2 }]}
          >
            <Icon name="X" size={16} color={theme.colors.foreground} />
          </Pressable>
        </View>
      ) : (
        <View style={styles.dock}>
          <Pressable
            accessibilityLabel={t("back")}
            disabled={disabled || !canGoBack}
            onPress={() => onNavigate("back")}
            style={[styles.iconBtn, { opacity: canGoBack && !disabled ? 1 : 0.35 }]}
          >
            <Icon name="ArrowLeft" size={18} color={theme.colors.foreground} />
          </Pressable>
          <Pressable
            accessibilityLabel={t("forward")}
            disabled={disabled || !canGoForward}
            onPress={() => onNavigate("forward")}
            style={[styles.iconBtn, { opacity: canGoForward && !disabled ? 1 : 0.35 }]}
          >
            <Icon name="ArrowRight" size={18} color={theme.colors.foreground} />
          </Pressable>
          <Pressable
            accessibilityLabel={t("addressPlaceholder")}
            disabled={disabled}
            onPress={startUrlEdit}
            style={styles.urlPill}
          >
            <Text
              numberOfLines={1}
              style={{
                color: currentUrl ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 13,
              }}
            >
              {hostLabel}
            </Text>
          </Pressable>
          <Pressable
            accessibilityLabel={t("reload")}
            disabled={disabled}
            onPress={() => onNavigate("reload")}
            style={[styles.iconBtn, { opacity: disabled ? 0.35 : 1 }]}
          >
            <Icon name="RotateCw" size={17} color={theme.colors.foreground} />
          </Pressable>
          <Pressable
            accessibilityLabel={t("keyboard")}
            disabled={disabled}
            onPress={() => setKeyboardOpen((v) => !v)}
            style={[
              styles.iconBtn,
              {
                opacity: disabled ? 0.35 : 1,
                backgroundColor: keyboardOpen ? theme.colors.accent : "transparent",
              },
            ]}
          >
            <Icon
              name="Keyboard"
              size={18}
              color={keyboardOpen ? theme.colors.accentForeground : theme.colors.foreground}
            />
          </Pressable>
          <Pressable
            accessibilityLabel={t("more")}
            onPress={() => setMoreOpen(true)}
            style={styles.iconBtn}
          >
            <Icon name="MoreHorizontal" size={18} color={theme.colors.foreground} />
          </Pressable>
        </View>
      )}

      <Modal visible={moreOpen} transparent animationType="fade" onRequestClose={() => setMoreOpen(false)}>
        <Pressable
          onPress={() => setMoreOpen(false)}
          style={{
            flex: 1,
            backgroundColor: "rgba(0,0,0,0.45)",
            justifyContent: "flex-end",
            padding: 12,
          }}
        >
          <Pressable
            onPress={() => {}}
            style={{
              backgroundColor: theme.colors.surface1,
              borderRadius: 14,
              borderWidth: 1,
              borderColor: theme.colors.border,
              padding: 12,
              gap: 8,
            }}
          >
            <Pressable
              onPress={() => {
                setMoreOpen(false);
                onToggleEmulation(emulation === "mobile" ? "desktop" : "mobile");
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 }}
            >
              <Icon name={emulation === "mobile" ? "Monitor" : "Smartphone"} size={18} color={theme.colors.foreground} />
              <Text style={{ color: theme.colors.foreground, fontSize: 15 }}>
                {t(emulation === "mobile" ? "desktopMode" : "mobileMode")}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setMoreOpen(false);
                onNewTab();
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 }}
            >
              <Icon name="Plus" size={18} color={theme.colors.foreground} />
              <Text style={{ color: theme.colors.foreground, fontSize: 15 }}>{t("newTab")}</Text>
            </Pressable>
            <Pressable
              onPress={() => {
                setMoreOpen(false);
                onResetZoom();
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 }}
            >
              <Icon name="RotateCcw" size={18} color={theme.colors.foreground} />
              <Text style={{ color: theme.colors.foreground, fontSize: 15 }}>{t("resetZoom")}</Text>
            </Pressable>
            <View style={{ height: 1, backgroundColor: theme.colors.border, marginVertical: 2 }} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("keys")}</Text>
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              {QUICK_KEYS.map((item) => (
                <Pressable
                  key={item.key}
                  disabled={disabled}
                  onPress={() => {
                    onInput({ kind: "keyPress", key: item.key });
                    setMoreOpen(false);
                  }}
                  style={[styles.keyPill, { opacity: disabled ? 0.4 : 1 }]}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{t(item.labelKey)}</Text>
                </Pressable>
              ))}
            </View>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}
