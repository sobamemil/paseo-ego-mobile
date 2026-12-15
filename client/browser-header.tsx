import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { hostnameFrom } from "../shared/browser";
import type { HybridViewMode } from "../shared/hybrid";
import { messages } from "./messages";

interface ButtonProps {
  theme: PluginTheme;
  icon: string;
  label: string;
  disabled?: boolean;
  selected?: boolean;
  size?: number;
  onPress(): void;
}

export function IconButton({ theme, icon, label, disabled, selected, size = 21, onPress }: ButtonProps) {
  const colors = theme.colors;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
      accessibilityState={{ disabled, selected }} onPress={onPress}
      style={({ pressed }) => ({
        width: 40, height: 40, alignItems: "center", justifyContent: "center",
        borderRadius: 12, backgroundColor: selected ? colors.accent : undefined,
        opacity: disabled ? 0.32 : pressed ? 0.55 : 1,
      })}>
      <Icon name={icon} size={size} color={selected ? colors.accentForeground : colors.foreground} />
    </Pressable>
  );
}

interface HeaderProps {
  theme: PluginTheme;
  url: string;
  title: string;
  tabCount: number;
  controlled: boolean;
  busy: boolean;
  showModeToggle: boolean;
  mode: HybridViewMode;
  onModeChange(mode: HybridViewMode): void;
  onBack(): void;
  onTabs(): void;
  onDone(): void;
}

const HTTPS_SCHEME_RE = /^https:\/\//i;
const ACTION_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 4 } as const;

export function BrowserHeader({
  theme, url, title, tabCount, controlled, busy, showModeToggle, mode,
  onModeChange, onBack, onTabs, onDone,
}: HeaderProps) {
  const { t } = useTranslation(messages);
  const colors = theme.colors;
  const host = url ? hostnameFrom(url) : "";
  const isHttps = HTTPS_SCHEME_RE.test(url);
  const primaryLabel = host || title || t("connecting");
  const isQuickFill = mode === "quickFill";

  return (
    <View style={{
      minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between",
      paddingVertical: 4, paddingHorizontal: 8, gap: 6, backgroundColor: colors.surface1,
      borderBottomWidth: 1, borderBottomColor: colors.border, position: "relative",
    }}>
      <View style={{
        flex: isQuickFill ? 1 : undefined, minWidth: 0,
        flexDirection: "row", alignItems: "center", gap: 4,
      }}>
        <IconButton theme={theme} label={t("spaces")} icon="Layers" size={18} disabled={busy} onPress={onBack} />
        {isQuickFill ? (
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name={isHttps ? "Lock" : "Globe"} size={13}
              color={isHttps ? colors.statusSuccess : colors.foregroundMuted} />
            <Text numberOfLines={1} style={{
              color: colors.foreground, fontWeight: "600", fontSize: 13, flexShrink: 1,
            }}>
              {primaryLabel}
            </Text>
          </View>
        ) : (
          <Pressable accessibilityLabel={t("tabs") + " " + tabCount} accessibilityRole="button"
            onPress={onTabs}
            style={({ pressed }) => ({
              width: 36, height: 36, alignItems: "center", justifyContent: "center",
              opacity: pressed ? 0.55 : 1,
            })}>
            <View style={{
              borderColor: colors.foreground, borderRadius: 6, borderWidth: 1.5,
              minWidth: 22, height: 22, paddingHorizontal: 3, alignItems: "center", justifyContent: "center",
            }}>
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>{tabCount}</Text>
            </View>
          </Pressable>
        )}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
        {(isQuickFill || showModeToggle) && (
          <Pressable accessibilityRole="button" hitSlop={ACTION_HIT_SLOP}
            onPress={() => onModeChange(isQuickFill ? "liveScreen" : "quickFill")}
            style={({ pressed }) => ({
              minHeight: 32, paddingVertical: 5, paddingHorizontal: 10, borderRadius: 16,
              flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 1,
              backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border,
              opacity: pressed ? 0.6 : 1,
            })}>
            <Icon name={isQuickFill ? "Monitor" : "KeyRound"} size={13} color={colors.foreground} />
            <Text numberOfLines={1} style={{
              color: colors.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1,
            }}>
              {t(isQuickFill ? "liveScreen" : "quickFill")}
            </Text>
          </Pressable>
        )}

        {controlled && (
          <Pressable accessibilityRole="button" disabled={busy} hitSlop={ACTION_HIT_SLOP} onPress={onDone}
            style={({ pressed }) => ({
              minHeight: 32, paddingVertical: 5, paddingHorizontal: 12, borderRadius: 16,
              backgroundColor: colors.accent, alignItems: "center", justifyContent: "center",
              flexShrink: 1, opacity: busy ? 0.5 : pressed ? 0.75 : 1,
            })}>
            <Text numberOfLines={1} style={{
              fontSize: 13, color: colors.accentForeground, fontWeight: "600", flexShrink: 1,
            }}>
              {t("done")}
            </Text>
          </Pressable>
        )}
      </View>

      {busy && <View style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: 2, backgroundColor: colors.accent }} />}
    </View>
  );
}
