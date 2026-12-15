import { useCallback, useEffect, useRef, useState } from "react";
import { KeyboardAvoidingView, Platform, Pressable, Text, View } from "react-native";
import { useRpc, useSubscription, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import {
  egoEmulationRpc, egoInputRpc, egoNavigateRpc, egoSpaceCloseRpc, egoSpaceControlRpc,
  egoSpaceCreateRpc, egoStatusRpc, egoStreamSubscription, egoSummarySubscription,
  egoTabActionRpc, egoTabsListRpc,
  type EgoFocusedInput, type EgoInputEvent, type EgoStreamEvent, type EgoSummaryEvent, type EgoTab,
} from "../shared/contracts";
import { BrowserHeader } from "./browser-header";
import { DialogOverlay } from "./dialog-overlay";
import { InputBar } from "./input-bar";
import { messages } from "./messages";
import { SpacesList } from "./spaces-list";
import { TabsModal } from "./tabs-modal";
import { Viewport, type ViewportProps } from "./viewport";

type PageState = Extract<EgoStreamEvent, { type: "state" }>;
type Screen = Pick<PluginScreenProps, "theme" | "layout">;

function useAction(initialBusy: boolean) {
  const [busy, setBusy] = useState(initialBusy);
  const toast = useToast();
  const currentToast = useRef(toast);
  currentToast.current = toast;
  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    try { await action(); }
    catch (error) { currentToast.current.error(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }, []);
  return { busy, run };
}

export function BrowserScreen({ theme, layout, params }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const { busy, run } = useAction(false);
  const status = useRpc(egoStatusRpc);
  const createSpace = useRpc(egoSpaceCreateRpc);
  const closeSpace = useRpc(egoSpaceCloseRpc);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [summary, setSummary] = useState<EgoSummaryEvent | null>(null);
  const [spaceId, setSpaceId] = useState<number | null>(null);
  const [active, setActive] = useState<number | null>(null);
  useSubscription(egoSummarySubscription, {}, setSummary);

  useEffect(() => {
    let cancelled = false;
    void status({}).then(result => {
      if (!cancelled) setAvailable(result.available);
    }).catch(() => { if (!cancelled) setAvailable(false); });
    return () => { cancelled = true; };
  }, [status]);

  useEffect(() => {
    const id = Number(params?.spaceId);
    if (params?.spaceId && Number.isSafeInteger(id) && id >= 0) setSpaceId(id);
  }, [params?.spaceId]);

  if (available === null) return <Loading />;
  if (!available) {
    return (
      <View style={{
        flex: 1, alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: theme.colors.surface0,
      }}>
        <Icon name="Globe" size={28} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted }}>{t("notAvailable")}</Text>
      </View>
    );
  }
  if (spaceId !== null) {
    return (
      <BrowserSession key={spaceId} spaceId={spaceId} theme={theme} layout={layout}
        onBack={controlled => {
          setActive(controlled ? spaceId : null);
          setSpaceId(null);
        }} />
    );
  }

  if (!summary) return <Loading />;
  const spaces = summary.spaces.length ? summary.spaces : summary.waitingSpaces.map(space => ({
    ...space, ownership: "agentDelegatedToUser" as const,
  }));
  return (
    <SpacesList theme={theme} compact={layout.compact} spaces={spaces} activeSpaceId={active}
      busy={busy} onSelect={setSpaceId}
      onCreate={name => void run(async () => {
        const result = await createSpace({ name });
        setSpaceId(result.space.id);
      })}
      onClose={id => void run(async () => {
        await closeSpace({ spaceId: id });
        if (id === active) setActive(null);
      })} />
  );
}

interface SessionProps extends Screen {
  spaceId: number;
  onBack(controlled: boolean): void;
}

