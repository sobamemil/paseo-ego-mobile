import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { messages } from "./messages";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import type { EgoTaskSpace } from "../shared/contracts";

export interface SpacesListProps {
  theme: PluginTheme;
  compact: boolean;
  spaces: EgoTaskSpace[];
  activeSpaceId: number | null;
  busy: boolean;
  onCreate(name: string): void;
  onSelect(spaceId: number): void;
  onClose(spaceId: number): void;
  onTake(spaceId: number): void;
  onRelease(spaceId: number): void;
}

function ownershipLabel(space: EgoTaskSpace, theme: PluginTheme) {
  if (space.ownership === "agentDelegatedToUser") {
    return { key: "waiting" as const, color: theme.colors.statusWarning };
  }
  if (space.ownership === "user") {
    return { key: "ownedByUser" as const, color: theme.colors.accent };
  }
  return { key: "ownedByAgent" as const, color: theme.colors.foregroundMuted };
}

/** Sidebar list of task spaces with create, take, release, and close actions. */
export function SpacesList({
  theme,
  compact,
  spaces,
  activeSpaceId,
  busy,
  onCreate,
  onSelect,
  onClose,
  onTake,
  onRelease,
}: SpacesListProps) {
  const { t } = useTranslation(messages);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");

  const submitCreate = useCallback(() => {
    const value = name.trim();
    if (!value) return;
    onCreate(value);
    setName("");
    setCreating(false);
  }, [name, onCreate]);

  const styles = useMemo(() => ({
    list: { gap: 10, padding: compact ? 12 : 16 },
    header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    title: { flex: 1, color: theme.colors.foreground, fontSize: 17, fontWeight: "700" as const },
    status: {
      alignSelf: "flex-start" as const,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      borderRadius: 12,
      backgroundColor: theme.colors.surface2,
      paddingHorizontal: 8,
      paddingVertical: 3,
      gap: 5,
    },
    row: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      padding: 14,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    active: { borderColor: theme.colors.accent },
    waiting: { borderColor: theme.colors.statusWarning },
    name: { color: theme.colors.foreground, fontSize: 15, fontWeight: "600" as const },
    meta: { color: theme.colors.foregroundMuted, fontSize: 12 },
    button: { padding: 8 },
    field: {
      color: theme.colors.foreground,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: compact ? 4 : 6,
      fontSize: 13,
      backgroundColor: theme.colors.surface0,
    },
    action: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 4,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 20,
      backgroundColor: theme.colors.accent,
    },
    actionText: { color: theme.colors.accentForeground, fontSize: 12 },
    empty: { color: theme.colors.foregroundMuted, padding: 10, fontSize: 13 },
  }), [theme, compact]);

  return (
    <View style={styles.list} accessibilityLabel={t("spaces")}>
      <View style={styles.header}>
        <Text style={styles.title} numberOfLines={1}>{t("spaces")}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("createSpace")}
          disabled={busy}
          onPress={() => setCreating(true)}
          style={[styles.action, busy ? { opacity: 0.5 } : null]}
        >
          <Icon name="Plus" size={15} color={theme.colors.accentForeground} />
          <Text style={styles.actionText}>{t("createSpace")}</Text>
        </Pressable>
      </View>
      {spaces.length === 0 ? (
        <Text style={styles.empty}>{t("noSpaces")}</Text>
      ) : null}
      {spaces.map((space) => {
        const label = ownershipLabel(space, theme);
        const active = space.id === activeSpaceId;
        return (
          <View key={space.id} style={[
            styles.row,
            active ? styles.active : null,
            label.key === "waiting" ? styles.waiting : null,
          ]}>
            <Pressable
              style={{ flex: 1, gap: 5 }}
              accessibilityLabel={t("openSpace") + " " + space.name}
              onPress={() => onSelect(space.id)}
            >
              <Text style={styles.name} numberOfLines={1}>{space.name}</Text>
              <View style={styles.status}>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: label.color }} />
                <Text style={[styles.meta, { color: label.color }]}>{t(label.key)}</Text>
              </View>
              {space.recentTabTitles.length > 0 ? (
                <Text style={styles.meta} numberOfLines={1}>
                  {space.recentTabTitles[0]}
                </Text>
              ) : null}
            </Pressable>
            {space.ownership !== "agent" ? (
              <Pressable
                accessibilityLabel={t("takeControl")}
                disabled={busy}
                onPress={() => onTake(space.id)}
                style={styles.button}
              >
                <Icon name="Hand" size={16} color={theme.colors.foreground} />
              </Pressable>
            ) : (
              <Pressable
                accessibilityLabel={t("releaseControl")}
                disabled={busy}
                onPress={() => onRelease(space.id)}
                style={styles.button}
              >
                <Icon name="MousePointerClick" size={16} color={theme.colors.foreground} />
              </Pressable>
            )}
            <Pressable
              accessibilityLabel={t("closeSpace")}
              disabled={busy}
              onPress={() => onClose(space.id)}
              style={styles.button}
            >
              <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        );
      })}
      <Modal title={t("createSpace")} open={creating} onOpenChange={setCreating}>
        <Modal.Content>
          <TextInput
            style={styles.field}
            value={name}
            onChangeText={setName}
            onSubmitEditing={submitCreate}
            placeholder={t("spaceName")}
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel={t("spaceName")}
          />
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Pressable onPress={() => setCreating(false)} style={styles.button}>
              <Text style={styles.meta}>{t("cancel")}</Text>
            </Pressable>
            <Pressable onPress={submitCreate} style={styles.action}>
              <Text style={styles.actionText}>{t("create")}</Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}