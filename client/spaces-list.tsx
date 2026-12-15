import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { EgoTaskSpace } from "../shared/contracts";
import { IconButton } from "./browser-header";
import { messages } from "./messages";

export interface SpacesListProps {
  theme: PluginTheme;
  compact: boolean;
  spaces: EgoTaskSpace[];
  activeSpaceId: number | null;
  busy: boolean;
  onCreate(name: string): void;
  onSelect(spaceId: number): void;
  onClose(spaceId: number): void;
}

export function SpacesList({
  theme, compact, spaces, activeSpaceId, busy, onCreate, onSelect, onClose,
}: SpacesListProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const submit = () => {
    if (busy || !name.trim()) return;
    onCreate(name.trim());
    setName("");
    setCreating(false);
  };

  const row = { flexDirection: "row", alignItems: "center" } as const;
  const action = {
    ...row, gap: 5, minHeight: 44, paddingHorizontal: 15, borderRadius: 22, backgroundColor: c.accent,
  };
  const actionText = { color: c.accentForeground, fontSize: 14, fontWeight: "600" } as const;
  const card = {
    borderWidth: 1, borderColor: c.border, borderRadius: 14, backgroundColor: c.surface1,
  };
  const badge = {
    ...row, borderRadius: 12, paddingHorizontal: 9, paddingVertical: 4, backgroundColor: c.surface2, gap: 5,
  };
  const createButton = (
    <Pressable accessibilityRole="button" disabled={busy} onPress={() => setCreating(true)}
      style={({ pressed }) => [action, { opacity: busy || pressed ? 0.6 : 1 }]}>
      <Icon name="Plus" size={17} color={c.accentForeground} />
      <Text style={actionText}>{t("createSpace")}</Text>
    </Pressable>
  );

  return (
    <ScrollView accessibilityLabel={t("spaces")} style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{
        padding: compact ? 14 : 24, gap: 12, maxWidth: 820, width: "100%", alignSelf: "center",
      }}>
      <View style={[row, { gap: 8, marginVertical: 8 }]}>
        <View style={{ flex: 1, gap: 3 }}>
          <Text numberOfLines={1} style={{ color: c.foreground, fontSize: compact ? 24 : 28, fontWeight: "700" }}>
            {t("title")}
          </Text>
          <Text style={{ color: c.foregroundMuted, fontSize: 13 }}>
            {t("spaceCount", { count: spaces.length })}
          </Text>
        </View>
        {createButton}
      </View>
      {spaces.length === 0 && (
        <View style={[card, { alignItems: "center", paddingVertical: 40, gap: 18 }]}>
          <View style={{
            width: 68, height: 68, borderRadius: 34, alignItems: "center",
            justifyContent: "center", backgroundColor: c.surface2,
          }}>
            <Icon name="Globe" size={32} color={c.accent} />
          </View>
          <Text style={{ fontSize: 16, color: c.foreground, fontWeight: "600" }}>{t("noSpaces")}</Text>
          {createButton}
        </View>
      )}
      {spaces.map(space => {
        const waiting = space.ownership === "agentDelegatedToUser";
        const controlled = space.id === activeSpaceId || space.ownership === "user";
        const color = waiting ? c.statusWarning : controlled ? c.accent : c.foregroundMuted;
        const profile = space.profileName || space.profileId;
        const recent = space.recentTabTitles.find(title => title.trim());
        return (
          <View key={space.id} style={[card, row, { paddingRight: 5, borderColor: waiting ? color : c.border }]}>
            <Pressable accessibilityLabel={t("openSpace") + " " + space.name} accessibilityRole="button"
              onPress={() => onSelect(space.id)} disabled={busy}
              style={({ pressed }) => [row, { flex: 1, padding: 15, paddingRight: 6, gap: 8, opacity: pressed ? 0.6 : 1 }]}>
              <View style={{ flex: 1, gap: 6 }}>
                <Text numberOfLines={1} style={{ color: c.foreground, fontWeight: "600", fontSize: 17 }}>
                  {space.name || t("title")}
                </Text>
                {!!recent && (
                  <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 13 }}>{recent}</Text>
                )}
                <View style={[row, { gap: 6, flexWrap: "wrap", marginTop: 3 }]}>
                  <View style={badge}>
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
                    <Text style={{ color, fontSize: 12, fontWeight: "600" }}>
                      {t(waiting ? "waiting" : controlled ? "ownedByUser" : "ownedByAgent")}
                    </Text>
                  </View>
                  {!!profile && (
                    <View style={[badge, { maxWidth: "100%" }]}>
                      <Icon name="User" size={12} color={c.foregroundMuted} />
                      <Text numberOfLines={1} style={{ color: c.foregroundMuted, flexShrink: 1, fontSize: 12 }}>
                        {profile}
                      </Text>
                    </View>
                  )}
                </View>
              </View>
              <Icon name="ChevronRight" size={18} color={c.foregroundMuted} />
            </Pressable>
            <IconButton theme={theme} icon="X" size={17} disabled={busy}
              label={t("closeSpace") + " " + space.name} onPress={() => onClose(space.id)} />
          </View>
        );
      })}
      <Modal title={t("createSpace")} open={creating} onOpenChange={setCreating}>
        <Modal.Content>
          <TextInput autoFocus value={name} onChangeText={setName} onSubmitEditing={submit}
            accessibilityLabel={t("spaceName")} placeholder={t("spaceName")} placeholderTextColor={c.foregroundMuted}
            style={[card, { fontSize: 16, color: c.foreground, paddingHorizontal: 12, minHeight: 46 }]} />
          <View style={[row, { gap: 12, justifyContent: "flex-end" }]}>
            <Pressable accessibilityRole="button" onPress={() => setCreating(false)}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 12 }}>
              <Text style={{ color: c.foreground }}>{t("cancel")}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={submit} disabled={!name.trim() || busy}
              style={[action, { opacity: name.trim() && !busy ? 1 : 0.45 }]}>
              <Text style={actionText}>{t("create")}</Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </ScrollView>
  );
}
