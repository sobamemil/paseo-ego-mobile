import { defineAgentTool, type PluginHookRequests, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { EgoMobileSettings } from "../shared/settings";
import type { SpaceOwnerEntry, SpaceOwnerStore } from "./space-owners";

export const BIND_SPACE_TOOL_NAME = "ego_mobile_bind_space";
export const BIND_SPACE_SYSTEM_PROMPT =
  "When you create or hand off an ego lite browser space to the user, call ego_mobile_bind_space with its spaceId so the interactive card appears in this chat.";

const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";
const MAX_PARENT_DEPTH = 10;

interface AgentOpenCapabilities {
  readonly appendSystemPrompt?: boolean;
  readonly tools?: boolean;
  readonly disabledTools?: readonly string[];
}

type AgentOpenRequestWithCapabilities = PluginHookRequests["agent.open.before"] & {
  readonly capabilities?: AgentOpenCapabilities;
};

export interface AgentBindingHookDeps {
  readonly owners: SpaceOwnerStore;
  readonly settings: () => EgoMobileSettings;
  readonly onOwnershipChanged?: () => void;
}

function nonEmptyId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function sameOwnerEntry(a: SpaceOwnerEntry | null, b: SpaceOwnerEntry | null): boolean {
  if (!a || !b) {
    return a === b;
  }
  return a.ownerAgentId === b.ownerAgentId
    && a.resumeAgentId === b.resumeAgentId
    && a.archived === b.archived;
}

function bindError() {
  return {
    text: "Could not bind ego lite space metadata.",
    isError: true,
  };
}

type AgentWithParentHints = {
  readonly parentAgentId?: unknown;
  readonly labels?: Readonly<Record<string, unknown>>;
};

function parentIdFromAgent(agent: AgentWithParentHints | null | undefined): string | null {
  if (!agent) {
    return null;
  }
  return nonEmptyId(agent.parentAgentId)
    ?? nonEmptyId(agent.labels?.[PARENT_AGENT_ID_LABEL]);
}

async function resolveRootAgentId(
  context: Parameters<ReturnType<typeof createBindSpaceTool>["execute"]>[1],
): Promise<string> {
  let currentId = context.agent.id;
  let parentId = parentIdFromAgent(context.agent as AgentWithParentHints);
  const visited = new Set<string>([currentId]);
  let depth = 0;

  while (parentId && !visited.has(parentId) && depth < MAX_PARENT_DEPTH) {
    currentId = parentId;
    visited.add(currentId);
    depth += 1;
    try {
      const handle = context.paseo?.agents?.ref?.(currentId);
      if (!handle || typeof handle.refresh !== "function") {
        break;
      }
      const snapshot = await handle.refresh();
      parentId = parentIdFromAgent(snapshot?.agent as AgentWithParentHints | null | undefined);
    } catch {
      break;
    }
  }
  return currentId;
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
        const agentId = context.agent.id;
        deps.owners.syncFromDisk();
        if (deps.owners.isArchivedAgent(agentId)) {
          return bindError();
        }
        const startRevision = deps.owners.revision;
        const startEntry = deps.owners.getEntry(input.spaceId);
        const rootAgentId = await resolveRootAgentId(context);
        if (deps.owners.isArchivedAgent(agentId) || deps.owners.isArchivedAgent(rootAgentId)) {
          return bindError();
        }
        deps.owners.syncFromDisk();
        const currentEntry = deps.owners.getEntry(input.spaceId);
        if (deps.owners.revision !== startRevision || !sameOwnerEntry(startEntry, currentEntry)) {
          return bindError();
        }
        if (deps.owners.isArchivedAgent(agentId) || deps.owners.isArchivedAgent(rootAgentId)) {
          return bindError();
        }
        deps.owners.set(input.spaceId, rootAgentId, { resumeAgentId: agentId });
        deps.onOwnershipChanged?.();
        return {
          text: `Bound ego lite space #${input.spaceId} to this chat.`,
        };
      } catch {
        return bindError();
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
  const capabilities = (request as AgentOpenRequestWithCapabilities).capabilities;
  const existingTools = request.tools ?? [];
  const hasTool = existingTools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME);
  const existingPrompts = request.appendSystemPrompt ?? [];
  const hasPrompt = existingPrompts.includes(BIND_SPACE_SYSTEM_PROMPT);
  const toolDisabled = (capabilities?.disabledTools ?? []).includes(BIND_SPACE_TOOL_NAME);
  const toolsAllowed = capabilities?.tools !== false && !toolDisabled;
  const promptAllowed = capabilities?.appendSystemPrompt !== false && !toolDisabled;

  return {
    ...request,
    env: {
      ...request.env,
      PASEO_EGO_MOBILE_AGENT_ID: request.agentId,
    },
    ...(toolsAllowed
      ? { tools: hasTool ? existingTools : [...existingTools, bindSpaceTool] }
      : {}),
    ...(promptAllowed
      ? { appendSystemPrompt: hasPrompt ? existingPrompts : [...existingPrompts, BIND_SPACE_SYSTEM_PROMPT] }
      : {}),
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
      deps.owners.archiveAgent(agent.id);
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
