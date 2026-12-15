import { defineAgentTool, type PluginHookRequests, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { EgoMobileSettings } from "../shared/settings";
import type { SpaceOwnerStore } from "./space-owners";

export const BIND_SPACE_TOOL_NAME = "ego_mobile_bind_space";
export const BIND_SPACE_SYSTEM_PROMPT =
  "When you create or hand off an ego lite browser space to the user, call ego_mobile_bind_space with its spaceId so the interactive card appears in this chat.";

export interface AgentBindingHookDeps {
  readonly owners: SpaceOwnerStore;
  readonly settings: () => EgoMobileSettings;
  readonly onOwnershipChanged?: () => void;
}

/** Build the provider-agnostic agent tool that binds a browser space to the active chat. */
export function createBindSpaceTool(deps: AgentBindingHookDeps) {
  return defineAgentTool({
    name: BIND_SPACE_TOOL_NAME,
    title: "Bind ego lite space",
    description:
      "Bind an ego lite browser space to this agent chat so the interactive sign-in card appears in the chat.",
    input: z.object({ spaceId: z.number().int().nonnegative() }),
    execute: async (input, context) => {
      try {
        deps.owners.set(input.spaceId, context.agent.id);
        deps.onOwnershipChanged?.();
        return {
          text: `Bound ego lite space #${input.spaceId} to this chat.`,
        };
      } catch {
        return {
          text: "Could not bind ego lite space metadata.",
          isError: true,
        };
      }
    },
  });
}

/** Apply common env, tool, and instruction injection on every non-background agent open. */
export function applyAgentOpenHook(
  request: PluginHookRequests["agent.open.before"],
  deps: AgentBindingHookDeps,
  bindSpaceTool = createBindSpaceTool(deps),
): PluginHookRequests["agent.open.before"] | undefined {
  if (!deps.settings().enableAgentBindingHook || request.background) {
    return undefined;
  }
  const existingTools = request.tools ?? [];
  const hasTool = existingTools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME);
  const existingPrompts = request.appendSystemPrompt ?? [];
  const hasPrompt = existingPrompts.includes(BIND_SPACE_SYSTEM_PROMPT);

  return {
    ...request,
    env: {
      ...request.env,
      PASEO_EGO_MOBILE_AGENT_ID: request.agentId,
    },
    tools: hasTool ? existingTools : [...existingTools, bindSpaceTool],
    appendSystemPrompt: hasPrompt ? existingPrompts : [...existingPrompts, BIND_SPACE_SYSTEM_PROMPT],
  };
}

/** Register lifecycle hooks for automatic space binding and archived-agent cleanup. */
export function registerAgentHooks(
  server: Pick<PluginServerContext, "addHook">,
  deps: AgentBindingHookDeps,
): () => void {
  const bindSpaceTool = createBindSpaceTool(deps);
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    return applyAgentOpenHook(request, deps, bindSpaceTool);
  });
  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    try {
      deps.owners.removeAgent(agent.id);
      deps.onOwnershipChanged?.();
    } catch {
      // Corrupt owner metadata on disk must not crash the archive notification hook.
    }
  });
  return () => {
    removeOpenHook();
    removeArchiveHook();
  };
}
