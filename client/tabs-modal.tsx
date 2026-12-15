import { Pressable, Text } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import type { EgoTab } from "../shared/contracts";
import { messages } from "./messages";

export interface TabsModalProps {
  visible: boolean;
  disabled: boolean;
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
  disabled,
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
    <Modal
      title={`${t("tabs")} (${tabs.length})`}
      open={visible}
      onOpenChange={(next) => { if (!next) onClose(); }}
    >
      <Modal.Content scrollable={false} contentContainerStyle={{ gap: 10, padding: 14 }}>
        <Pressable disabled={disabled}
          onPress={() => {
            onClose();
            onNewTab();
          }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            alignSelf: "flex-start",
            opacity: disabled ? 0.4 : 1,
            minHeight: 44,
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

        <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: 4 }}>
          {tabs.map((tab) => {
            const active = tab.targetId === activeTargetId;
            return (
              <Pressable
                disabled={disabled}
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
                  minHeight: 44,
                  paddingVertical: 4,
                  borderRadius: 10,
                  backgroundColor: active ? theme.colors.surface2 : undefined,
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
                  disabled={disabled}
                  accessibilityLabel={t("closeTab")}
                  onPress={() => onCloseTab(tab)}
                  style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
                >
                  <Icon name="X" size={15} color={theme.colors.foregroundMuted} />
                </Pressable>
              </Pressable>
            );
          })}
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
}
