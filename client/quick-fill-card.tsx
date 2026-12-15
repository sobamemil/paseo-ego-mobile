import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, Keyboard, Pressable, ScrollView, Text, TextInput, View,
  type TextInputProps,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { hostnameFrom } from "../shared/browser";
import type { EgoFormField, EgoFormFieldKind, EgoFormSnapshot } from "../shared/contracts";
import { IconButton } from "./browser-header";
import { messages } from "./messages";

export interface QuickFillSubmitResult {
  readonly ok: boolean;
  readonly submitted: boolean;
  readonly form: EgoFormSnapshot | null;
  readonly url: string;
  readonly reason?: string;
}

export interface QuickFillCardProps {
  theme: PluginTheme;
  url: string;
  title: string;
  form: EgoFormSnapshot;
  disabled: boolean;
  initialNotice?: string | null;
  onClearNotice?(): void;
  onSubmit(values: Array<{ id: string; value: string }>): Promise<QuickFillSubmitResult>;
  onSwitchToLiveScreen(): void;
}

type FieldHintConfig = Pick<TextInputProps, "textContentType" | "autoComplete" | "keyboardType">;
type FeedbackState =
  | { readonly kind: "none" }
  | { readonly kind: "stayed" | "failed" | "updated"; readonly message: string };

const FIELD_HINTS: Readonly<Record<EgoFormFieldKind, FieldHintConfig>> = {
  username: { textContentType: "username", autoComplete: "username", keyboardType: "default" },
  email: { textContentType: "emailAddress", autoComplete: "email", keyboardType: "email-address" },
  password: { textContentType: "password", autoComplete: "current-password", keyboardType: "default" },
  otp: { textContentType: "oneTimeCode", autoComplete: "one-time-code", keyboardType: "default" },
  text: { textContentType: "none", autoComplete: "off", keyboardType: "default" },
};
const NO_FEEDBACK: FeedbackState = { kind: "none" };
const HTTPS_SCHEME_RE = /^https:\/\//i;
const CARD_MAX_WIDTH_PIXELS = 440;

function resolveKeyboardType(field: EgoFormField): TextInputProps["keyboardType"] {
  if (field.kind === "otp") { return field.inputMode === "numeric" ? "number-pad" : "default"; }
  return FIELD_HINTS[field.kind].keyboardType;
}

