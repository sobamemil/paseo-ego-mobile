import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { EgoDialog, EgoInputEvent } from "../shared/contracts";
import { messages } from "./messages";

interface DialogProps {
  theme: PluginTheme;
  dialog: EgoDialog;
  onInput(event: EgoInputEvent): void;
}

export function DialogOverlay({ theme, dialog, onInput }: DialogProps) {
  const { t } = useTranslation(messages);
  const [text, setText] = useState(dialog.defaultValue ?? "");
  const c = theme.colors;
  const dismiss = () => onInput({ kind: "dialog", action: "dismiss" });
  const accept = () => onInput({
    kind: "dialog", action: "accept", promptText: dialog.kind === "prompt" ? text : undefined,
  });

  return (
    <Modal title={t("title")} open onOpenChange={open => { if (!open) dismiss(); }}>
      <Modal.Content>
        <Text style={{ color: c.foreground, fontSize: 16 }}>{dialog.message}</Text>
        {dialog.kind === "prompt" && (
          <TextInput autoFocus value={text} onChangeText={setText} onSubmitEditing={accept}
            placeholder={t("dialogPrompt")} placeholderTextColor={c.foregroundMuted}
            style={{
              color: c.foreground, backgroundColor: c.surface0, fontSize: 16, paddingHorizontal: 12,
              minHeight: 44, borderWidth: 1, borderColor: c.border, borderRadius: 12,
            }} />
        )}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 12 }}>
          <Pressable accessibilityRole="button" onPress={dismiss}
            style={{ paddingHorizontal: 14, minHeight: 44, justifyContent: "center" }}>
            <Text style={{ color: c.foreground }}>{t("dismissDialog")}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={accept} style={{
            backgroundColor: c.accent, paddingHorizontal: 18, minHeight: 44,
            justifyContent: "center", borderRadius: 22,
          }}>
            <Text style={{ color: c.accentForeground, fontWeight: "600" }}>{t("acceptDialog")}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
