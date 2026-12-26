import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useRpc, useSettings, useSubscription, useTranslation, type PluginChatFooterItemProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import {
  hostnameFrom, isSameBannerTarget, reconcileAutoFocusedSpaces, resolveGatedDisplayMode,
  resolveRetainedBannerSpace, resolveShowUnassignedBanner, selectBannerSpace,
  type RetainedBannerSpace,
} from "../shared/browser";
import {
  egoFormInspectRpc, egoFormRefreshCaptchaRpc, egoFormSubmitRpc, egoSummarySubscription,
  egoWindowOpenRpc,
  type EgoFormSnapshot, type EgoSummaryEvent,
} from "../shared/contracts";
import { isQuickFillAvailable, resolveInlineFormSubmit } from "../shared/hybrid";
import { egoMobileDeviceSettings, egoMobileSettings } from "../shared/settings";
import { messages, translateError } from "./messages";
import { QuickFillCard, type QuickFillRefreshResult, type QuickFillSubmitResult } from "./quick-fill-card";
import { detectClientRuntime, isWebDocumentFocused } from "./web";

interface InspectedSpace {
  readonly spaceId: number;
  readonly targetId: string | null;
  readonly form: EgoFormSnapshot | null;
  readonly url: string;
  readonly title: string;
}

const HTTPS_SCHEME_RE = /^https:\/\//i;
const RETAINED_SPACE_TIMEOUT_MS = 3000;
let nextOpenToken = 0;

