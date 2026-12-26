import { useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, Text, View } from "react-native";
import { useRpc, useSubscription, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import {
  egoEmulationRpc, egoFormInspectRpc, egoFormRefreshCaptchaRpc, egoFormSubmitRpc, egoInputRpc, egoNavigateRpc, egoSpaceCloseRpc,
  egoSpaceControlRpc, egoSpaceCreateRpc, egoStatusRpc, egoStreamSubscription,
  egoSummarySubscription, egoTabActionRpc, egoTabsListRpc,
  type EgoFocusedInput, type EgoInputEvent, type EgoStreamEvent, type EgoSummaryEvent, type EgoTab,
} from "../shared/contracts";
import {
  createInitialHybridState, isQuickFillAvailable, markLiveScreenInteracted, parseHybridModeParam,
  reconcileFormSubmit, reconcileHybridForm, resolveHybridMode, selectHybridMode,
  type HybridModeState, type HybridViewMode,
} from "../shared/hybrid";
import { WHEEL_THROTTLE_MS } from "../shared/gestures";
import { createCoalescingScheduler, type CoalescingScheduler } from "../shared/input-scheduler";
import { BrowserHeader } from "./browser-header";
import { DialogOverlay } from "./dialog-overlay";
import { InputBar } from "./input-bar";
import type en from "./locales/en.json";
import { messages, translateError } from "./messages";
import { QuickFillCard, type QuickFillRefreshResult, type QuickFillSubmitResult } from "./quick-fill-card";
import { selectedSpaceTitle } from "./space-labels";
import { SpacesList } from "./spaces-list";
import { TabsModal } from "./tabs-modal";
import { useKeyboardInset } from "./use-keyboard-inset";
import { useViewportEmulation } from "./use-viewport-emulation";
import { Viewport, type ViewportProps } from "./viewport";

type PageState = Extract<EgoStreamEvent, { type: "state" }>;
type Screen = Pick<PluginScreenProps, "theme" | "layout">;

const INPUT_BAR_HEIGHT_PIXELS = 52;
const COMPACT_STREAM_MAX_WIDTH = 1440;
const COMPACT_STREAM_MAX_HEIGHT = 2600;
const DESKTOP_STREAM_MAX_WIDTH = 1920;
const DESKTOP_STREAM_MAX_HEIGHT = 1440;
const DIRECT_LIVE_SCREEN_INPUT_KINDS = new Set<EgoInputEvent["kind"]>([
  "tap",
  "doubleTap",
  "insertText",
  "textDelta",
  "keyPress",
]);

const NAVIGATION_ERROR_KEYS: Readonly<Record<string, keyof typeof en>> = {
  invalid_scheme: "navInvalidScheme",
  invalid_url: "navInvalidUrl",
  userinfo_forbidden: "navUserinfoForbidden",
  invalid_host_encoding: "navInvalidHostEncoding",
  invalid_ipv4: "navInvalidIpv4",
  invalid_input: "navInvalidInput",
  control_lease_required: "navControlLeaseRequired",
  target_id_required: "navTargetIdRequired",
  url_required: "navUrlRequired",
  no_history_entry: "navNoHistoryEntry",
};

function useAction(initialBusy: boolean) {
  const [busy, setBusy] = useState(initialBusy);
  const toast = useToast();
  const { t } = useTranslation(messages);
  const currentToast = useRef(toast);
  currentToast.current = toast;
  const currentT = useRef(t);
  currentT.current = t;
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    catch (error) {
      currentToast.current.error(translateError(currentT.current, error, "requestFailed"));
    }
    finally { setBusy(false); }
  }, []);
  return { busy, run };
}

type InputRpcResult = {
  readonly ok: boolean;
  readonly reason: string | null;
  readonly focusedInput?: EgoFocusedInput | null;
};

function inputFailureKey(reason: string | null | undefined): "errorOverloaded" | "errorTimeout" | "inputFailed" | null {
  if (reason === "space_control_changed") {
    return null;
  }
  if (reason === "input_overloaded") {
    return "errorOverloaded";
  }
  if (reason === "input_timeout") {
    return "errorTimeout";
  }
  return "inputFailed";
}

type BrowserScreenProps = PluginScreenProps & {
  onTitleChange?: (title: string | null) => void;
};