export function QuickFillCard({
  theme, url, title, form, disabled, initialNotice, onClearNotice, onSubmit, onSwitchToLiveScreen,
}: QuickFillCardProps) {
  const { t } = useTranslation(messages);
  const colors = theme.colors;
  const inputRefs = useRef<Record<string, TextInput | null>>({});
  const submittingRef = useRef(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState>(() => (
    initialNotice ? { kind: "updated", message: initialNotice } : NO_FEEDBACK
  ));

  function clearDrafts() { setValues({}); setRevealed({}); }

  useEffect(() => {
    submittingRef.current = false;
    clearDrafts();
    setFeedback(NO_FEEDBACK);
  }, [form.signature]);

  useEffect(() => {
    if (initialNotice) { setFeedback({ kind: "updated", message: initialNotice }); }
  }, [initialNotice]);

  const canSubmit = !disabled && !submitting
    && form.fields.some((field) => field.hasValue || (values[field.id] ?? "").length > 0);
  const domain = hostnameFrom(url);
  const isHttps = HTTPS_SCHEME_RE.test(url);

  async function handleSubmit() {
    if (!canSubmit || submittingRef.current) { return; }
    submittingRef.current = true;
    Keyboard.dismiss();
    onClearNotice?.();
    setSubmitting(true);
    setFeedback(NO_FEEDBACK);
    const payload = form.fields
      .map((field) => ({ id: field.id, value: values[field.id] ?? "" }))
      .filter((entry) => entry.value.length > 0);
    const result = await onSubmit(payload).catch((): QuickFillSubmitResult => ({
      ok: false, submitted: false, form: null, url: "", reason: "form_submit_failed",
    }));
    submittingRef.current = false;
    setSubmitting(false);
    if (result.reason === "stale_target") { return; }
    if (!result.ok) {
      if (result.reason === "form_changed") {
        clearDrafts();
        setFeedback({ kind: "updated", message: t("formUpdated") });
        return;
      }
      setFeedback({ kind: "failed", message: t("quickFillFailed") });
      return;
    }
    clearDrafts();
    if (result.form?.isAuthForm && result.form.signature === form.signature) {
      setFeedback({ kind: "stayed", message: t("quickFillStayedOnForm") });
    }
  }

  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 16, paddingVertical: 18, alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: CARD_MAX_WIDTH_PIXELS, gap: 14 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 4 }}>
          <Icon name={isHttps ? "Lock" : "Globe"} size={14}
            color={isHttps ? colors.statusSuccess : colors.foregroundMuted} />
          <View style={{ flex: 1, gap: 1 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
              {domain || title}
            </Text>
            {!!title && title !== domain && (
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>{title}</Text>
            )}
          </View>
        </View>

        <View style={{
          backgroundColor: colors.surface1, borderRadius: 16, borderWidth: 1,
          borderColor: colors.border, padding: 16, gap: 14,
        }}>
          {form.fields.map((field, index) => {
            const isPassword = field.kind === "password";
            const isLast = index === form.fields.length - 1;
            const hints = FIELD_HINTS[field.kind];
            const isRevealed = Boolean(revealed[field.id]);
            return (
              <View key={field.id} style={{ gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>
                    {field.label}
                  </Text>
                  {field.hasValue && (
                    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                      {t("fieldPrefilled")}
                    </Text>
                  )}
                </View>
                <View style={{
                  flexDirection: "row", alignItems: "center", minHeight: 46, borderRadius: 12,
                  backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border,
                  paddingLeft: 12, paddingRight: isPassword ? 4 : 12,
                }}>
                  <TextInput
                    ref={(node) => { inputRefs.current[field.id] = node; }}
                    value={values[field.id] ?? ""} placeholder={field.placeholder ?? field.label}
                    onChangeText={(text) => setValues((prev) => ({ ...prev, [field.id]: text }))}
                    placeholderTextColor={colors.foregroundMuted} accessibilityLabel={field.label}
                    editable={!disabled && !submitting} secureTextEntry={isPassword && !isRevealed}
                    autoCapitalize="none" autoCorrect={false} spellCheck={false}
                    textContentType={hints.textContentType} autoComplete={hints.autoComplete}
                    keyboardType={resolveKeyboardType(field)} returnKeyType={isLast ? "go" : "next"}
                    submitBehavior={isLast ? "blurAndSubmit" : "submit"}
                    onSubmitEditing={() => {
                      if (isLast) { void handleSubmit(); return; }
                      const nextField = form.fields[index + 1];
                      if (nextField) { inputRefs.current[nextField.id]?.focus(); }
                    }}
                    style={{ flex: 1, color: colors.foreground, fontSize: 16, paddingVertical: 10 }}
                  />
                  {isPassword && (
                    <IconButton theme={theme} icon={isRevealed ? "EyeOff" : "Eye"} size={18}
                      label={t(isRevealed ? "hideText" : "showText")} disabled={disabled || submitting}
                      onPress={() => setRevealed((prev) => ({ ...prev, [field.id]: !prev[field.id] }))} />
                  )}
                </View>
              </View>
            );
          })}

          {feedback.kind !== "none" && (
            <View style={{
              borderRadius: 12, padding: 12, gap: 8, backgroundColor: colors.surface2, borderWidth: 1,
              borderColor: feedback.kind === "failed" ? colors.statusDanger : colors.statusWarning,
            }}>
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                <Icon name="AlertCircle" size={16}
                  color={feedback.kind === "failed" ? colors.statusDanger : colors.statusWarning} />
                <Text style={{ flex: 1, color: colors.foreground, fontSize: 13, lineHeight: 18 }}>
                  {feedback.message}
                </Text>
              </View>
              <Pressable accessibilityRole="button" onPress={onSwitchToLiveScreen}
                style={({ pressed }) => ({
                  alignSelf: "flex-start", paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8,
                  backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border,
                  opacity: pressed ? 0.6 : 1,
                })}>
                <Text style={{ color: colors.accent, fontSize: 13, fontWeight: "600" }}>{t("checkOnScreen")}</Text>
              </Pressable>
            </View>
          )}

          <Pressable accessibilityRole="button" disabled={!canSubmit} onPress={() => void handleSubmit()}
            style={({ pressed }) => ({
              minHeight: 48, borderRadius: 12, backgroundColor: colors.accent,
              flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
              opacity: !canSubmit ? 0.45 : pressed ? 0.8 : 1,
            })}>
            {submitting && <ActivityIndicator size="small" color={colors.accentForeground} />}
            <Text style={{ color: colors.accentForeground, fontSize: 16, fontWeight: "600" }}>
              {submitting ? t("quickFillSubmitting") : (form.submitLabel || t("quickFillSubmit"))}
            </Text>
          </Pressable>
        </View>

        <Pressable accessibilityRole="button" onPress={onSwitchToLiveScreen}
          style={({ pressed }) => ({
            minHeight: 44, alignItems: "center", justifyContent: "center",
            flexDirection: "row", gap: 6, opacity: pressed ? 0.6 : 1,
          })}>
          <Icon name="Monitor" size={15} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: 13, fontWeight: "500" }}>
            {form.hasOAuthOrCaptcha ? t("switchForOAuthOrCaptcha") : t("switchToLiveScreen")}
          </Text>
        </Pressable>
      </View>
    </ScrollView>
  );
}