export function ChatHandoffBanner({ agentId, theme, openScreen }: PluginChatFooterItemProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const inspectForm = useRpc(egoFormInspectRpc);
  const refreshCaptcha = useRpc(egoFormRefreshCaptchaRpc);
  const submitForm = useRpc(egoFormSubmitRpc);
  const openWindow = useRpc(egoWindowOpenRpc);

  const [summary, setSummary] = useState<EgoSummaryEvent | null>(null);
  const [inspected, setInspected] = useState<InspectedSpace | null>(null);
  const [retainedSpace, setRetainedSpace] = useState<RetainedBannerSpace | null>(null);
  const [completedSpaceId, setCompletedSpaceId] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [refreshingCaptcha, setRefreshingCaptcha] = useState(false);
  const [updatedNoticeSignature, setUpdatedNoticeSignature] = useState<string | null>(null);

  const unmountedRef = useRef(false);
  const submitSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const activeAgentRef = useRef(agentId);
  const activeSpaceRef = useRef<number | null>(null);
  activeAgentRef.current = agentId;
  useEffect(() => {
    unmountedRef.current = false;
    return () => { unmountedRef.current = true; };
  }, []);

  useEffect(() => {
    submitSeqRef.current += 1;
    refreshSeqRef.current += 1;
    setSubmitting(false);
    setRefreshingCaptcha(false);
    setInspected(null);
    setRetainedSpace(null);
    setCompletedSpaceId(null);
    setUpdatedNoticeSignature(null);
  }, [agentId]);

  const settingsState = useSettings(egoMobileSettings);
  const deviceSettingsState = useSettings(egoMobileDeviceSettings);
  const showUnassignedBanner = resolveShowUnassignedBanner(
    settingsState.status,
    settingsState.status === "ready" ? settingsState.values.showUnassignedBanner : undefined,
  );
  const configuredDisplayMode = deviceSettingsState.status === "ready"
    ? deviceSettingsState.values.displayMode
    : undefined;
  const effectiveMode = resolveGatedDisplayMode(
    deviceSettingsState.status,
    configuredDisplayMode,
    detectClientRuntime(),
  );
  const autoFocusDesktopApp = deviceSettingsState.status === "ready"
    && deviceSettingsState.values.autoFocusDesktopApp;
  const subscription = useSubscription(egoSummarySubscription, {}, setSummary);
  const liveSpace = subscription.status === "live"
    ? selectBannerSpace(summary, agentId, { showUnassigned: showUnassignedBanner })
    : null;
  const visibleLiveSpace = liveSpace && liveSpace.id !== completedSpaceId ? liveSpace : null;
  const activeRetainedSpace = resolveRetainedBannerSpace(retainedSpace, agentId, summary);
  const space = activeRetainedSpace && activeRetainedSpace.id !== completedSpaceId
    ? activeRetainedSpace
    : visibleLiveSpace;
  const spaceId = space?.id ?? null;
  activeSpaceRef.current = spaceId;
  const autoFocusedSpaceIdsRef = useRef<ReadonlySet<number>>(new Set());

  function isCurrentBannerTarget(targetAgentId: string, targetSpaceId: number): boolean {
    return !unmountedRef.current && isSameBannerTarget(
      { agentId: activeAgentRef.current, spaceId: activeSpaceRef.current },
      { agentId: targetAgentId, spaceId: targetSpaceId },
    );
  }

  useEffect(() => {
    if (completedSpaceId !== null && liveSpace?.id !== completedSpaceId) {
      setCompletedSpaceId(null);
    }
  }, [completedSpaceId, liveSpace?.id]);

  useEffect(() => {
    if (retainedSpace && activeRetainedSpace === null) {
      setRetainedSpace(null);
    }
  }, [activeRetainedSpace, retainedSpace]);

  useEffect(() => {
    if (!activeRetainedSpace || submitting || refreshingCaptcha) { return; }
    if (visibleLiveSpace?.id === activeRetainedSpace.id) {
      setRetainedSpace(null);
      return;
    }
    const timer = setTimeout(() => {
      setRetainedSpace(null);
    }, RETAINED_SPACE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [activeRetainedSpace, refreshingCaptcha, submitting, visibleLiveSpace?.id]);

  useEffect(() => {
    autoFocusedSpaceIdsRef.current = reconcileAutoFocusedSpaces(
      summary,
      autoFocusedSpaceIdsRef.current,
    );
  }, [summary]);

  useEffect(() => {
    if (effectiveMode !== "desktop_app" || !autoFocusDesktopApp) {
      return;
    }
    if (spaceId === null || autoFocusedSpaceIdsRef.current.has(spaceId) || !isWebDocumentFocused()) {
      return;
    }
    autoFocusedSpaceIdsRef.current = new Set([...autoFocusedSpaceIdsRef.current, spaceId]);
    void openWindow({ spaceId }).catch(() => {});
  }, [autoFocusDesktopApp, effectiveMode, openWindow, spaceId]);

  useEffect(() => {
    if (spaceId === null || effectiveMode !== "mobile_stream") {
      setInspected(null);
      setUpdatedNoticeSignature(null);
      return;
    }
    let cancelled = false;
    setInspected((previous) => (previous?.spaceId === spaceId ? previous : null));
    setUpdatedNoticeSignature(null);
    void inspectForm({ spaceId }).then((result) => {
      if (cancelled || !isCurrentBannerTarget(agentId, spaceId)) { return; }
      setInspected({
        spaceId,
        targetId: result.targetId ?? null,
        form: result.form,
        url: result.url ?? "",
        title: result.title ?? "",
      });
    }).catch(() => {
      if (cancelled || !isCurrentBannerTarget(agentId, spaceId)) { return; }
      setInspected({ spaceId, targetId: null, form: null, url: "", title: "" });
    });
    return () => { cancelled = true; };
  }, [agentId, effectiveMode, inspectForm, spaceId]);

  if (!space || effectiveMode === null || effectiveMode === "hidden") { return null; }

  const activeInspection = inspected && inspected.spaceId === space.id ? inspected : null;
  const openLiveScreen = () => openScreen({
    screenId: "browser",
    params: { spaceId: String(space.id), mode: "liveScreen", openToken: `${Date.now()}-${++nextOpenToken}` },
  });

  const desktopSpaceId = space.id;

  async function handleOpenDesktop(): Promise<void> {
    const targetAgentId = agentId;
    const targetSpaceId = desktopSpaceId;
    try {
      const result = await openWindow({ spaceId: targetSpaceId });
      if (!isCurrentBannerTarget(targetAgentId, targetSpaceId)) { return; }
      if (!result.ok) {
        const message = result.reason
          ? translateError(t, result.reason, "desktopOpenFailed")
          : t("desktopOpenFailed");
        toast.error(message);
        openLiveScreen();
      }
    } catch {
      if (!isCurrentBannerTarget(targetAgentId, targetSpaceId)) { return; }
      toast.error(t("desktopOpenFailed"));
      openLiveScreen();
    }
  }

  async function handleInlineSubmit(values: Array<{ id: string; value: string }>): Promise<QuickFillSubmitResult> {
    if (!space || !activeInspection || !activeInspection.form || !activeInspection.targetId) {
      return { ok: false, submitted: false, form: null, url: "", reason: "form_submit_failed" };
    }
    const targetSpace = space;
    const targetAgentId = agentId;
    const targetId = activeInspection.targetId;
    const currentForm = activeInspection.form;
    const submitSeq = ++submitSeqRef.current;
    setSubmitting(true);
    setRetainedSpace({ agentId: targetAgentId, space: targetSpace });
    try {
      const result = await submitForm({
        spaceId: targetSpace.id,
        targetId,
        signature: currentForm.signature,
        values,
        submit: true,
        mode: "inline",
      });
      const resolution = resolveInlineFormSubmit(currentForm, result);
      const isSameTarget = isCurrentBannerTarget(targetAgentId, targetSpace.id);
      if (isSameTarget) {
        if (resolution.completed) {
          setCompletedSpaceId(targetSpace.id);
          setInspected(null);
          setUpdatedNoticeSignature(null);
          setRetainedSpace(null);
          toast.show(t("signedIn"), { variant: "success" });
        } else if (resolution.shouldUpdateForm) {
          setInspected((previous) => (
            previous && previous.spaceId === targetSpace.id
              ? {
                  ...previous,
                  form: resolution.nextForm,
                  url: resolution.nextUrl ?? previous.url,
                }
              : previous
          ));
          setUpdatedNoticeSignature(resolution.updatedNoticeSignature);
          if (result.reason === "form_changed" && !isQuickFillAvailable(resolution.nextForm)) {
            toast.show(t("formUpdated"), { variant: "info" });
          }
        }
      } else if (
        resolution.completed
        && !unmountedRef.current
        && activeAgentRef.current === targetAgentId
      ) {
        toast.show(t("signedIn"), { variant: "success" });
      }
      return result;
    } catch {
      return { ok: false, submitted: false, form: null, url: "", reason: "form_submit_failed" };
    } finally {
      if (!unmountedRef.current && submitSeq === submitSeqRef.current) {
        setSubmitting(false);
      }
    }
  }

  async function handleInlineRefreshCaptcha(): Promise<QuickFillRefreshResult> {
    if (!space || !activeInspection || !activeInspection.form || !activeInspection.targetId) {
      return { ok: false, form: null, reason: "refresh_captcha_failed" };
    }
    const targetSpace = space;
    const targetAgentId = agentId;
    const targetId = activeInspection.targetId;
    const currentForm = activeInspection.form;
    const refreshSeq = ++refreshSeqRef.current;
    setRefreshingCaptcha(true);
    setRetainedSpace({ agentId: targetAgentId, space: targetSpace });
    try {
      const result = await refreshCaptcha({
        spaceId: targetSpace.id,
        targetId,
        signature: currentForm.signature,
        mode: "inline",
      });
      const isSameTarget = isCurrentBannerTarget(targetAgentId, targetSpace.id);
      if (isSameTarget && (result.ok || result.reason === "form_changed")) {
        setInspected((previous) => (
          previous && previous.spaceId === targetSpace.id
            ? {
                ...previous,
                form: result.form,
                url: result.url || previous.url,
              }
            : previous
        ));
        if (result.reason === "form_changed") {
          setUpdatedNoticeSignature(isQuickFillAvailable(result.form) ? result.form.signature : null);
          if (!isQuickFillAvailable(result.form)) {
            toast.show(t("formUpdated"), { variant: "info" });
          }
        }
      }
      return result;
    } catch {
      return { ok: false, form: null, reason: "refresh_captcha_failed" };
    } finally {
      if (!unmountedRef.current && refreshSeq === refreshSeqRef.current) {
        setRefreshingCaptcha(false);
      }
    }
  }

  const colors = theme.colors;

  if (effectiveMode === "desktop_app") {
    const desktopLabel = space.name || t("title");
    return (
      <View style={{
        flexDirection: "row", alignItems: "center", gap: 10, marginHorizontal: 8, marginVertical: 6,
        padding: 10, paddingLeft: 14, borderRadius: 12,
        backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1,
      }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.statusWarning }} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
            {desktopLabel}
          </Text>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {t("waiting")}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("openDesktopApp") + " " + desktopLabel}
          onPress={() => { void handleOpenDesktop(); }}
          style={({ pressed }) => ({
            minHeight: 36, paddingHorizontal: 14, borderRadius: 18,
            backgroundColor: colors.accent, justifyContent: "center", opacity: pressed ? 0.8 : 1,
          })}
        >
          <Text style={{ color: colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
            {t("openDesktopApp")}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("remoteView") + " " + desktopLabel}
          onPress={openLiveScreen}
          style={({ pressed }) => ({
            minHeight: 36, justifyContent: "center", paddingHorizontal: 6, opacity: pressed ? 0.6 : 1,
          })}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
            {t("remoteView")}
          </Text>
        </Pressable>
      </View>
    );
  }

  if (activeInspection && activeInspection.targetId && isQuickFillAvailable(activeInspection.form)) {
    return (
      <View style={{ marginHorizontal: 8, marginVertical: 6 }}>
        <QuickFillCard
          key={activeInspection.form.signature}
          variant="inline"
          theme={theme}
          url={activeInspection.url}
          title={activeInspection.title || space.name}
          form={activeInspection.form}
          disabled={subscription.status !== "live" && !activeRetainedSpace}
          initialNotice={updatedNoticeSignature === activeInspection.form.signature ? t("formUpdated") : null}
          onClearNotice={() => setUpdatedNoticeSignature(null)}
          onSubmit={handleInlineSubmit}
          onRefreshCaptcha={handleInlineRefreshCaptcha}
          onSwitchToLiveScreen={openLiveScreen}
        />
      </View>
    );
  }

  const inspectedUrl = activeInspection?.url ?? "";
  const isHttps = HTTPS_SCHEME_RE.test(inspectedUrl);
  const label = (inspectedUrl ? hostnameFrom(inspectedUrl) : "") || space.name || t("title");

  return (
    <View style={{
      flexDirection: "row", alignItems: "center", gap: 10, marginHorizontal: 8, marginVertical: 6,
      padding: 10, paddingLeft: 14, borderRadius: 12,
      backgroundColor: colors.surface1, borderColor: colors.statusWarning, borderWidth: 1,
    }}>
      {isHttps ? (
        <Icon name="Lock" size={14} color={colors.statusSuccess} />
      ) : (
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.statusWarning }} />
      )}
      <View style={{ flex: 1, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>
          {label}
        </Text>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {t("waiting")}
        </Text>
      </View>
      <Pressable accessibilityRole="button" accessibilityLabel={t("openScreen") + " " + label}
        onPress={openLiveScreen}
        style={({ pressed }) => ({
          minHeight: 36, paddingHorizontal: 14, borderRadius: 18,
          backgroundColor: colors.accent, justifyContent: "center", opacity: pressed ? 0.8 : 1,
        })}>
        <Text style={{ color: colors.accentForeground, fontSize: 13, fontWeight: "600" }}>
          {t("openScreen")}
        </Text>
      </Pressable>
    </View>
  );
}