export function BrowserScreen({ theme, layout, params, onTitleChange }: BrowserScreenProps) {
  const { t } = useTranslation(messages);
  const { busy, run } = useAction(false);
  const status = useRpc(egoStatusRpc);
  const createSpace = useRpc(egoSpaceCreateRpc);
  const closeSpace = useRpc(egoSpaceCloseRpc);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [summary, setSummary] = useState<EgoSummaryEvent | null>(null);
  const [spaceId, setSpaceId] = useState<number | null>(null);
  const [initialMode, setInitialMode] = useState<HybridViewMode | null>(null);
  const [modeRequestSeq, setModeRequestSeq] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  const mountedRef = useRef(true);
  const statusCheckSeqRef = useRef(0);
  useSubscription(egoSummarySubscription, {}, setSummary);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      statusCheckSeqRef.current += 1;
    };
  }, []);

  const recheckStatus = useCallback(() => {
    const seq = ++statusCheckSeqRef.current;
    setChecking(true);
    void status({}).then((result) => {
      if (mountedRef.current && statusCheckSeqRef.current === seq) {
        setAvailable(result.available);
      }
    }).catch(() => {
      if (mountedRef.current && statusCheckSeqRef.current === seq) {
        setAvailable(false);
      }
    }).finally(() => {
      if (mountedRef.current && statusCheckSeqRef.current === seq) {
        setChecking(false);
      }
    });
  }, [status]);

  useEffect(() => {
    recheckStatus();
  }, [recheckStatus]);

  useEffect(() => {
    if (summary?.available === true && available !== true) {
      statusCheckSeqRef.current += 1;
      setAvailable(true);
      setChecking(false);
    }
  }, [summary?.available, available]);

  const title = selectedSpaceTitle(summary, spaceId);
  useEffect(() => { onTitleChange?.(title); }, [onTitleChange, title]);
  useEffect(() => () => onTitleChange?.(null), [onTitleChange]);

  const lastParamsKeyRef = useRef<string | null>(null);
  const paramSpaceId = params?.spaceId;
  const paramMode = params?.mode;
  const paramOpenToken = params?.openToken;

  useEffect(() => {
    const id = Number(paramSpaceId);
    if (!paramSpaceId || !Number.isSafeInteger(id) || id < 0) {
      return;
    }
    const key = `${id}:${paramMode ?? ""}:${paramOpenToken ?? ""}`;
    if (lastParamsKeyRef.current === key) {
      return;
    }
    lastParamsKeyRef.current = key;
    setSpaceId(id);
    setInitialMode(parseHybridModeParam(paramMode));
    setModeRequestSeq((value) => value + 1);
  }, [paramSpaceId, paramMode, paramOpenToken]);

  if (available === null) { return <Loading />; }
  if (!available) {
    return (
      <View style={{
        flex: 1, alignItems: "center", justifyContent: "center", gap: 12,
        paddingHorizontal: 24, backgroundColor: theme.colors.surface0,
      }}>
        <Icon name="Globe" size={28} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted, textAlign: "center" }}>{t("notAvailable")}</Text>
        <Pressable
          onPress={recheckStatus}
          disabled={checking}
          accessibilityRole="button"
          accessibilityState={{ disabled: checking, busy: checking }}
          style={{
            minHeight: 44, justifyContent: "center", paddingHorizontal: 18,
            backgroundColor: theme.colors.accent, borderRadius: 22,
            opacity: checking ? 0.6 : 1,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontWeight: "600" }}>
            {checking ? t("statusChecking") : t("retry")}
          </Text>
        </Pressable>
      </View>
    );
  }
  if (spaceId !== null) {
    return (
      <BrowserSession key={spaceId} spaceId={spaceId} initialMode={initialMode}
        initialModeSeq={modeRequestSeq} theme={theme} layout={layout}
        onBack={(controlled) => { setActive(controlled ? spaceId : null); setSpaceId(null); setInitialMode(null); }} />
    );
  }
  if (!summary || !summary.available) { return <Loading />; }
  const spaces = summary.spaces.length ? summary.spaces : summary.waitingSpaces.map((space) => ({
    ...space, ownership: "agentDelegatedToUser" as const,
  }));
  return (
    <SpacesList theme={theme} compact={layout.compact} spaces={spaces} activeSpaceId={active}
      busy={busy} onSelect={(id) => { setInitialMode(null); setSpaceId(id); }}
      onCreate={(name) => void run(async () => {
        const agentId = params?.agentId;
        const result = await createSpace({ name, ...(agentId ? { agentId } : {}) });
        setInitialMode(null);
        setSpaceId(result.space.id);
      })}
      onClose={(id) => void run(async () => {
        await closeSpace({ spaceId: id });
        if (id === active) { setActive(null); }
      })} />
  );
}

