import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { EgoTab } from "../shared/contracts";
import { messages } from "./messages";

export interface TabsModalProps {
  visible: boolean;
  theme: PluginTheme;
  tabs: EgoTab[];
  activeTargetId: string | null;
  onClose(): void;
  onSelect(tab: EgoTab): void;
  onCloseTab(tab: EgoTab): void;
  onNewTab(): void;
}

export function TabsModal({
  visible,
  theme,
  tabs,
  activeTargetId,
  onClose,
  onSelect,
  onCloseTab,
  onNewTab,
}: TabsModalProps) {
  const { t } = useTranslation(messages);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable
        onPress={onClose}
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
            maxHeight: "70%",
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600" }}>
              {t("tabs")} ({tabs.length})
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                onPress={() => {
                  onClose();
                  onNewTab();
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 8,
                  backgroundColor: theme.colors.accent,
                }}
              >
                <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
                <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
                  {t("newTab")}
                </Text>
              </Pressable>
              <Pressable accessibilityLabel={t("cancel")} onPress={onClose} style={{ padding: 4 }}>
                <Icon name="X" size={18} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          </View>

          <ScrollView style={{ flexGrow: 0 }}>
            {tabs.map((tab) => {
              const active = tab.targetId === activeTargetId;
              return (
                <Pressable
                  key={tab.targetId}
                  onPress={() => {
                    onClose();
                    onSelect(tab);
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 10,
                    paddingVertical: 10,
                    borderRadius: 10,
                    backgroundColor: active ? theme.colors.surface2 : "transparent",
                  }}
                >
                  <Icon
                    name="Globe"
                    size={15}
                    color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: 14,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {tab.title || tab.url || t("tabs")}
                  </Text>
                  <Pressable
                    accessibilityLabel={t("closeTab")}
                    onPress={() => onCloseTab(tab)}
                    style={{ padding: 4 }}
                  >
                    <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
                  </Pressable>
                </Pressable>
              );
            })}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
