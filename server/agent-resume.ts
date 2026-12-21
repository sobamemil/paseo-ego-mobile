import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { EgoOwnership } from "../shared/contracts";
import type { EgoMobileSettings } from "../shared/settings";
import type { SpaceOwnerStore } from "./space-owners";

export type AgentResumePaseoApi = PluginHandlerContext["paseo"];

export type AgentResumeSource = "live_screen_done" | "inline_quick_fill";

export type AgentResumeSkipReason =
  | "disabled"
  | "disposed"
  | "no_owner"
  | "in_flight"
  | "duplicate"
  | "agent_unavailable"
  | "archived"
  | "metadata_unavailable"
  | "ownership_changed"
  | "internal"
  | "closed"
  | "provider_unavailable"
  | "busy"
  | "send_failed";

export interface AgentResumeResult {
  readonly resumed: boolean;
  readonly agentId: string | null;
  readonly reason?: AgentResumeSkipReason;
}

export interface AgentResumerDeps {
  readonly owners: SpaceOwnerStore;
  readonly settings: () => EgoMobileSettings;
  readonly now?: () => number;
  readonly dedupWindowMs?: number;
}

export interface AgentResumer {
  resume(spaceId: number, source: AgentResumeSource, paseo: AgentResumePaseoApi): Promise<AgentResumeResult>;
  resetSpace(spaceId: number): void;
  dispose(): void;
}

const DEFAULT_DEDUP_WINDOW_MS = 10_000;
const MAX_TRACKED_DEDUP_KEYS = 200;

/** Only explicit Done releases that return space ownership to the agent may wake it. */
export function shouldResumeAfterControlRelease(
  input: { action: "take" | "release"; releaseMode?: "restore" | "hand_to_agent" | "keep_user" },
  result: { ok: boolean; ownership: EgoOwnership },
): boolean {
  return (
    input.action === "release"
    && input.releaseMode === "hand_to_agent"
    && result.ok
    && result.ownership === "agent"
  );
}

/** Only completed inline Quick Fill submissions that leave the auth form may wake the agent. */
export function shouldResumeAfterFormSubmit(
  input: { mode?: "controlled" | "inline" },
  result: { ok: boolean; submitted: boolean; completed?: boolean },
): boolean {
  return (
    input.mode === "inline"
    && result.ok
    && result.submitted
    && result.completed === true
  );
}

/** Build a fixed, page-independent resume prompt with no untrusted page content. */
export function buildAgentResumeMessage(spaceId: number, source: AgentResumeSource): string {
  if (source === "inline_quick_fill") {
    return `[Ego Mobile] Sign-in completed for browser space #${spaceId} via Quick Fill and control has been returned. Please continue your task.`;
  }
  return `[Ego Mobile] User finished interacting with browser space #${spaceId} and returned control. Please continue your task.`;
}

