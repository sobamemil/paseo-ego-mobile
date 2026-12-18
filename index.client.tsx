import type { PluginClientContext } from "@getpaseo/plugin/client";

// UI contributions are intentionally disabled.
// The Ego Mobile screen, sidebar item, workspace panel, settings screen,
// command-center item, slash command, and chat banner stay hidden while the
// plugin's server-side browser bridge keeps running.
export default function contribute(_client: PluginClientContext) {
  return () => {};
}
