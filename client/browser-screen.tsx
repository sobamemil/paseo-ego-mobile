import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  useRpc,
  useSubscription,
  useTranslation,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { Icon, Loading, useToast } from "@getpaseo/plugin/client/ui";
import {
  egoEmulationRpc,
  egoInputRpc,
  egoNavigateRpc,
  egoSpaceCloseRpc,
  egoSpaceControlRpc,
  egoSpaceCreateRpc,
  egoStatusRpc,
  egoStreamSubscription,
  egoSummarySubscription,
  egoTabActionRpc,
  egoTabsListRpc,
  type EgoDialog,
  type EgoStreamEvent,
  type EgoSummaryEvent,
  type EgoTab,
} from "../shared/contracts";
import { messages } from "./messages";
import { Viewport, ViewportButton } from "./viewport";
import { InputBar } from "./input-bar";
import { SpacesList } from "./spaces-list";
import { TabsModal } from "./tabs-modal";

interface FrameState {
  dataBase64: string;
  mimeType: string;
  width: number;
  height: number;
}

interface BrowserState {
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  dialog: EgoDialog | null;
  emulation: "desktop" | "mobile" | null;
  controlled: boolean;
}

const EMPTY_STATE: BrowserState = {
  url: "",
  title: "",
  canGoBack: false,
  canGoForward: false,
  dialog: null,
  emulation: null,
  controlled: false,
};

