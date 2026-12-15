import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { z } from "zod";
import { resolvePluginDataDir } from "./plugin-paths";

function defaultOwnersPath(): string {
  return join(resolvePluginDataDir(), "space-owners.json");
}

const SpaceId = z.string().regex(/^(0|[1-9]\d*)$/).refine(id => Number.isSafeInteger(Number(id)));
const Owners = z.record(SpaceId, z.string());

export interface SpaceOwnerStore {
  get(spaceId: number): string | null;
  set(spaceId: number, agentId: string | null): void;
  removeAgent(agentId: string): void;
  prune(liveSpaceIds: Iterable<number>): void;
  syncFromDisk(): void;
  readonly revision: number;
}

/** CLI interchange format is a JSON object keyed by decimal space IDs. */
export function createSpaceOwnerStore({ filePath = defaultOwnersPath() } = {}): SpaceOwnerStore {
  let owners = new Map<number, string>();
  let fingerprint = "";
  let revision = 0;

  function syncFromDisk() {
    const stat = statSync(filePath, { throwIfNoEntry: false });
    const next = stat ? [stat.mtimeMs, stat.ctimeMs, stat.ino, stat.size].join(":") : "missing";
    if (next === fingerprint) return;

    let entries: Record<string, string> = {};
    if (stat) {
      const source = readFileSync(filePath, "utf8");
      try {
        entries = Owners.parse(JSON.parse(source));
      } catch {
        // Do not expose source fragments or replace the last valid ownership map.
        throw new Error("Invalid space owner metadata");
      }
    }
    owners = new Map(Object.entries(entries).map(([id, agent]) => [Number(id), agent]));
    fingerprint = next;
    revision++;
  }

  function persist(next: Map<number, string>) {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const temp = filePath + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temp, JSON.stringify(Object.fromEntries(next)), { flag: "wx", mode: 0o600 });
      renameSync(temp, filePath);
    } finally {
      rmSync(temp, { force: true });
    }
    owners = next;
    fingerprint = "";
    revision++;
  }

  // A malformed external edit must not prevent plugin startup. Retry on each poll.
  try { syncFromDisk(); } catch { /* leave unowned */ }
  return {
    get revision() { return revision; },
    get: (spaceId) => owners.get(spaceId) ?? null,
    syncFromDisk,
    set(spaceId, agentId) {
      if (!Number.isSafeInteger(spaceId) || spaceId < 0) {
        throw new Error("Invalid space ID");
      }
      syncFromDisk();
      if ((owners.get(spaceId) ?? null) === agentId) {
        return;
      }
      const next = new Map(owners);
      if (agentId === null) {
        next.delete(spaceId);
      } else {
        next.set(spaceId, agentId);
      }
      persist(next);
    },
    removeAgent(agentId) {
      if (!agentId.trim()) {
        return;
      }
      syncFromDisk();
      const next = new Map([...owners].filter(([, owner]) => owner !== agentId));
      if (next.size !== owners.size) {
        persist(next);
      }
    },
    prune(liveSpaceIds) {
      syncFromDisk();
      const live = new Set(liveSpaceIds);
      const next = new Map([...owners].filter(([id]) => live.has(id)));
      if (next.size !== owners.size) persist(next);
    },
  };
}