export function createAgentResumer(deps: AgentResumerDeps): AgentResumer {
  const now = deps.now ?? (() => Date.now());
  const dedupWindowMs = deps.dedupWindowMs ?? DEFAULT_DEDUP_WINDOW_MS;
  const inFlight = new Set<string>();
  const lastResumedAt = new Map<string, number>();
  let disposed = false;

  function pruneDedupMap(currentTime: number): void {
    for (const [key, timestamp] of lastResumedAt) {
      if (currentTime - timestamp >= dedupWindowMs) {
        lastResumedAt.delete(key);
      }
    }
    while (lastResumedAt.size > MAX_TRACKED_DEDUP_KEYS) {
      const oldest = lastResumedAt.keys().next().value;
      if (oldest === undefined) break;
      lastResumedAt.delete(oldest);
    }
  }

  function resetSpace(spaceId: number): void {
    const prefix = `${spaceId}:`;
    for (const key of [...lastResumedAt.keys()]) {
      if (key.startsWith(prefix)) {
        lastResumedAt.delete(key);
      }
    }
  }

  async function resume(
    spaceId: number,
    source: AgentResumeSource,
    paseo: AgentResumePaseoApi,
  ): Promise<AgentResumeResult> {
    if (disposed) {
      return { resumed: false, agentId: null, reason: "disposed" };
    }
    if (!deps.settings().autoResumeAgent) {
      return { resumed: false, agentId: null, reason: "disabled" };
    }
    try {
      deps.owners.syncFromDisk();
    } catch {
      return { resumed: false, agentId: null, reason: "metadata_unavailable" };
    }
    if (!deps.owners.isHealthy()) {
      return { resumed: false, agentId: null, reason: "metadata_unavailable" };
    }
    const entry = deps.owners.getEntry(spaceId);
    if (!entry) {
      return { resumed: false, agentId: null, reason: "no_owner" };
    }
    if (entry.archived) {
      return { resumed: false, agentId: entry.ownerAgentId, reason: "archived" };
    }
    const initialOwnerAgentId = entry.ownerAgentId;
    const agentId = deps.owners.getResumeAgentId(spaceId) ?? entry.ownerAgentId;
    if (!agentId) {
      return { resumed: false, agentId: null, reason: "no_owner" };
    }

    const key = `${spaceId}:${agentId}`;
    if (inFlight.has(key)) {
      return { resumed: false, agentId, reason: "in_flight" };
    }
    const startedAt = now();
    const previousAt = lastResumedAt.get(key);
    if (previousAt !== undefined && startedAt - previousAt < dedupWindowMs) {
      return { resumed: false, agentId, reason: "duplicate" };
    }

    inFlight.add(key);
    try {
      const handle = paseo.agents?.ref?.(agentId);
      if (!handle || typeof handle.refresh !== "function" || typeof handle.send !== "function") {
        return { resumed: false, agentId, reason: "agent_unavailable" };
      }
      const fetched = await handle.refresh().catch(() => null);
      const agent = fetched?.agent;
      if (!agent) {
        return { resumed: false, agentId, reason: "agent_unavailable" };
      }
      if (disposed) {
        return { resumed: false, agentId, reason: "disposed" };
      }
      if (!deps.settings().autoResumeAgent) {
        return { resumed: false, agentId, reason: "disabled" };
      }
      if (agent.archivedAt) {
        return { resumed: false, agentId, reason: "archived" };
      }
      if (agent.internal || agent.background) {
        return { resumed: false, agentId, reason: "internal" };
      }
      if (agent.status === "closed") {
        return { resumed: false, agentId, reason: "closed" };
      }
      if (agent.providerUnavailable) {
        return { resumed: false, agentId, reason: "provider_unavailable" };
      }
      if (
        agent.status === "running"
        || agent.status === "initializing"
        || Boolean(agent.activeTurn)
        || (agent.pendingPermissions?.length ?? 0) > 0
      ) {
        return { resumed: false, agentId, reason: "busy" };
      }

      // Re-sync and verify immediately before send so a rebind or archive during
      // the agent status check never messages the previous owner.
      try {
        deps.owners.syncFromDisk();
      } catch {
        return { resumed: false, agentId, reason: "metadata_unavailable" };
      }
      if (!deps.owners.isHealthy()) {
        return { resumed: false, agentId, reason: "metadata_unavailable" };
      }
      const currentEntry = deps.owners.getEntry(spaceId);
      if (!currentEntry) {
        return { resumed: false, agentId, reason: "no_owner" };
      }
      if (currentEntry.archived) {
        return { resumed: false, agentId: currentEntry.ownerAgentId, reason: "archived" };
      }
      if (
        currentEntry.ownerAgentId !== initialOwnerAgentId
        || currentEntry.resumeAgentId !== agentId
      ) {
        return { resumed: false, agentId, reason: "ownership_changed" };
      }

      const message = buildAgentResumeMessage(spaceId, source);
      try {
        await handle.send(message, { activeTurnBehavior: "queue" });
      } catch {
        return { resumed: false, agentId, reason: "send_failed" };
      }
      if (!disposed) {
        const completedAt = now();
        pruneDedupMap(completedAt);
        lastResumedAt.set(key, completedAt);
      }
      return { resumed: true, agentId };
    } finally {
      inFlight.delete(key);
    }
  }

  return {
    resume,
    resetSpace,
    dispose() {
      disposed = true;
      inFlight.clear();
      lastResumedAt.clear();
    },
  };
}
