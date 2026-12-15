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
import type en from "./locales/en.json";
import { messages } from "./messages";

export type QuickFillVariant = "screen" | "inline";

export interface QuickFillSubmitResult {
  readonly ok: boolean;
  readonly submitted: boolean;
  readonly form: EgoFormSnapshot | null;
  readonly url: string;
  readonly completed?: boolean;
  readonly reason?: string;
}

export interface QuickFillCardProps {
  variant?: QuickFillVariant;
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
const FIELD_KIND_LABEL_KEYS: Readonly<Record<EgoFormFieldKind, keyof typeof en>> = {
  username: "fieldKindUsername",
  email: "fieldKindEmail",
  password: "fieldKindPassword",
  otp: "fieldKindOtp",
  text: "fieldKindText",
};
const NO_FEEDBACK: FeedbackState = { kind: "none" };
const HTTPS_SCHEME_RE = /^https:\/\//i;
const CARD_MAX_WIDTH_PIXELS = 440;
const INLINE_MAX_HEIGHT_PIXELS = 360;
const INLINE_SWITCH_HIT_SLOP = { top: 8, bottom: 8, left: 6, right: 6 } as const;

function resolveKeyboardType(field: EgoFormField): TextInputProps["keyboardType"] {
  if (field.kind === "otp") { return field.inputMode === "numeric" ? "number-pad" : "default"; }
  return FIELD_HINTS[field.kind].keyboardType;
}

export function QuickFillCard({
  variant = "screen", theme, url, title, form, disabled, initialNotice, onClearNotice, onSubmit, onSwitchToLiveScreen,
}: QuickFillCardProps) {
  const { t } = useTranslation(messages);
  const colors = theme.colors;
  const isInline = variant === "inline";
  const inputRefs = useRef<Record<string, TextInput | null>>({});
  const submittingRef = useRef(false);
  const lastSignatureRef = useRef(form.signature);
  const [values, setValues] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState>(() => (
    initialNotice ? { kind: "updated", message: initialNotice } : NO_FEEDBACK
  ));

  function clearDrafts() { setValues({}); setRevealed({}); }

  useEffect(() => {
    if (lastSignatureRef.current !== form.signature) {
      lastSignatureRef.current = form.signature;
      submittingRef.current = false;
      clearDrafts();
      setFeedback(initialNotice ? { kind: "updated", message: initialNotice } : NO_FEEDBACK);
    }
  }, [form.signature, initialNotice]);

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

  const cardBody = (
    <View style={{ padding: isInline ? 12 : 16, gap: isInline ? 10 : 14 }}>
      {isInline && (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name={isHttps ? "Lock" : "Globe"} size={13}
              color={isHttps ? colors.statusSuccess : colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}>
              {domain || title || t("title")}
            </Text>
          </View>
          <Pressable accessibilityRole="button" disabled={submitting} hitSlop={INLINE_SWITCH_HIT_SLOP}
            onPress={onSwitchToLiveScreen}
            style={({ pressed }) => ({
              flexDirection: "row", alignItems: "center", gap: 4, minHeight: 28,
              paddingHorizontal: 10, borderRadius: 14, backgroundColor: colors.surface2,
              borderWidth: 1, borderColor: colors.border,
              opacity: submitting ? 0.45 : pressed ? 0.6 : 1,
            })}>
            <Icon name="Monitor" size={12} color={colors.foreground} />
            <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{t("liveScreen")}</Text>
          </Pressable>
        </View>
      )}

      {form.fields.map((field, index) => {
        const isPassword = field.kind === "password";
        const isLast = index === form.fields.length - 1;
        const hints = FIELD_HINTS[field.kind];
        const isRevealed = Boolean(revealed[field.id]);
        const fieldLabel = field.label || t(FIELD_KIND_LABEL_KEYS[field.fallbackKind ?? field.kind]);
        return (
          <View key={field.id} style={{ gap: isInline ? 4 : 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text numberOfLines={1} style={{
                color: colors.foreground, fontSize: isInline ? 12 : 13, fontWeight: "600", flexShrink: 1,
              }}>
                {fieldLabel}
              </Text>
              {field.hasValue && (
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                  {t("fieldPrefilled")}
                </Text>
              )}
            </View>
            <View style={{
              flexDirection: "row", alignItems: "center", minHeight: isInline ? 40 : 46,
              borderRadius: isInline ? 10 : 12, backgroundColor: colors.surface2,
              borderWidth: 1, borderColor: colors.border,
              paddingLeft: isInline ? 10 : 12, paddingRight: isPassword ? 4 : (isInline ? 10 : 12),
            }}>
              <TextInput
                ref={(node) => { inputRefs.current[field.id] = node; }}
                value={values[field.id] ?? ""} placeholder={field.placeholder ?? fieldLabel}
                onChangeText={(text) => setValues((prev) => ({ ...prev, [field.id]: text }))}
                placeholderTextColor={colors.foregroundMuted} accessibilityLabel={fieldLabel}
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
                style={{
                  flex: 1, color: colors.foreground,
                  fontSize: isInline ? 15 : 16, paddingVertical: isInline ? 8 : 10,
                }}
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
          borderRadius: isInline ? 10 : 12, padding: isInline ? 10 : 12, gap: 8,
          backgroundColor: colors.surface2, borderWidth: 1,
          borderColor: feedback.kind === "failed" ? colors.statusDanger : colors.statusWarning,
        }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            <Icon name="AlertCircle" size={15}
              color={feedback.kind === "failed" ? colors.statusDanger : colors.statusWarning} />
            <Text style={{ flex: 1, color: colors.foreground, fontSize: 13, lineHeight: 18 }}>
              {feedback.message}
            </Text>
          </View>
          <Pressable accessibilityRole="button" disabled={submitting} onPress={onSwitchToLiveScreen}
            style={({ pressed }) => ({
              alignSelf: "flex-start", paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8,
              backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border,
              opacity: submitting ? 0.45 : pressed ? 0.6 : 1,
            })}>
            <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "600" }}>{t("checkOnScreen")}</Text>
          </Pressable>
        </View>
      )}

      <Pressable accessibilityRole="button" disabled={!canSubmit} onPress={() => void handleSubmit()}
        style={({ pressed }) => ({
          minHeight: isInline ? 42 : 48, borderRadius: isInline ? 10 : 12, backgroundColor: colors.accent,
          flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8,
          opacity: !canSubmit ? 0.45 : pressed ? 0.8 : 1,
        })}>
        {submitting && <ActivityIndicator size="small" color={colors.accentForeground} />}
        <Text style={{ color: colors.accentForeground, fontSize: isInline ? 15 : 16, fontWeight: "600" }}>
          {submitting ? t("quickFillSubmitting") : (form.submitLabel || t("quickFillSubmit"))}
        </Text>
      </Pressable>

      {isInline && form.hasOAuthOrCaptcha && (
        <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>
          {t("switchForOAuthOrCaptcha")}
        </Text>
      )}
    </View>
  );

  if (isInline) {
    return (
      <View style={{
        backgroundColor: colors.surface1, borderRadius: 14, borderWidth: 1,
        borderColor: colors.border, overflow: "hidden",
      }}>
        <View style={{ height: 2, backgroundColor: colors.accent }} />
        <ScrollView keyboardShouldPersistTaps="handled" bounces={false}
          style={{ maxHeight: INLINE_MAX_HEIGHT_PIXELS }}>
          {cardBody}
        </ScrollView>
      </View>
    );
  }

  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ flexGrow: 1, paddingHorizontal: 16, paddingVertical: 16, alignItems: "center" }}>
      <View style={{ width: "100%", maxWidth: CARD_MAX_WIDTH_PIXELS, gap: 12 }}>
        <View style={{
          backgroundColor: colors.surface1, borderRadius: 16, borderWidth: 1, borderColor: colors.border,
        }}>
          {cardBody}
        </View>

        {form.hasOAuthOrCaptcha && (
          <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>
            {t("switchForOAuthOrCaptcha")}
          </Text>
        )}
      </View>
    </ScrollView>
  );
}
