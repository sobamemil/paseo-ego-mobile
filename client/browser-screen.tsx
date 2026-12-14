import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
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
  const openGenerationRef = useRef(0);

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

  // Summary subscription drives the "waiting for you" badge and auto-open.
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
    void run(async () => {
      await emulation({ spaceId, targetId: targetId ?? undefined, preset });
      setBrowser((current) => ({ ...current, emulation: preset }));
    });
  }, [run, emulation, spaceId, targetId]);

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
      paddingVertical: layout.compact ? 6 : 8,
      backgroundColor: theme.colors.surface1,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.border,
    },
    title: { color: theme.colors.foreground, fontSize: 13, flex: 1 },
    badge: {
      backgroundColor: theme.colors.statusWarning,
      borderRadius: 10,
      paddingHorizontal: 8,
      paddingVertical: 2,
    },
    badgeText: { color: theme.colors.surface0, fontSize: 11 },
    tabs: {
      flexDirection: "row" as const,
      backgroundColor: theme.colors.surface1,
      borderBottomWidth: 1,
      borderBottomColor: theme.colors.border,
    },
    tab: {
      maxWidth: 160,
      paddingHorizontal: 10,
      paddingVertical: layout.compact ? 5 : 7,
      borderRightWidth: 1,
      borderRightColor: theme.colors.border,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
    },
    tabActive: { backgroundColor: theme.colors.surface2 },
    tabText: { color: theme.colors.foregroundMuted, fontSize: 12 },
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

  const [dialogText, setDialogText] = useState("");
  useEffect(() => {
    setDialogText(browser.dialog?.defaultValue ?? "");
  }, [browser.dialog]);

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

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <ViewportButton
          icon="Layers"
          label={t("spaces")}
          theme={theme}
          compact={layout.compact}
          onPress={() => setShowSpaces((value) => !value)}
        />
        <Text style={styles.title} numberOfLines={1}>
          {browser.title || t("title")}
        </Text>
        {summary && summary.waitingCount > 0 ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText}>{summary.waitingCount}</Text>
          </View>
        ) : null}
        {spaceId !== null && browser.controlled ? (
          <ViewportButton
            icon="Check"
            label="Done"
            theme={theme}
            compact={layout.compact}
            disabled={busy}
            onPress={() => handleRelease(spaceId)}
          />
        ) : null}
        <ViewportButton
          icon="Plus"
          label={t("newTab")}
          theme={theme}
          compact={layout.compact}
          disabled={spaceId === null || busy}
          onPress={handleNewTab}
        />
      </View>

      {showSpaces ? (
        <ScrollView style={{ maxHeight: 220 }}>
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
        </ScrollView>
      ) : null}

      {tabs.length > 0 ? (
        <ScrollView horizontal style={styles.tabs} showsHorizontalScrollIndicator={false}>
          {tabs.map((tab) => (
            <View
              key={tab.targetId}
              style={[styles.tab, tab.targetId === targetId ? styles.tabActive : null]}
            >
              <Pressable onPress={() => handleTabPress(tab)} style={{ maxWidth: 120 }}>
                <Text style={styles.tabText} numberOfLines={1}>
                  {tab.title || tab.url}
                </Text>
              </Pressable>
              <Pressable
                accessibilityLabel={t("closeTab")}
                onPress={() => handleTabClose(tab)}
              >
                <Icon name="X" size={12} color={theme.colors.foregroundMuted} />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      ) : null}

      <Viewport
        frame={frame}
        theme={theme}
        compact={layout.compact}
        controlled={browser.controlled}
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
        onNavigate={handleNavigate}
        onGo={handleGo}
        onInput={handleInput}
        onToggleEmulation={handleEmulation}
        emulation={browser.emulation}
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