export function BrowserScreen({ theme, layout, params }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const status = useRpc(egoStatusRpc);
  const createSpace = useRpc(egoSpaceCreateRpc);
  const controlSpace = useRpc(egoSpaceControlRpc);
  const closeSpace = useRpc(egoSpaceCloseRpc);
  const listTabs = useRpc(egoTabsListRpc);
  const tabAction = useRpc(egoTabActionRpc);
  const navigate = useRpc(egoNavigateRpc);
  const sendInput = useRpc(egoInputRpc);
  const emulation = useRpc(egoEmulationRpc);

  const [spaceId, setSpaceId] = useState<number | null>(
    params.spaceId ? Number(params.spaceId) : null,
  );
  const [targetId, setTargetId] = useState<string | null>(null);
  const [tabs, setTabs] = useState<EgoTab[]>([]);
  const [frame, setFrame] = useState<FrameState | null>(null);
  const [browser, setBrowser] = useState<BrowserState>(EMPTY_STATE);
  const [summary, setSummary] = useState<EgoSummaryEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [showSpaces, setShowSpaces] = useState(params.spaceId ? false : layout.compact);
  const [showTabs, setShowTabs] = useState(false);
  const [zoomReset, setZoomReset] = useState(0);
  const openGenerationRef = useRef(0);
  const mobilePresetRef = useRef<Set<number>>(new Set());

  // Probe worker availability once on mount and when a space is opened.
  useEffect(() => {
    let cancelled = false;
    void status({}).then((result) => {
      if (!cancelled) setAvailable(result.available);
    }).catch(() => {
      if (!cancelled) setAvailable(false);
    });
    return () => { cancelled = true; };
  }, [status, spaceId]);

  // Summary subscription drives the waiting badge and the spaces fallback list.
  useSubscription(egoSummarySubscription, {}, (event) => {
    setSummary(event);
  });

  const onStreamEvent = useCallback((event: EgoStreamEvent) => {
    if (event.type === "frame") {
      setFrame({
        dataBase64: event.dataBase64,
        mimeType: event.mimeType,
        width: event.width,
        height: event.height,
      });
    } else if (event.type === "state") {
      setBrowser({
        url: event.url,
        title: event.title,
        canGoBack: event.canGoBack,
        canGoForward: event.canGoForward,
        dialog: event.dialog,
        emulation: event.emulation,
        controlled: event.controlled,
      });
      if (event.tabs.length > 0) setTabs(event.tabs);
      if (event.activeTargetId) setTargetId(event.activeTargetId);
    } else {
      toast.error(event.message);
    }
  }, [toast]);

  const streamInput = useMemo(() => {
    if (spaceId === null || !targetId) return null;
    return {
      spaceId,
      targetId,
      quality: "medium" as const,
      maxWidth: layout.compact ? 720 : 1280,
      maxHeight: layout.compact ? 1280 : 900,
    };
  }, [spaceId, targetId, layout.compact]);

  const openSpace = useCallback(async (id: number) => {
    const generation = ++openGenerationRef.current;
    setSpaceId(id);
    setShowSpaces(false);
    setTargetId(null);
    setTabs([]);
    setFrame(null);
    setBrowser(EMPTY_STATE);
    setBusy(true);
    try {
      await controlSpace({ spaceId: id, action: "take" });
      if (openGenerationRef.current !== generation) {
        return;
      }
      setBrowser((current) => ({ ...current, controlled: true }));
      const result = await listTabs({ spaceId: id });
      if (openGenerationRef.current !== generation) {
        return;
      }
      setTabs(result.tabs);
      setTargetId(result.activeTargetId ?? result.tabs[0]?.targetId ?? null);
    } catch (error) {
      if (openGenerationRef.current === generation) {
        toast.error(String((error as Error).message || error));
      }
    } finally {
      if (openGenerationRef.current === generation) {
        setBusy(false);
      }
    }
  }, [controlSpace, listTabs, toast]);

  useEffect(() => {
    if (!params.spaceId) {
      return;
    }
    const parsedId = Number(params.spaceId);
    if (!Number.isFinite(parsedId)) {
      return;
    }
    setShowSpaces(false);
    void openSpace(parsedId);
  }, [params.spaceId, openSpace]);

  // On compact layouts, default a freshly opened space to mobile emulation
  // once, unless the user has already chosen desktop for that space.
  useEffect(() => {
    if (!layout.compact || spaceId === null || !targetId) return;
    if (mobilePresetRef.current.has(spaceId)) return;
    if (browser.emulation === "desktop") return;
    mobilePresetRef.current.add(spaceId);
    void emulation({ spaceId, targetId, preset: "mobile" }).catch(() => {});
  }, [layout.compact, spaceId, targetId, browser.emulation, emulation]);

  const run = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (error) {
      toast.error(String((error as Error).message || error));
    } finally {
      setBusy(false);
    }
  }, [toast]);

  const handleCreate = useCallback((name: string) => {
    void run(async () => {
      const result = await createSpace({ name });
      await openSpace(result.space.id);
    });
  }, [run, createSpace, openSpace]);

  const handleTake = useCallback((id: number) => {
    void openSpace(id);
  }, [openSpace]);

  const handleRelease = useCallback((id: number) => {
    void run(async () => {
      await controlSpace({ spaceId: id, action: "release", releaseMode: "restore" });
      if (spaceId === id) setBrowser((current) => ({ ...current, controlled: false }));
    });
  }, [run, controlSpace, spaceId]);

  const handleClose = useCallback((id: number) => {
    void run(async () => {
      await closeSpace({ spaceId: id });
      if (spaceId === id) {
        setSpaceId(null);
        setTargetId(null);
        setFrame(null);
        setBrowser(EMPTY_STATE);
      }
    });
  }, [run, closeSpace, spaceId]);

  const handleNewTab = useCallback(() => {
    if (spaceId === null) return;
    void run(async () => {
      const result = await tabAction({ spaceId, action: "create" });
      setTabs(result.tabs);
      if (result.targetId) setTargetId(result.targetId);
    });
  }, [run, tabAction, spaceId]);

  const handleTabPress = useCallback((tab: EgoTab) => {
    if (spaceId === null) return;
    void run(async () => {
      const result = await tabAction({ spaceId, action: "activate", targetId: tab.targetId });
      setTabs(result.tabs);
      setTargetId(tab.targetId);
    });
  }, [run, tabAction, spaceId]);

  const handleTabClose = useCallback((tab: EgoTab) => {
    if (spaceId === null) return;
    void run(async () => {
      const result = await tabAction({ spaceId, action: "close", targetId: tab.targetId });
      setTabs(result.tabs);
      if (tab.targetId === targetId) setTargetId(null);
    });
  }, [run, tabAction, spaceId, targetId]);

  const handleNavigate = useCallback((action: "back" | "forward" | "reload") => {
    if (spaceId === null || !targetId) return;
    void run(async () => {
      await navigate({ spaceId, targetId, action });
    });
  }, [run, navigate, spaceId, targetId]);

  const handleGo = useCallback((url: string) => {
    if (spaceId === null || !targetId) return;
    void run(async () => {
      await navigate({ spaceId, targetId, action: "goto", url });
    });
  }, [run, navigate, spaceId, targetId]);

  const handleInput = useCallback((event: Parameters<typeof sendInput>[0]["event"]) => {
    if (spaceId === null || !targetId) return;
    void sendInput({ spaceId, targetId, event }).catch(() => { /* toast below */ });
  }, [sendInput, spaceId, targetId]);

  const handleEmulation = useCallback((preset: "desktop" | "mobile") => {
    if (spaceId === null) return;
    mobilePresetRef.current.add(spaceId);
    void run(async () => {
      await emulation({ spaceId, targetId: targetId ?? undefined, preset });
      setBrowser((current) => ({ ...current, emulation: preset }));
    });
  }, [run, emulation, spaceId, targetId]);

  const [dialogText, setDialogText] = useState("");
  useEffect(() => {
    setDialogText(browser.dialog?.defaultValue ?? "");
  }, [browser.dialog]);

  const handleDialog = useCallback((action: "accept" | "dismiss", promptText?: string) => {
    if (spaceId === null || !targetId) return;
    void sendInput({
      spaceId,
      targetId,
      event: {
        kind: "dialog",
        action,
        ...(promptText !== undefined ? { promptText } : {}),
      },
    }).catch(() => {});
    setDialogText("");
  }, [sendInput, spaceId, targetId]);

  const styles = useMemo(() => ({
    screen: { flex: 1, backgroundColor: theme.colors.surface0 },
    header: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      paddingHorizontal: layout.compact ? 8 : 12,
      height: 44,
      flexShrink: 0,
      backgroundColor: theme.colors.surface1,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.border,
    },
    title: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const, flex: 1 },
    tabPill: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 4,
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: theme.colors.surface2,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    donePill: {
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: theme.colors.accent,
    },
    dialog: {
      position: "absolute" as const,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: theme.colors.surface2,
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
      padding: layout.compact ? 8 : 12,
      gap: 8,
    },
    dialogText: { color: theme.colors.foreground, fontSize: 13 },
    dialogField: {
      color: theme.colors.foreground,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 8,
      paddingVertical: 5,
      fontSize: 13,
      backgroundColor: theme.colors.surface0,
    },
    dialogButton: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 8,
      backgroundColor: theme.colors.accent,
    },
    dialogButtonText: { color: theme.colors.accentForeground, fontSize: 12 },
  }), [theme, layout.compact]);

  if (available === null) return <Loading />;
  if (available === false) {
    return (
      <View style={styles.screen}>
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10 }}>
          <Icon name="Globe" size={28} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted }}>
            {t("notAvailable")}
          </Text>
        </View>
      </View>
    );
  }

  const spaces = (summary?.spaces && summary.spaces.length > 0)
    ? summary.spaces
    : (summary?.waitingSpaces ?? []).map((space) => ({
      ...space,
      ownership: "agentDelegatedToUser" as const,
    }));

  if (showSpaces || spaceId === null) {
    return (
      <View style={styles.screen}>
        <View style={styles.header}>
          <Text style={styles.title} numberOfLines={1}>
            {t("spaces")}
          </Text>
        </View>
        <View style={{ flex: 1 }}>
          <SpacesList
            theme={theme}
            compact={layout.compact}
            spaces={spaces}
            activeSpaceId={spaceId}
            busy={busy}
            onCreate={handleCreate}
            onSelect={openSpace}
            onClose={handleClose}
            onTake={handleTake}
            onRelease={handleRelease}
          />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <ViewportButton
          icon="Layers"
          label={t("spaces")}
          theme={theme}
          compact={layout.compact}
          onPress={() => setShowSpaces(true)}
        />
        <Text style={styles.title} numberOfLines={1}>
          {browser.title || browser.url || t("title")}
        </Text>
        <Pressable
          accessibilityLabel={t("tabs")}
          onPress={() => setShowTabs(true)}
          style={styles.tabPill}
        >
          <Icon name="Globe" size={13} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
            {`[${tabs.length}]`}
          </Text>
        </Pressable>
        {browser.controlled ? (
          <Pressable
            accessibilityLabel={t("done")}
            disabled={busy}
            onPress={() => handleRelease(spaceId)}
            style={[styles.donePill, { opacity: busy ? 0.5 : 1 }]}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
              {t("done")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <Viewport
        frame={frame}
        theme={theme}
        compact={layout.compact}
        controlled={browser.controlled}
        resetKey={targetId ? `${targetId}:${zoomReset}` : undefined}
        onInput={handleInput}
      />

      {streamInput ? (
        <StreamBridge input={streamInput} onEvent={onStreamEvent} />
      ) : null}

      {browser.dialog ? (
        <View style={styles.dialog}>
          <Text style={styles.dialogText}>{browser.dialog.message}</Text>
          {browser.dialog.kind === "prompt" ? (
            <TextInput
              style={styles.dialogField}
              value={dialogText}
              onChangeText={setDialogText}
              placeholder={t("dialogPrompt")}
              placeholderTextColor={theme.colors.foregroundMuted}
            />
          ) : null}
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Pressable
              onPress={() => handleDialog("dismiss")}
              style={[styles.dialogButton, { backgroundColor: theme.colors.surface1 }]}
            >
              <Text style={[styles.dialogButtonText, { color: theme.colors.foreground }]}>
                {t("dismissDialog")}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => handleDialog(
                "accept",
                browser.dialog?.kind === "prompt" ? dialogText : undefined,
              )}
              style={styles.dialogButton}
            >
              <Text style={styles.dialogButtonText}>
                {t("acceptDialog")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <InputBar
        theme={theme}
        compact={layout.compact}
        disabled={spaceId === null || busy || !browser.controlled}
        canGoBack={browser.canGoBack}
        canGoForward={browser.canGoForward}
        currentUrl={browser.url}
        emulation={browser.emulation}
        onNavigate={handleNavigate}
        onGo={handleGo}
        onInput={handleInput}
        onToggleEmulation={handleEmulation}
        onNewTab={handleNewTab}
        onResetZoom={() => setZoomReset((value) => value + 1)}
      />

      <TabsModal
        visible={showTabs}
        theme={theme}
        tabs={tabs}
        activeTargetId={targetId}
        onClose={() => setShowTabs(false)}
        onSelect={handleTabPress}
        onCloseTab={handleTabClose}
        onNewTab={handleNewTab}
      />
    </View>
  );
}

/** Mounts the frame stream only while a space and tab are selected. */
function StreamBridge({
  input,
  onEvent,
}: {
  input: {
    spaceId: number;
    targetId: string;
    quality: "low" | "medium" | "high";
    maxWidth?: number;
    maxHeight?: number;
  };
  onEvent(event: EgoStreamEvent): void;
}) {
  useSubscription(egoStreamSubscription, input, onEvent);
  return null;
}