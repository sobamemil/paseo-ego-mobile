import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { hostnameFrom } from "../shared/browser";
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
  const c = theme.colors;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
      accessibilityState={{ disabled, selected }} onPress={onPress}
      style={({ pressed }) => ({
        width: 40, height: 40, alignItems: "center", justifyContent: "center",
        borderRadius: 12, backgroundColor: selected ? c.accent : undefined,
        opacity: disabled ? 0.32 : pressed ? 0.55 : 1,
      })}>
      <Icon name={icon} size={size} color={selected ? c.accentForeground : c.foreground} />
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
  onBack(): void;
  onTabs(): void;
  onDone(): void;
}

export function BrowserHeader({
  theme, url, title, tabCount, controlled, busy, onBack, onTabs, onDone,
}: HeaderProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  return (
    <View style={{
      height: 44, flexDirection: "row", alignItems: "center", paddingHorizontal: 6, gap: 4,
      backgroundColor: c.surface1, borderBottomWidth: 1, borderBottomColor: c.border,
    }}>
      <View style={{ width: controlled ? 108 : 40 }}>
        <IconButton theme={theme} label={t("spaces")} icon="ChevronLeft" size={24} onPress={onBack} />
      </View>
      <View style={{ flex: 1, alignItems: "stretch", gap: 1 }}>
        <Text numberOfLines={1} style={{ color: c.foreground, fontWeight: "600", fontSize: 15, textAlign: "center" }}>
          {title || t("title")}
        </Text>
        {!!url && (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4 }}>
            {/^https:\/\//i.test(url) && <Icon name="Lock" size={10} color={c.foregroundMuted} />}
            <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 11, flexShrink: 1 }}>
              {hostnameFrom(url)}
            </Text>
          </View>
        )}
      </View>
      <Pressable accessibilityLabel={t("tabs") + " " + tabCount} accessibilityRole="button"
        onPress={onTabs} style={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}>
        <View style={{
          borderColor: c.foreground, borderRadius: 6, borderWidth: 1.5,
          minWidth: 23, height: 23, paddingHorizontal: 2, alignItems: "center", justifyContent: "center",
        }}>
          <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "700" }}>{tabCount}</Text>
        </View>
      </Pressable>
      {controlled && (
        <Pressable accessibilityRole="button" disabled={busy} onPress={onDone}
          style={{ width: 64, height: 40, justifyContent: "center", opacity: busy ? 0.5 : 1 }}>
          <View style={{ backgroundColor: c.accent, alignItems: "center", paddingVertical: 7, borderRadius: 20 }}>
            <Text style={{ fontSize: 14, color: c.accentForeground, fontWeight: "600" }}>{t("done")}</Text>
          </View>
        </Pressable>
      )}
      {busy && <View style={{ position: "absolute", bottom: 0, left: 0, right: 0, height: 2, backgroundColor: c.accent }} />}
    </View>
  );
}
