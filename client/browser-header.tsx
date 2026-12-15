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
const MODE_SEGMENTS = [
  { mode: "quickFill", labelKey: "quickFill", icon: "KeyRound" },
  { mode: "liveScreen", labelKey: "liveScreen", icon: "Monitor" },
] as const;

export function BrowserHeader({
  theme, url, title, tabCount, controlled, busy, showModeToggle, mode,
  onModeChange, onBack, onTabs, onDone,
}: HeaderProps) {
  const { t } = useTranslation(messages);
  const colors = theme.colors;
  const host = url ? hostnameFrom(url) : "";
  const isHttps = HTTPS_SCHEME_RE.test(url);
  const primaryLabel = host || title || t("connecting");
  const subtitle = host && title && title !== host ? title : "";

  return (
    <View style={{ backgroundColor: colors.surface1, borderBottomWidth: 1, borderBottomColor: colors.border }}>
      <View style={{
        height: 44, flexDirection: "row", alignItems: "center", paddingLeft: 12, paddingRight: 6, gap: 4,
      }}>
        <View style={{ flex: 1, gap: 1, paddingRight: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            {isHttps && <Icon name="Lock" size={12} color={colors.foregroundMuted} />}
            <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "600", fontSize: 14, flexShrink: 1 }}>
              {primaryLabel}
            </Text>
          </View>
          {!!subtitle && (
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {subtitle}
            </Text>
          )}
        </View>
        <IconButton theme={theme} label={t("spaces")} icon="Layers" size={19} onPress={onBack} />
        <Pressable accessibilityLabel={t("tabs") + " " + tabCount} accessibilityRole="button"
          onPress={onTabs} style={{ width: 38, height: 40, alignItems: "center", justifyContent: "center" }}>
          <View style={{
            borderColor: colors.foreground, borderRadius: 6, borderWidth: 1.5,
            minWidth: 23, height: 23, paddingHorizontal: 2, alignItems: "center", justifyContent: "center",
          }}>
            <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>{tabCount}</Text>
          </View>
        </Pressable>
        {controlled && (
          <Pressable accessibilityRole="button" disabled={busy} onPress={onDone}
            style={{ minWidth: 58, height: 40, justifyContent: "center", opacity: busy ? 0.5 : 1 }}>
            <View style={{
              backgroundColor: colors.accent, alignItems: "center",
              paddingVertical: 7, paddingHorizontal: 12, borderRadius: 20,
            }}>
              <Text style={{ fontSize: 14, color: colors.accentForeground, fontWeight: "600" }}>{t("done")}</Text>
            </View>
          </Pressable>
        )}
      </View>

      {showModeToggle && (
        <View style={{ paddingHorizontal: 12, paddingBottom: 8, paddingTop: 2 }}>
          <View
            accessibilityRole="tablist"
            style={{
              flexDirection: "row", backgroundColor: colors.surface2, borderRadius: 10,
              padding: 3, borderWidth: 1, borderColor: colors.border, gap: 3,
            }}
          >
            {MODE_SEGMENTS.map((segment) => {
              const selected = mode === segment.mode;
              const foreground = selected ? colors.accentForeground : colors.foregroundMuted;
              return (
                <Pressable
                  key={segment.mode}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  onPress={() => onModeChange(segment.mode)}
                  style={{
                    flex: 1, minHeight: 30, borderRadius: 8, flexDirection: "row",
                    alignItems: "center", justifyContent: "center", gap: 6,
                    backgroundColor: selected ? colors.accent : undefined,
                  }}
                >
                  <Icon name={segment.icon} size={14} color={foreground} />
                  <Text style={{ color: foreground, fontSize: 13, fontWeight: "600" }}>
                    {t(segment.labelKey)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}

      {busy && <View style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: 2, backgroundColor: colors.accent }} />}
    </View>
  );
}
