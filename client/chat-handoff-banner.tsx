import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useSubscription, useTranslation, type PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { egoSummarySubscription, type EgoSummaryEvent } from "../shared/contracts";
import { selectBannerSpace } from "../shared/browser";
import { messages } from "./messages";

export function ChatHandoffBanner({ agentId, theme, openScreen }: PluginChatFooterItemProps) {
  const { t } = useTranslation(messages);
  const [summary, setSummary] = useState<EgoSummaryEvent | null>(null);
  const subscription = useSubscription(egoSummarySubscription, {}, setSummary);
  const space = selectBannerSpace(summary, agentId);
  if (!space || subscription.status !== "live") return null;

  const c = theme.colors;
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", gap: 10, margin: 8, padding: 10, paddingLeft: 14,
      borderRadius: 12, backgroundColor: c.surface1, borderColor: c.statusWarning, borderWidth: 1,
    }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c.statusWarning }} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 15, fontWeight: "700" }}>
          {space.name || t("title")}
        </Text>
        <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 13 }}>{t("waiting")}</Text>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={t("openSpace") + " " + space.name}
        onPress={() => openScreen({ screenId: "browser", params: { spaceId: String(space.id) } })}
        style={{
          minHeight: 40, paddingHorizontal: 18, borderRadius: 20,
          backgroundColor: c.accent, justifyContent: "center",
        }}>
        <Text style={{ color: c.accentForeground, fontSize: 14, fontWeight: "600" }}>{t("open")}</Text>
      </Pressable>
    </View>
  );
}