interface SessionProps extends Screen {
  spaceId: number;
  initialMode: HybridViewMode | null;
  initialModeSeq: number;
  onBack(controlled: boolean): void;
}

function BrowserSession({ spaceId, initialMode, initialModeSeq, theme, layout, onBack }: SessionProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const control = useRpc(egoSpaceControlRpc);
  const listTabs = useRpc(egoTabsListRpc);
  const changeTab = useRpc(egoTabActionRpc);
  const navigate = useRpc(egoNavigateRpc);
  const sendInput = useRpc(egoInputRpc);
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;
  const emulate = useRpc(egoEmulationRpc);
  const inspectForm = useRpc(egoFormInspectRpc);
  const refreshCaptcha = useRpc(egoFormRefreshCaptchaRpc);
  const submitForm = useRpc(egoFormSubmitRpc);
  const keyboard = useKeyboardInset();

  const [controlled, setControlled] = useState(false);
  const { busy, run } = useAction(true);
  const [targetId, setTarget] = useState<string | null>(null);
  const [tabs, setTabs] = useState<EgoTab[]>([]);
  const [showTabs, setShowTabs] = useState(false);
  const [page, setPage] = useState<PageState | null>(null);
  const [focus, setFocus] = useState<EgoFocusedInput | null>(null);
  const [focusResetSeq, setFocusResetSeq] = useState(0);
  const [zoomReset, setZoomReset] = useState(0);
  const [hybridState, setHybridState] = useState<HybridModeState>(() => createInitialHybridState(initialMode));
  const [updatedNoticeSignature, setUpdatedNoticeSignature] = useState<string | null>(null);

  const latestTap = useRef(0);
  const controlledRef = useRef(false);
  controlledRef.current = controlled;
  const releaseStartedRef = useRef(false);
  const initialModeRef = useRef(initialMode);
  initialModeRef.current = initialMode;
  const activeTargetRef = useRef<string | null>(null);
  activeTargetRef.current = targetId;
  const mountedRef = useRef(true);
  const inputSchedulerRef = useRef<CoalescingScheduler<EgoInputEvent, InputRpcResult | null> | null>(null);
  if (!inputSchedulerRef.current) {
    inputSchedulerRef.current = createCoalescingScheduler<EgoInputEvent, InputRpcResult | null>({
      send: async (event) => {
        const currentTarget = activeTargetRef.current;
        if (!controlledRef.current || !currentTarget) {
          return null;
        }
        return await sendInputRef.current({ spaceId, targetId: currentTarget, event });
      },
      isContinuous: (event) => event.kind === "wheel",
      mergeContinuous: (previous, next) => {
        if (previous.kind !== "wheel" || next.kind !== "wheel") {
          return null;
        }
        const merged: Extract<EgoInputEvent, { kind: "wheel" }> = {
          kind: "wheel",
          deltaX: previous.deltaX + next.deltaX,
          deltaY: previous.deltaY + next.deltaY,
        };
        if (typeof next.x === "number" && typeof next.y === "number") {
          merged.x = next.x;
          merged.y = next.y;
        } else if (typeof previous.x === "number" && typeof previous.y === "number") {
          merged.x = previous.x;
          merged.y = previous.y;
        }
        return merged;
      },
      throttleMs: WHEEL_THROTTLE_MS,
      maxPending: 16,
    });
  }
  useEffect(() => {
    inputSchedulerRef.current?.reset();
  }, [targetId]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inputSchedulerRef.current?.dispose();
      inputSchedulerRef.current = null;
    };
  }, []);
  const lastPageRef = useRef<{ url: string; formSignature: string | null }>({ url: "", formSignature: null });
  const hybridStateRef = useRef(hybridState);
  hybridStateRef.current = hybridState;
  const pageRef = useRef(page);
  pageRef.current = page;
  const prevDialogRef = useRef(false);

  const currentForm = page?.form ?? null;
  const showModeToggle = isQuickFillAvailable(currentForm);
  const activeMode = resolveHybridMode(hybridState, currentForm);

  useEffect(() => {
    if (!initialMode) { return; }
    const current = pageRef.current?.form ?? null;
    setHybridState(
      isQuickFillAvailable(current)
        ? selectHybridMode(current, initialMode)
        : createInitialHybridState(initialMode),
    );
  }, [initialMode, initialModeSeq]);

  const viewportEmulation = useViewportEmulation({
    spaceId,
    targetId,
    controlled: controlled && activeMode === "liveScreen" && page !== null && !page.dialog,
    compact: layout.compact,
    keyboardVisible: keyboard.visible,
    emulate,
  });

  const previousModeRef = useRef<HybridViewMode>(activeMode);
  useEffect(() => {
    if (previousModeRef.current === "liveScreen" && activeMode !== "liveScreen") {
      viewportEmulation.resetTargetEmulation();
    }
    previousModeRef.current = activeMode;
  }, [activeMode, viewportEmulation.resetTargetEmulation]);

  useEffect(() => {
    const lifecycle = { cancelled: false };
    void run(async () => {
      const taken = await control({ spaceId, action: "take" });
      if (!taken.ok) { return; }
      if (lifecycle.cancelled) {
        if (!releaseStartedRef.current) {
          releaseStartedRef.current = true;
          void control({ spaceId, action: "release" }).catch(() => {});
        }
        return;
      }
      releaseStartedRef.current = false;
      controlledRef.current = true;
      setControlled(true);
      const result = await listTabs({ spaceId });
      if (lifecycle.cancelled) { return; }
      setTabs(result.tabs);
      const nextTarget = result.activeTargetId ?? result.tabs[0]?.targetId ?? null;
      if (nextTarget && initialModeRef.current !== "liveScreen") {
        const inspected = await inspectForm({ spaceId, targetId: nextTarget }).catch(() => null);
        if (lifecycle.cancelled) { return; }
        if (inspected && isQuickFillAvailable(inspected.form)) {
          const activeTab = result.tabs.find((tab) => tab.targetId === nextTarget);
          const seededPage: PageState = {
            type: "state",
            url: inspected.url || activeTab?.url || "",
            title: inspected.title || activeTab?.title || "",
            canGoBack: false,
            canGoForward: false,
            tabs: result.tabs,
            activeTargetId: nextTarget,
            dialog: null,
            emulation: null,
            controlled: true,
            ownership: "user",
            form: inspected.form,
          };
          lastPageRef.current = { url: seededPage.url, formSignature: inspected.form.signature };
          setPage(seededPage);
          setHybridState((previous) => reconcileHybridForm(previous, inspected.form).state);
        }
      }
      setTarget(nextTarget);
    });
    return () => {
      lifecycle.cancelled = true;
      latestTap.current += 1;
      if (controlledRef.current && !releaseStartedRef.current) {
        controlledRef.current = false;
        releaseStartedRef.current = true;
        void control({ spaceId, action: "release" }).catch(() => {});
      }
    };
  }, [control, inspectForm, listTabs, run, spaceId]);

  function tabAction(action: "create" | "activate" | "close", tab?: EgoTab) {
    if (!controlled || busy) { return; }
    void run(async () => {
      const result = await changeTab({ spaceId, action, targetId: tab?.targetId });
      setTabs(result.tabs);
      const next = action === "close" && tab?.targetId !== targetId ? targetId
        : action !== "close" && result.targetId ? result.targetId
        : result.activeTargetId ?? result.tabs[0]?.targetId ?? null;
      if (next !== targetId) {
        latestTap.current += 1;
        inputSchedulerRef.current?.reset();
        viewportEmulation.resetTargetEmulation();
        prevDialogRef.current = false;
        lastPageRef.current = { url: "", formSignature: null };
        setFocus(null);
        setFocusResetSeq((value) => value + 1);
        setPage(null);
        setHybridState(
          createInitialHybridState(hybridStateRef.current.preferredMode === "liveScreen" ? "liveScreen" : null),
        );
        setUpdatedNoticeSignature(null);
        setTarget(next);
      }
    });
  }

  async function handleInput(event: EgoInputEvent) {
    if (!controlled || !targetId) { return false; }
    const requestedTarget = targetId;
    const canNotify = () => mountedRef.current
      && !releaseStartedRef.current
      && controlledRef.current
      && activeTargetRef.current === requestedTarget;
    if (event.kind === "dialog") {
      try {
        // Dialog dismissal must bypass the scheduler: a tap/keyPress that opened
        // the dialog holds its CDP response until Page.handleJavaScriptDialog runs.
        const result = await sendInputRef.current({ spaceId, targetId, event });
        if (result.ok) {
          return true;
        }
        const key = inputFailureKey(result.reason);
        if (key && canNotify()) {
          toast.error(t(key));
        }
        return false;
      } catch (error) {
        if (canNotify()) {
          toast.error(translateError(t, error, "inputFailed"));
        }
        return false;
      }
    }
    if (activeMode === "liveScreen" && DIRECT_LIVE_SCREEN_INPUT_KINDS.has(event.kind)) {
      setHybridState((prev) => markLiveScreenInteracted(prev));
    }
    const isTap = event.kind === "tap" || event.kind === "doubleTap";
    const tracksFocus = isTap || (event.kind === "keyPress" && event.key === "Tab");
    if (isTap) { setFocusResetSeq((value) => value + 1); }
    const request = tracksFocus ? ++latestTap.current : null;
    const scheduler = inputSchedulerRef.current;
    if (!scheduler) {
      return false;
    }
    let result: InputRpcResult | null = null;
    try {
      const outcome = await scheduler.enqueue(event);
      if (outcome.status === "reset") {
        return false;
      }
      if (outcome.status === "overloaded") {
        if (event.kind !== "wheel" && canNotify()) {
          toast.error(t("errorOverloaded"));
        }
        return false;
      }
      result = outcome.value;
    } catch (error) {
      if (event.kind !== "wheel" && canNotify()) {
        toast.error(translateError(t, error, "inputFailed"));
      }
      return false;
    }
    if (result?.ok === true) {
      if (request !== null && request === latestTap.current && result.focusedInput) {
        setFocus(result.focusedInput);
      }
      return true;
    }
    if (event.kind !== "wheel" && canNotify()) {
      const key = inputFailureKey(result?.reason);
      if (key) {
        toast.error(t(key));
      }
    }
    return false;
  }

  function go(action: "goto" | "back" | "forward" | "reload", url?: string) {
    if (!targetId) { return; }
    latestTap.current += 1;
    setFocus(null);
    setFocusResetSeq((value) => value + 1);
    void run(async () => {
      const result = await navigate({ spaceId, targetId, action, url });
      if (!result.ok) {
        const key = result.reason ? NAVIGATION_ERROR_KEYS[result.reason] : undefined;
        toast.error(key ? t(key) : t("navigationFailed"));
      }
    });
  }

  const resetTargetEmulation = viewportEmulation.resetTargetEmulation;
  const handlePage = useCallback((state: PageState) => {
    const nextSignature = state.form?.signature ?? null;
    const hadDialog = prevDialogRef.current;
    const hasDialog = Boolean(state.dialog);
    prevDialogRef.current = hasDialog;
    const dialogOpened = !hadDialog && hasDialog;
    const dialogClosed = hadDialog && !hasDialog;
    if (dialogOpened) {
      resetTargetEmulation();
      if (state.dialog?.kind !== "prompt") {
        Keyboard.dismiss();
      }
    } else if (dialogClosed && state.emulation !== "mobile") {
      resetTargetEmulation();
    }
    if (lastPageRef.current.url !== state.url || lastPageRef.current.formSignature !== nextSignature || dialogOpened) {
      lastPageRef.current = { url: state.url, formSignature: nextSignature };
      latestTap.current += 1;
      setFocus(null);
      setFocusResetSeq((value) => value + 1);
    }
    setPage(state);
    if (state.tabs.length > 0) { setTabs(state.tabs); }
    setHybridState((previous) => reconcileHybridForm(previous, state.form).state);
    setUpdatedNoticeSignature((previous) => (previous && previous === nextSignature ? previous : null));
  }, [resetTargetEmulation]);

  function handleModeChange(nextMode: HybridViewMode) {
    Keyboard.dismiss();
    latestTap.current += 1;
    setFocus(null);
    setFocusResetSeq((value) => value + 1);
    setHybridState(selectHybridMode(currentForm, nextMode));
  }

  async function handleFormSubmit(values: Array<{ id: string; value: string }>): Promise<QuickFillSubmitResult> {
    const submittedTargetId = targetId;
    const signature = currentForm?.signature ?? "";
    if (!controlled || !submittedTargetId || !signature) {
      return { ok: false, submitted: false, form: null, url: "", reason: "control lease required" };
    }
    const result = await submitForm({ spaceId, targetId: submittedTargetId, signature, values, submit: true });
    if (activeTargetRef.current !== submittedTargetId) {
      return { ok: false, submitted: false, form: null, url: "", reason: "stale_target" };
    }
    const reconciled = reconcileFormSubmit(hybridStateRef.current, pageRef.current?.form ?? null, result);
    if (reconciled.shouldApplyPageUpdate) {
      setPage((previous) => (previous
        ? { ...previous, form: reconciled.nextForm, url: reconciled.nextUrl ?? previous.url }
        : previous));
      setHybridState(reconciled.nextHybridState);
      setUpdatedNoticeSignature(reconciled.updatedNoticeSignature);
    }
    return result;
  }

  async function handleRefreshCaptcha(): Promise<QuickFillRefreshResult> {
    const submittedTargetId = targetId;
    const signature = currentForm?.signature ?? "";
    if (!controlled || !submittedTargetId || !signature) {
      return { ok: false, form: null, reason: "control lease required" };
    }
    const result = await refreshCaptcha({ spaceId, targetId: submittedTargetId, signature, mode: "controlled" });
    if (activeTargetRef.current !== submittedTargetId) {
      return { ok: false, form: null, reason: "stale_target" };
    }
    if (result.ok || result.reason === "form_changed") {
      setPage((previous) => (previous
        ? { ...previous, form: result.form, url: result.url || previous.url }
        : previous));
      setHybridState((previous) => reconcileHybridForm(previous, result.form).state);
      if (result.reason === "form_changed") {
        setUpdatedNoticeSignature(isQuickFillAvailable(result.form) ? result.form.signature : null);
      }
    }
    return result;
  }

  const newTab = () => tabAction("create");
  return (
    <View ref={keyboard.containerRef} collapsable={false} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <BrowserHeader theme={theme} title={page?.title ?? ""} url={page?.url ?? ""}
        tabCount={tabs.length} controlled={controlled} busy={busy}
        showModeToggle={showModeToggle} mode={activeMode} onModeChange={handleModeChange}
        onBack={() => onBack(false)} onTabs={() => setShowTabs(true)}
        onDone={() => void run(async () => {
          if (releaseStartedRef.current) { return; }
          releaseStartedRef.current = true;
          try {
            const result = await control({ spaceId, action: "release", releaseMode: "hand_to_agent" });
            if (result.ok) {
              latestTap.current += 1;
              setFocus(null);
              controlledRef.current = false;
              setControlled(false);
              onBack(false);
              return;
            }
            releaseStartedRef.current = false;
          } catch (error) {
            releaseStartedRef.current = false;
            throw error;
          }
        })} />

      <View style={{ flex: 1, position: "relative" }}>
        {activeMode === "liveScreen" && (
          targetId ? (
            <View style={{ flex: 1, marginBottom: INPUT_BAR_HEIGHT_PIXELS }}>
              <StreamViewport key={targetId} spaceId={spaceId} targetId={targetId} layout={layout}
                theme={theme} controlled={controlled} resetKey={String(zoomReset)}
                onInput={handleInput} onPage={handlePage} onSizeChange={viewportEmulation.onViewportSize} />
            </View>
          ) : busy ? (
            <View style={{ flex: 1, marginBottom: INPUT_BAR_HEIGHT_PIXELS }}><Loading /></View>
          ) : (
            <View style={{ flex: 1, marginBottom: INPUT_BAR_HEIGHT_PIXELS, alignItems: "center", justifyContent: "center" }}>
              {controlled && (
                <Pressable onPress={newTab} accessibilityRole="button" style={{
                  minHeight: 44, justifyContent: "center", paddingHorizontal: 18,
                  backgroundColor: theme.colors.accent, borderRadius: 22,
                }}>
                  <Text style={{ color: theme.colors.accentForeground }}>{t("newTab")}</Text>
                </Pressable>
              )}
            </View>
          )
        )}

        {activeMode === "liveScreen" && (
          <View style={{ position: "absolute", left: 0, right: 0, bottom: keyboard.inset }}>
            <InputBar key={targetId + ":" + controlled} theme={theme} compact={layout.compact}
              disabled={busy || !controlled || !targetId || Boolean(page?.dialog)} canGoBack={Boolean(page?.canGoBack)}
              canGoForward={Boolean(page?.canGoForward)} currentUrl={page?.url ?? ""}
              emulation={page?.emulation ?? null} focusedInput={focus} focusResetSeq={focusResetSeq}
              onInput={handleInput} onNavigate={go} onGo={(url) => go("goto", url)} onNewTab={newTab}
              onToggleEmulation={(preset) => void run(() => viewportEmulation.toggleEmulation(preset))}
              onResetZoom={() => setZoomReset((value) => value + 1)}
              onCancelPendingFocus={() => { latestTap.current += 1; }} />
          </View>
        )}

        {activeMode === "quickFill" && currentForm && (
          <View style={{
            position: "absolute", top: 0, left: 0, right: 0, bottom: 0,
            backgroundColor: theme.colors.surface0, paddingBottom: keyboard.inset,
          }}>
            <QuickFillCard key={currentForm.signature} theme={theme} url={page?.url ?? ""}
              title={page?.title ?? ""} form={currentForm} disabled={busy || !controlled || !targetId}
              initialNotice={updatedNoticeSignature === currentForm.signature ? t("formUpdated") : null}
              onClearNotice={() => setUpdatedNoticeSignature(null)}
              onSubmit={handleFormSubmit} onRefreshCaptcha={handleRefreshCaptcha}
              onSwitchToLiveScreen={() => handleModeChange("liveScreen")} />
          </View>
        )}
      </View>

      {controlled && page?.dialog && (
        <DialogOverlay
          key={`${page.dialog.kind}:${page.dialog.message}:${page.dialog.defaultValue ?? ""}`}
          theme={theme}
          dialog={page.dialog}
          onInput={handleInput}
        />
      )}
      <TabsModal visible={showTabs} theme={theme} tabs={tabs} activeTargetId={targetId}
        disabled={busy || !controlled} onClose={() => setShowTabs(false)} onNewTab={newTab}
        onSelect={(tab) => tabAction("activate", tab)} onCloseTab={(tab) => tabAction("close", tab)} />
    </View>
  );
}

