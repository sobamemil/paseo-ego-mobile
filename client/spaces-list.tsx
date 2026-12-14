import { useCallback, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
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

function ownershipLabel(space: EgoTaskSpace, theme: PluginTheme): { text: string; color: string } {
  if (space.ownership === "agentDelegatedToUser") {
    return { text: "waiting for you", color: theme.colors.statusWarning };
  }
  if (space.ownership === "user") {
    return { text: "yours", color: theme.colors.statusSuccess };
  }
  return { text: "agent working", color: theme.colors.foregroundMuted };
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
    list: { gap: compact ? 4 : 6, padding: compact ? 6 : 10 },
    row: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      padding: compact ? 6 : 8,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    },
    active: { borderColor: theme.colors.accent },
    name: { color: theme.colors.foreground, fontSize: compact ? 13 : 14, flex: 1 },
    meta: { color: theme.colors.foregroundMuted, fontSize: 11 },
    button: { padding: compact ? 4 : 6 },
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
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 8,
      backgroundColor: theme.colors.accent,
    },
    actionText: { color: theme.colors.accentForeground, fontSize: 12 },
    empty: { color: theme.colors.foregroundMuted, padding: 10, fontSize: 13 },
  }), [theme, compact]);

  return (
    <View style={styles.list} accessibilityLabel="Task spaces">
      {spaces.length === 0 ? (
        <Text style={styles.empty}>No task spaces yet</Text>
      ) : null}
      {spaces.map((space) => {
        const label = ownershipLabel(space, theme);
        const active = space.id === activeSpaceId;
        return (
          <View key={space.id} style={[styles.row, active ? styles.active : null]}>
            <Pressable
              style={{ flex: 1 }}
              accessibilityLabel={"Open space " + space.name}
              onPress={() => onSelect(space.id)}
            >
              <Text style={styles.name} numberOfLines={1}>{space.name}</Text>
              <Text style={[styles.meta, { color: label.color }]}>{label.text}</Text>
              {space.recentTabTitles.length > 0 ? (
                <Text style={styles.meta} numberOfLines={1}>
                  {space.recentTabTitles.join(" · ")}
                </Text>
              ) : null}
            </Pressable>
            {space.ownership !== "agent" ? (
              <Pressable
                accessibilityLabel="Take control"
                disabled={busy}
                onPress={() => onTake(space.id)}
                style={styles.button}
              >
                <Icon name="Hand" size={16} color={theme.colors.foreground} />
              </Pressable>
            ) : (
              <Pressable
                accessibilityLabel="Give back"
                disabled={busy}
                onPress={() => onRelease(space.id)}
                style={styles.button}
              >
                <Icon name="MousePointerClick" size={16} color={theme.colors.foreground} />
              </Pressable>
            )}
            <Pressable
              accessibilityLabel="Close space"
              disabled={busy}
              onPress={() => onClose(space.id)}
              style={styles.button}
            >
              <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        );
      })}
      <Pressable
        accessibilityLabel="New space"
        disabled={busy}
        onPress={() => setCreating(true)}
        style={[styles.row, { justifyContent: "center" }]}
      >
        <Icon name="Plus" size={16} color={theme.colors.foreground} />
        <Text style={styles.name}>New space</Text>
      </Pressable>
      <Modal title="New space" open={creating} onOpenChange={setCreating}>
        <Modal.Content>
          <TextInput
            style={styles.field}
            value={name}
            onChangeText={setName}
            onSubmitEditing={submitCreate}
            placeholder="Space name"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="Space name"
          />
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Pressable onPress={() => setCreating(false)} style={styles.button}>
              <Text style={styles.meta}>Cancel</Text>
            </Pressable>
            <Pressable onPress={submitCreate} style={styles.action}>
              <Text style={styles.actionText}>Create</Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}