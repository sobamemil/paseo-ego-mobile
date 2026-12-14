import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useSubscription,
  useTranslation,
  type PluginChatFooterItemProps,
} from "@getpaseo/plugin/client";
import { egoSummarySubscription, type EgoSummaryEvent } from "../shared/contracts";
import { messages } from "./messages";

/**
 * Compact one-row banner shown above the composer whenever an agent has
 * handed a browser space off to the user. Invisible during normal chat.
 */
export function ChatHandoffBanner({ theme, openScreen }: PluginChatFooterItemProps) {
  const { t } = useTranslation(messages);
  const [summary, setSummary] = useState<EgoSummaryEvent | null>(null);
  useSubscription(egoSummarySubscription, {}, setSummary);

  const first = summary?.waitingSpaces[0];

  const styles = useMemo(() => ({
    banner: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      paddingHorizontal: 12,
      paddingVertical: 8,
      backgroundColor: theme.colors.surface1,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    dot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      backgroundColor: theme.colors.statusWarning,
    },
    name: { color: theme.colors.foreground, fontSize: 13, fontWeight: "600" as const },
    label: { color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 },
    button: {
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: theme.colors.accent,
    },
  }), [theme]);

  if (!summary || summary.waitingSpaces.length === 0 || !first) return null;

  return (
    <View style={styles.banner}>
      <View style={styles.dot} />
      <Text style={styles.name} numberOfLines={1}>
        {first.name}
      </Text>
      <Text style={styles.label} numberOfLines={1}>
        {t("waiting")}
      </Text>
      <Pressable
        accessibilityLabel={t("open")}
        onPress={() => openScreen({ screenId: "browser", params: { spaceId: String(first.id) } })}
        style={styles.button}
      >
        <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
          {t("open")}
        </Text>
      </Pressable>
    </View>
  );
}