interface StreamProps extends Screen, Pick<ViewportProps, "controlled" | "resetKey" | "onInput" | "onSizeChange"> {
  spaceId: number;
  targetId: string;
  onPage(page: PageState): void;
}

/** Keep frame-rate updates local so they never rerender the dock or interrupt typing. */
function StreamViewport({ spaceId, targetId, layout, onPage, ...props }: StreamProps) {
  const toast = useToast();
  const { t } = useTranslation(messages);
  const [frame, setFrame] = useState<ViewportProps["frame"]>(null);
  useSubscription(egoStreamSubscription, {
    spaceId, targetId, quality: "medium",
    maxWidth: layout.compact ? COMPACT_STREAM_MAX_WIDTH : DESKTOP_STREAM_MAX_WIDTH,
    maxHeight: layout.compact ? COMPACT_STREAM_MAX_HEIGHT : DESKTOP_STREAM_MAX_HEIGHT,
  }, (event) => {
    if (event.type === "frame") {
      setFrame((previous) => ({
        dataBase64: event.dataBase64, mimeType: event.mimeType,
        width: event.width || previous?.width || 0, height: event.height || previous?.height || 0,
      }));
    } else if (event.type === "state") { onPage(event); }
    else { toast.error(translateError(t, event.message, "streamError")); }
  });
  return <Viewport {...props} frame={frame} compact={layout.compact} />;
}
