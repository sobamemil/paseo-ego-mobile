import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import type { EgoDialog, EgoInputEvent } from "../shared/contracts";
import { messages } from "./messages";

interface DialogProps {
  theme: PluginTheme;
  dialog: EgoDialog;
  onInput(event: EgoInputEvent): Promise<boolean> | void;
}

export function DialogOverlay({ theme, dialog, onInput }: DialogProps) {
  const { t } = useTranslation(messages);
  const [text, setText] = useState(dialog.defaultValue ?? "");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    setText(dialog.defaultValue ?? "");
    submittingRef.current = false;
    setSubmitting(false);
  }, [dialog.kind, dialog.message, dialog.defaultValue]);
  const c = theme.colors;
  const message = dialog.message.trim() || t("dialogFallbackMessage");
  const submit = (event: EgoInputEvent) => {
    if (submittingRef.current) { return; }
    submittingRef.current = true;
    setSubmitting(true);
    Keyboard.dismiss();
    void Promise.resolve().then(async () => { await onInput(event); }).catch(() => {}).finally(() => {
      submittingRef.current = false;
      if (mountedRef.current) { setSubmitting(false); }
    });
  };
  const dismiss = () => submit({ kind: "dialog", action: "dismiss" });
  const accept = () => submit({
    kind: "dialog", action: "accept", promptText: dialog.kind === "prompt" ? text : undefined,
  });

  return (
    <Modal title={t("title")} open onOpenChange={open => { if (!open) dismiss(); }}>
      <Modal.Content>
        <Text style={{ color: c.foreground, fontSize: 16 }}>{message}</Text>
        {dialog.kind === "prompt" && (
          <TextInput autoFocus value={text} onChangeText={setText} onSubmitEditing={accept}
            editable={!submitting}
            placeholder={t("dialogPrompt")} placeholderTextColor={c.foregroundMuted}
            style={{
              color: c.foreground, backgroundColor: c.surface0, fontSize: 16, paddingHorizontal: 12,
              minHeight: 44, borderWidth: 1, borderColor: c.border, borderRadius: 12,
            }} />
        )}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 12 }}>
          <Pressable accessibilityRole="button" disabled={submitting} onPress={dismiss}
            style={{ paddingHorizontal: 14, minHeight: 44, justifyContent: "center", opacity: submitting ? 0.6 : 1 }}>
            <Text style={{ color: c.foreground }}>{t("dismissDialog")}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={submitting} onPress={accept} style={{
            backgroundColor: c.accent, paddingHorizontal: 18, minHeight: 44,
            justifyContent: "center", borderRadius: 22, opacity: submitting ? 0.6 : 1,
          }}>
            <Text style={{ color: c.accentForeground, fontWeight: "600" }}>{t("acceptDialog")}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
