import { useLayoutEffect, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import type { EgoFocusedInput, EgoInputEvent } from "../shared/contracts";
import { applyFocus, hostnameFrom, initialDrawer } from "../shared/browser";
import { IconButton } from "./browser-header";
import { DirectKeyboard } from "./direct-keyboard";
import { messages } from "./messages";

export interface InputBarProps {
  theme: PluginTheme;
  compact: boolean;
  disabled: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  currentUrl: string;
  emulation: "desktop" | "mobile" | null;
  focusedInput: EgoFocusedInput | null;
  focusResetSeq?: number;
  onNavigate(action: "back" | "forward" | "reload"): void;
  onGo(url: string): void;
  onInput(event: EgoInputEvent): Promise<boolean>;
  onToggleEmulation(preset: "desktop" | "mobile"): void;
  onNewTab(): void;
  onResetZoom(): void;
  /** Invalidates any in-flight focus probe when focus-affecting UI opens or closes. */
  onCancelPendingFocus?(): void;
}

export function InputBar({
  theme, compact, disabled, canGoBack, canGoForward, currentUrl, emulation,
  focusedInput, focusResetSeq = 0, onNavigate, onGo, onInput, onToggleEmulation, onNewTab, onResetZoom,
  onCancelPendingFocus,
}: InputBarProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const c = theme.colors;
  const [address, setAddress] = useState<string | null>(null);
  const [drawer, setDrawer] = useState(initialDrawer);
  const [more, setMore] = useState(false);
  const open = drawer.mode !== "closed";
  const closeDrawer = () => {
    onCancelPendingFocus?.();
    setDrawer(initialDrawer);
  };

  useLayoutEffect(() => {
    if (!focusedInput) {
      setDrawer(prev => prev.mode === "auto" ? initialDrawer : { ...prev, field: null, masked: false });
      return;
    }
    if (focusedInput.editable) setAddress(null);
    setDrawer(prev => applyFocus(prev, focusedInput));
  }, [focusedInput]);

  function submitAddress() {
    const url = address?.trim();
    setAddress(null);
    if (url) onGo(url);
  }

  async function copyUrl() {
    try {
      await copyText(currentUrl);
      toast.show(t("copied"), { variant: "success" });
    } catch {
      toast.error(t("copyFailed"));
    }
  }

  const mobile = emulation === "mobile";
  const actions = [
    { icon: mobile ? "Monitor" : "Smartphone", title: t(mobile ? "desktopMode" : "mobileMode"),
      run: () => onToggleEmulation(mobile ? "desktop" : "mobile"), disabled },
    { icon: "Plus", title: t("newTab"), run: onNewTab, disabled },
    { icon: "Copy", title: t("copyUrl"), run: copyUrl, disabled: !currentUrl },
    { icon: "RotateCcw", title: t("resetZoom"), run: onResetZoom, disabled: false },
  ];
  const pill = {
    flex: 1, flexDirection: "row", alignItems: "center", height: 42, borderRadius: 12,
    backgroundColor: c.surface2, borderWidth: 1, borderColor: c.border,
  } as const;

  return (
    <View style={{ flexShrink: 0 }}>
      {open && address === null ? (
        <DirectKeyboard theme={theme} state={drawer} setState={setDrawer}
          disabled={disabled} resetSeq={focusResetSeq} onInput={onInput} onClose={closeDrawer} />
      ) : (
        <View style={{
          height: 52, paddingHorizontal: compact ? 6 : 14, gap: compact ? 2 : 8,
          backgroundColor: c.surface1, borderTopWidth: 1, borderTopColor: c.border,
          flexDirection: "row", alignItems: "center",
        }}>
          {address !== null ? (
            <>
              <TextInput autoFocus selectTextOnFocus value={address} onChangeText={setAddress}
                onSubmitEditing={submitAddress} autoCapitalize="none" autoCorrect={false}
                keyboardType="url" returnKeyType="go" placeholder={t("addressPlaceholder")}
                placeholderTextColor={c.foregroundMuted} accessibilityLabel={t("addressPlaceholder")}
                style={[pill, { borderColor: c.accent, paddingHorizontal: 12, color: c.foreground, fontSize: 16 }]} />
              <Pressable accessibilityRole="button" onPress={submitAddress}
                style={{ minWidth: 44, minHeight: 40, alignItems: "center", justifyContent: "center" }}>
                <Text style={{ color: c.accent, fontWeight: "600" }}>{t("go")}</Text>
              </Pressable>
              <IconButton theme={theme} label={t("cancel")} icon="X" onPress={() => setAddress(null)} />
            </>
          ) : (
            <>
              <IconButton theme={theme} label={t("back")} icon="ChevronLeft" size={23}
                disabled={disabled || !canGoBack} onPress={() => onNavigate("back")} />
              <IconButton theme={theme} label={t("forward")} icon="ChevronRight" size={23}
                disabled={disabled || !canGoForward} onPress={() => onNavigate("forward")} />
              <View style={pill}>
                <Pressable accessibilityRole="button" accessibilityLabel={t("addressPlaceholder")}
                  disabled={disabled} onPress={() => {
                    closeDrawer();
                    onCancelPendingFocus?.();
                    setAddress(currentUrl);
                  }}
                  style={{
                    flex: 1, height: 40, flexDirection: "row", gap: 5, alignItems: "center",
                    justifyContent: "center", paddingLeft: 10,
                  }}>
                  {/^https:\/\//i.test(currentUrl) && <Icon name="Lock" size={12} color={c.foregroundMuted} />}
                  <Text numberOfLines={1} style={{
                    color: currentUrl ? c.foreground : c.foregroundMuted, flexShrink: 1, fontSize: 14,
                  }}>
                    {hostnameFrom(currentUrl) || t("addressPlaceholder")}
                  </Text>
                </Pressable>
                <IconButton theme={theme} label={t("reload")} icon="RotateCw" size={16}
                  disabled={disabled} onPress={() => onNavigate("reload")} />
              </View>
              <IconButton theme={theme} label={t("keyboard")} icon="Keyboard" selected={open}
                disabled={disabled} onPress={() => {
                  onCancelPendingFocus?.();
                  setDrawer(prev => ({ ...prev, mode: "manual", masked: prev.field?.inputType === "password" }));
                }} />
              <IconButton theme={theme} label={t("more")} icon="MoreHorizontal" onPress={() => setMore(true)} />
            </>
          )}
        </View>
      )}
      <Modal title={t("more")} open={more} onOpenChange={setMore}>
        <Modal.Content contentContainerStyle={{ gap: 0, padding: 16 }}>
          {actions.map(({ icon, title, run, disabled }, index) => (
            <Pressable key={title} accessibilityRole="button" disabled={disabled}
              onPress={() => { setMore(false); void run(); }}
              style={({ pressed }) => ({
                minHeight: 50, flexDirection: "row", alignItems: "center", gap: 14,
                borderTopWidth: index ? 1 : 0, borderColor: c.border, paddingHorizontal: 8,
                opacity: disabled ? 0.4 : pressed ? 0.6 : 1,
              })}>
              <Icon name={icon} size={20} color={c.foreground} />
              <Text style={{ color: c.foreground, fontSize: 16 }}>{title}</Text>
            </Pressable>
          ))}
        </Modal.Content>
      </Modal>
    </View>
  );
}
