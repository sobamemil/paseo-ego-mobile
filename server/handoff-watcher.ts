import type { PluginNotificationOpenTarget } from "@getpaseo/plugin/server";
import type { SpaceOwnerStore } from "./space-owners";
import { SpaceListSchema, type EgoSummaryEvent, type EgoOwnership, type EgoTaskSpace } from "../shared/contracts";
import type { EgoMobileSettings } from "../shared/settings";
import type { WorkerBridge } from "./worker-manager";

export interface HandoffNotificationInput {
  title: string;
  body: string;
  key: string;
  open: PluginNotificationOpenTarget;
  data: Record<string, string>;
}

export interface HandoffWatcherDeps {
  bridge: WorkerBridge;
  owners?: SpaceOwnerStore;
  settings: () => EgoMobileSettings;
  /** Suppresses notifications for spaces Ego Mobile itself released moments ago. */
  wasSelfReleased: (spaceId: number) => boolean;
  notify: (input: HandoffNotificationInput) => unknown | Promise<unknown>;
  onSummary: (summary: HandoffSummary) => void;
  /** Called when a space transitions into user handoff waiting state. */
  onSpaceEnteredWaiting?: (spaceId: number) => void;
  /** Override for tests. */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export type HandoffSummary = Omit<EgoSummaryEvent, "type">;

type SpaceOwnerStatus = "owned" | "unassigned" | "archived" | "unknown";

interface ResolvedSpaceOwner {
  readonly ownerAgentId: string | null;
  readonly ownerStatus: SpaceOwnerStatus;
}

function resolveSpaceOwner(spaceId: number, owners: SpaceOwnerStore | undefined): ResolvedSpaceOwner {
  if (!owners) {
    return { ownerAgentId: null, ownerStatus: "unassigned" };
  }
  if (!owners.isHealthy()) {
    return { ownerAgentId: null, ownerStatus: "unknown" };
  }
  const entry = owners.getEntry(spaceId);
  if (!entry) {
    return { ownerAgentId: null, ownerStatus: "unassigned" };
  }
  if (entry.archived) {
    return { ownerAgentId: null, ownerStatus: "archived" };
  }
  return { ownerAgentId: entry.ownerAgentId, ownerStatus: "owned" };
}

const OWNERSHIP_ORDER: Record<EgoOwnership, number> = {
  agentDelegatedToUser: 0,
  user: 1,
  agent: 2,
};

export function sortSpaces<T extends EgoTaskSpace>(spaces: readonly T[]): T[] {
  return [...spaces].sort((a, b) => {
    const rankDiff = OWNERSHIP_ORDER[a.ownership] - OWNERSHIP_ORDER[b.ownership];
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return a.id - b.id;
  });
}

export interface HandoffWatcher {
  start(): void;
  stop(): void;
  /** One poll cycle; resolves with the summary it broadcast (or null when offline). */
  pollOnce(): Promise<HandoffSummary | null>;
}

const OFFLINE_BACKOFF_FACTOR = 4;
const OFFLINE_BACKOFF_CAP_MS = 60_000;

export function createHandoffWatcher(deps: HandoffWatcherDeps): HandoffWatcher {
  const { owners } = deps;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));

  const knownOwnership = new Map<number, EgoOwnership>();
  let seeded = false;
  let offline = false;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let polling: Promise<HandoffSummary | null> | null = null;
  let repollRequested = false;

  function baseIntervalMs(): number {
    return Math.max(3, deps.settings().handoffPollSeconds) * 1000;
  }

  function schedule(): void {
    if (!running) return;
    if (timer) clearTimer(timer);
    const delay = offline
      ? Math.min(OFFLINE_BACKOFF_CAP_MS, baseIntervalMs() * OFFLINE_BACKOFF_FACTOR)
      : baseIntervalMs();
    timer = setTimer(() => { void pollOnce(); }, delay);
  }

  async function pollOnce(): Promise<HandoffSummary | null> {
    if (polling) {
      repollRequested = true;
      return polling;
    }
    polling = (async () => {
      let spaces: EgoTaskSpace[];
      try { owners?.syncFromDisk(); } catch { /* retry before publishing */ }
      const revision = owners?.revision;
      try {
        const result = await deps.bridge.request("GET", "/spaces?passive=1");
        spaces = SpaceListSchema.parse(result).spaces;
        offline = false;
      } catch {
        // Offline: back off quietly, clear stale client state, and never spam logs (G9).
        offline = true;
        deps.onSummary({
          available: false,
          waitingCount: 0,
          totalSpaces: 0,
          waitingSpaces: [],
          spaces: [],
        });
        schedule();
        return null;
      }

      const liveIds = new Set(spaces.map((space) => space.id));
      try {
        owners?.syncFromDisk();
        // A create or CLI write during the request can be newer than the list.
        if (owners && revision === owners.revision) owners.prune(liveIds);
      } catch {
        // Keep the last valid ownership map; health marks every space unknown (fail closed).
      }
      const ownerBySpaceId = new Map<number, ResolvedSpaceOwner>();
      const resolvedSpaces: EgoSummaryEvent["spaces"] = spaces.map((space) => {
        const resolved = resolveSpaceOwner(space.id, owners);
        ownerBySpaceId.set(space.id, resolved);
        return { ...space, ownerAgentId: resolved.ownerAgentId, ownerStatus: resolved.ownerStatus };
      });
      const waiting = resolvedSpaces.filter((space) => space.ownership === "agentDelegatedToUser");
      if (!seeded) {
        // First successful poll seeds without firing notifications for
        // spaces that were already waiting.
        for (const space of resolvedSpaces) knownOwnership.set(space.id, space.ownership);
        seeded = true;
      } else {
        for (const id of [...knownOwnership.keys()]) {
          if (!liveIds.has(id)) knownOwnership.delete(id);
        }
        for (const space of resolvedSpaces) {
          const previous = knownOwnership.get(space.id);
          knownOwnership.set(space.id, space.ownership);
          const enteredWaiting = previous !== "agentDelegatedToUser"
            && space.ownership === "agentDelegatedToUser";
          if (enteredWaiting) {
            deps.onSpaceEnteredWaiting?.(space.id);
          }
          if (enteredWaiting && !deps.wasSelfReleased(space.id)) {
            const notifyEnabled = deps.settings().notifyOnHandoff;
            const owner = ownerBySpaceId.get(space.id)
              ?? { ownerAgentId: null, ownerStatus: "unassigned" as const };
            const shouldNotify = notifyEnabled
              && owner.ownerStatus !== "archived"
              && owner.ownerStatus !== "unknown";
            if (shouldNotify) {
              const open: PluginNotificationOpenTarget = owner.ownerStatus === "owned" && owner.ownerAgentId
                ? { type: "agent", agentId: owner.ownerAgentId }
                : {
                  type: "screen",
                  screenId: "browser",
                  params: { spaceId: String(space.id) },
                };
              void Promise.resolve(deps.notify({
                title: "Ego Mobile",
                body: space.name || ("#" + space.id),
                key: "ego-handoff:" + space.id,
                open,
                data: { spaceId: String(space.id) },
              })).catch(() => {});
            }
          }
        }
      }

      const summary: HandoffSummary = {
        available: true,
        waitingCount: waiting.length,
        totalSpaces: resolvedSpaces.length,
        waitingSpaces: waiting.map((space) => {
          const resolved = ownerBySpaceId.get(space.id)
            ?? { ownerAgentId: null, ownerStatus: "unassigned" as const };
          return {
            id: space.id,
            name: space.name,
            ownerAgentId: resolved.ownerAgentId,
            ownerStatus: resolved.ownerStatus,
            recentTabTitles: space.recentTabTitles || [],
          };
        }),
        spaces: sortSpaces(resolvedSpaces),
      };
      deps.onSummary(summary);
      schedule();
      return summary;
    })();
    try {
      return await polling;
    } finally {
      polling = null;
      if (repollRequested) {
        repollRequested = false;
        void pollOnce();
      }
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      void pollOnce();
    },
    stop() {
      running = false;
      repollRequested = false;
      if (timer) clearTimer(timer);
      timer = null;
    },
    pollOnce,
  };
}
