import type {
  PluginClientContext,
  PluginSidebarItemProps,
  PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { BrowserScreen } from "./client/browser-screen";
import { ChatHandoffBanner } from "./client/chat-handoff-banner";
import { EgoSettings } from "./client/settings";
import { messages } from "./client/messages";

function BrowserItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Globe"
      active={currentScreen?.screenId === "browser"}
      onPress={() => openScreen({ screenId: "browser" })}
    />
  );
}

function BrowserPanel({ tab, ...props }: PluginWorkspacePanelProps) {
  return <BrowserScreen {...props} params={{ ...props.params }} onTitleChange={tab.setTitle} />;
}

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({
    id: "browser",
    title: messages.message("title"),
    Component: BrowserScreen,
  });
  const removeItem = client.addSidebarHeaderItem({
    id: "browser",
    title: messages.message("title"),
    Component: BrowserItem,
  });
  const removeSettings = client.addSettingsScreen({
    id: "settings",
    title: messages.message("settings"),
    icon: "Settings",
    Component: EgoSettings,
  });
  const removeWorkspacePanel = client.addWorkspacePanel({
    id: "browser",
    title: messages.message("title"),
    icon: "Globe",
    Component: BrowserPanel,
  });
  const removeCommandCenter = client.addCommandCenterItem({
    id: "open-browser",
    context: "global",
    title: messages.message("title"),
    icon: "Globe",
    onSelect: ({ openScreen }) => {
      openScreen({ screenId: "browser" });
    },
  });
  const removeHandoffBanner = client.addChatFooterItem({
    id: "handoff-banner",
    Component: ChatHandoffBanner,
  });
  const removeSlashCommand = client.addSlashCommand({
    name: "ego-mobile",
    context: "workspace",
    description: messages.message("title"),
    argumentHint: "",
    onSubmit: ({ openScreen, workspaceLayout }) => {
      const state = workspaceLayout?.get?.();
      const focusedTabId = state?.focusedTabId
        ?? state?.panes?.find((pane) => pane.id === state.focusedPaneId)?.activeTabId
        ?? null;
      const focusedTab = focusedTabId
        ? state?.tabs?.find((tab) => tab.id === focusedTabId)
        : undefined;
      const agentId = focusedTab?.panelId === "paseo/agent"
        ? focusedTab.params?.agentId
        : undefined;
      openScreen({
        screenId: "browser",
        ...(typeof agentId === "string" && agentId.trim().length > 0 ? { params: { agentId } } : {}),
      });
    },
  });
  return () => {
    removeScreen();
    removeItem();
    removeSettings();
    removeWorkspacePanel();
    removeCommandCenter();
    removeHandoffBanner();
    removeSlashCommand();
  };
}