function BrowserSession({ spaceId, theme, layout, onBack }: SessionProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const control = useRpc(egoSpaceControlRpc);
  const listTabs = useRpc(egoTabsListRpc);
  const changeTab = useRpc(egoTabActionRpc);
  const navigate = useRpc(egoNavigateRpc);
  const sendInput = useRpc(egoInputRpc);
  const emulate = useRpc(egoEmulationRpc);
  const [controlled, setControlled] = useState(false);
  const { busy, run } = useAction(true);
  const [targetId, setTarget] = useState<string | null>(null);
  const [tabs, setTabs] = useState<EgoTab[]>([]);
  const [showTabs, setShowTabs] = useState(false);
  const [page, setPage] = useState<PageState | null>(null);
  const [focus, setFocus] = useState<EgoFocusedInput | null>(null);
  const [zoomReset, setZoomReset] = useState(0);
  const latestTap = useRef(0);
  const preferred = useRef<"mobile" | "desktop" | null>(null);

  useEffect(() => {
    let cancelled = false;
    void run(async () => {
      const taken = await control({ spaceId, action: "take" });
      if (cancelled || !taken.ok) return;
      setControlled(true);
      const result = await listTabs({ spaceId });
      if (cancelled) return;
      setTabs(result.tabs);
      setTarget(result.activeTargetId ?? result.tabs[0]?.targetId ?? null);
    });
    return () => { cancelled = true; latestTap.current++; };
  }, [control, listTabs, run, spaceId]);

  useEffect(() => {
    if (!controlled || !targetId) return;
    const preset = preferred.current ?? (layout.compact ? "mobile" : null);
    if (preset) void emulate({ spaceId, targetId, preset }).catch(() => {});
  }, [controlled, targetId, spaceId, layout.compact, emulate]);

  function tabAction(action: "create" | "activate" | "close", tab?: EgoTab) {
    if (!controlled || busy) return;
    void run(async () => {
      const result = await changeTab({ spaceId, action, targetId: tab?.targetId });
      setTabs(result.tabs);
      const next = action === "close" && tab?.targetId !== targetId ? targetId
        : action !== "close" && result.targetId ? result.targetId
        : result.activeTargetId ?? result.tabs[0]?.targetId ?? null;
      if (next !== targetId) {
        latestTap.current++;
        setFocus(null);
        setPage(null);
        setTarget(next);
      }
    });
  }

  async function handleInput(event: EgoInputEvent) {
    if (!controlled || !targetId) return false;
    // Tab can move focus into a different field, so it must invalidate stale
    // focus responses just like taps do.
    const tracksFocus = event.kind === "tap" || event.kind === "doubleTap"
      || (event.kind === "keyPress" && event.key === "Tab");
    const request = tracksFocus ? ++latestTap.current : null;
    try {
      const result = await sendInput({ spaceId, targetId, event });
      if (result.ok && request === latestTap.current && result.focusedInput) {
        setFocus(result.focusedInput);
      }
      if (result.ok) return true;
    } catch { /* Keep input and RPC payloads out of error messages. */ }
    if (event.kind !== "wheel") toast.error(t("inputFailed"));
    return false;
  }

  function go(action: "goto" | "back" | "forward" | "reload", url?: string) {
    if (!targetId) return;
    latestTap.current++;
    void run(async () => {
      const result = await navigate({ spaceId, targetId, action, url });
      if (!result.ok) toast.error(result.reason || t("streamError"));
    });
  }

  const newTab = () => tabAction("create");
  return (
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <BrowserHeader theme={theme} title={page?.title ?? ""} url={page?.url ?? ""}
        tabCount={tabs.length} controlled={controlled} busy={busy}
        onBack={() => onBack(controlled)} onTabs={() => setShowTabs(true)}
        onDone={() => void run(async () => {
          const result = await control({ spaceId, action: "release", releaseMode: "restore" });
          if (result.ok) {
            latestTap.current++;
            setFocus(null);
            setControlled(false);
          }
        })} />
      {targetId ? (
        <StreamViewport key={targetId} spaceId={spaceId} targetId={targetId} layout={layout}
          theme={theme} controlled={controlled} resetKey={String(zoomReset)}
          onInput={handleInput} onPage={state => {
            setPage(state);
            if (state.tabs.length) setTabs(state.tabs);
          }} />
      ) : busy ? <Loading /> : (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          {controlled && <Pressable onPress={newTab} accessibilityRole="button" style={{
            minHeight: 44, justifyContent: "center", paddingHorizontal: 18,
            backgroundColor: theme.colors.accent, borderRadius: 22,
          }}>
            <Text style={{ color: theme.colors.accentForeground }}>{t("newTab")}</Text>
          </Pressable>}
        </View>
      )}
      <InputBar key={targetId + ":" + controlled} theme={theme} compact={layout.compact}
        disabled={busy || !controlled || !targetId} canGoBack={!!page?.canGoBack}
        canGoForward={!!page?.canGoForward} currentUrl={page?.url ?? ""}
        emulation={page?.emulation ?? null} focusedInput={focus} onInput={handleInput}
        onNavigate={go} onGo={url => go("goto", url)} onNewTab={newTab}
        onToggleEmulation={preset => void run(async () => {
          if (!targetId) return;
          await emulate({ spaceId, targetId, preset });
          preferred.current = preset;
        })}
        onResetZoom={() => setZoomReset(value => value + 1)}
        onCancelPendingFocus={() => { latestTap.current++; }} />
      {controlled && page?.dialog && (
        <DialogOverlay theme={theme} dialog={page.dialog} onInput={handleInput} />
      )}
      <TabsModal visible={showTabs} theme={theme} tabs={tabs} activeTargetId={targetId}
        disabled={busy || !controlled} onClose={() => setShowTabs(false)} onNewTab={newTab}
        onSelect={tab => tabAction("activate", tab)} onCloseTab={tab => tabAction("close", tab)} />
    </KeyboardAvoidingView>
  );
}

interface StreamProps extends Screen, Pick<ViewportProps, "controlled" | "resetKey" | "onInput"> {
  spaceId: number;
  targetId: string;
  onPage(page: PageState): void;
}

/** Keep frame-rate updates local so they never rerender the dock or interrupt typing. */
function StreamViewport({ spaceId, targetId, layout, onPage, ...props }: StreamProps) {
  const toast = useToast();
  const [frame, setFrame] = useState<ViewportProps["frame"]>(null);
  useSubscription(egoStreamSubscription, {
    spaceId, targetId, quality: "medium",
    maxWidth: layout.compact ? 780 : 1280,
    maxHeight: layout.compact ? 1688 : 900,
  }, event => {
    if (event.type === "frame") {
      setFrame(previous => ({
        dataBase64: event.dataBase64, mimeType: event.mimeType,
        width: event.width || previous?.width || 0, height: event.height || previous?.height || 0,
      }));
    } else if (event.type === "state") onPage(event);
    else toast.error(event.message);
  });
  return <Viewport {...props} frame={frame} compact={layout.compact} />;
}
