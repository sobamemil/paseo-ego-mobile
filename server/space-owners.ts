import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { z } from "zod";
import { resolvePluginDataDir } from "./plugin-paths";

function defaultOwnersPath(): string {
  return join(resolvePluginDataDir(), "space-owners.json");
}

const SpaceId = z.string().regex(/^(0|[1-9]\d*)$/).refine(id => Number.isSafeInteger(Number(id)));
const StoredOwnerEntrySchema = z.object({
  ownerAgentId: z.string(),
  resumeAgentId: z.string().optional(),
  archived: z.boolean().optional(),
});
const StoredOwnerValueSchema = z.union([z.string(), StoredOwnerEntrySchema]);
const OwnersSchema = z.record(SpaceId, StoredOwnerValueSchema);

export interface SpaceOwnerEntry {
  readonly ownerAgentId: string;
  readonly resumeAgentId: string;
  readonly archived: boolean;
}

export interface SetSpaceOwnerOptions {
  readonly resumeAgentId?: string;
}

export interface SpaceOwnerStore {
  get(spaceId: number): string | null;
  getEntry(spaceId: number): SpaceOwnerEntry | null;
  getResumeAgentId(spaceId: number): string | null;
  set(spaceId: number, agentId: string | null, options?: SetSpaceOwnerOptions): void;
  archiveAgent(agentId: string): void;
  isArchivedAgent(agentId: string): boolean;
  delete(spaceId: number): void;
  prune(liveSpaceIds: Iterable<number>): void;
  syncFromDisk(): void;
  isHealthy(): boolean;
  readonly lastSyncFailed: boolean;
  readonly revision: number;
}

function normalizeEntry(value: z.infer<typeof StoredOwnerValueSchema>): SpaceOwnerEntry {
  if (typeof value === "string") {
    return { ownerAgentId: value, resumeAgentId: value, archived: false };
  }
  return {
    ownerAgentId: value.ownerAgentId,
    resumeAgentId: value.resumeAgentId ?? value.ownerAgentId,
    archived: value.archived ?? false,
  };
}

function serializeEntry(entry: SpaceOwnerEntry): string | { ownerAgentId: string; resumeAgentId: string; archived: boolean } {
  if (!entry.archived && entry.resumeAgentId === entry.ownerAgentId) {
    return entry.ownerAgentId;
  }
  return {
    ownerAgentId: entry.ownerAgentId,
    resumeAgentId: entry.resumeAgentId,
    archived: entry.archived,
  };
}

function entriesEqual(a: SpaceOwnerEntry, b: SpaceOwnerEntry): boolean {
  return a.ownerAgentId === b.ownerAgentId
    && a.resumeAgentId === b.resumeAgentId
    && a.archived === b.archived;
}

function archiveAgentInMap(owners: Map<number, SpaceOwnerEntry>, agentId: string): boolean {
  let changed = false;
  for (const [spaceId, entry] of owners) {
    let updated = entry;
    if (entry.ownerAgentId === agentId) {
      updated = { ...updated, archived: true };
    } else if (entry.resumeAgentId === agentId && entry.ownerAgentId !== agentId) {
      updated = { ...updated, resumeAgentId: entry.ownerAgentId };
    }
    if (!entriesEqual(entry, updated)) {
      changed = true;
      owners.set(spaceId, updated);
    }
  }
  return changed;
}

/** CLI interchange format is a JSON object keyed by decimal space IDs. */
export function createSpaceOwnerStore({ filePath = defaultOwnersPath() } = {}): SpaceOwnerStore {
  let owners = new Map<number, SpaceOwnerEntry>();
  const pendingArchivedAgents = new Set<string>();
  const archivedAgentIds = new Set<string>();
  let fingerprint = "";
  let revision = 0;
  let lastSyncFailed = false;

  function syncFromDisk() {
    let stat;
    try {
      stat = statSync(filePath, { throwIfNoEntry: false });
    } catch {
      lastSyncFailed = true;
      throw new Error("Invalid space owner metadata");
    }
    const next = stat ? [stat.mtimeMs, stat.ctimeMs, stat.ino, stat.size].join(":") : "missing";
    if (!lastSyncFailed && pendingArchivedAgents.size === 0 && next === fingerprint) {
      return;
    }

    let entries: Record<string, z.infer<typeof StoredOwnerValueSchema>> = {};
    if (stat) {
      try {
        const source = readFileSync(filePath, "utf8");
        entries = OwnersSchema.parse(JSON.parse(source));
      } catch {
        lastSyncFailed = true;
        // Fail closed without exposing source fragments or serving stale owners.
        throw new Error("Invalid space owner metadata");
      }
    }
    const loaded = new Map(
      Object.entries(entries).map(([id, value]) => [Number(id), normalizeEntry(value)]),
    );
    for (const agentId of pendingArchivedAgents) {
      archiveAgentInMap(loaded, agentId);
    }
    owners = loaded;
    fingerprint = next;
    lastSyncFailed = false;
    revision++;
    if (pendingArchivedAgents.size === 0) {
      return;
    }
    try {
      persist(new Map(owners));
      pendingArchivedAgents.clear();
    } catch {
      // Keep pending archives and stay unhealthy until a later persist succeeds.
      lastSyncFailed = true;
    }
  }

  function persist(next: Map<number, SpaceOwnerEntry>) {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const temp = filePath + "." + randomUUID() + ".tmp";
    try {
      const serialized = Object.fromEntries(
        [...next].map(([id, entry]) => [id, serializeEntry(entry)]),
      );
      writeFileSync(temp, JSON.stringify(serialized), { flag: "wx", mode: 0o600 });
      renameSync(temp, filePath);
    } finally {
      rmSync(temp, { force: true });
    }
    owners = next;
    fingerprint = "";
    lastSyncFailed = false;
    revision++;
  }

  // A malformed external edit must not prevent plugin startup. Retry on each poll.
  try { syncFromDisk(); } catch { /* leave unowned and mark unhealthy */ }
  return {
    get revision() { return revision; },
    get lastSyncFailed() { return lastSyncFailed; },
    isHealthy: () => !lastSyncFailed,
    get(spaceId) {
      if (lastSyncFailed) {
        return null;
      }
      const entry = owners.get(spaceId);
      return entry && !entry.archived ? entry.ownerAgentId : null;
    },
    getEntry(spaceId) {
      if (lastSyncFailed) {
        return null;
      }
      const entry = owners.get(spaceId);
      return entry ? { ...entry } : null;
    },
    getResumeAgentId(spaceId) {
      if (lastSyncFailed) {
        return null;
      }
      const entry = owners.get(spaceId);
      if (!entry || entry.archived) {
        return null;
      }
      return entry.resumeAgentId;
    },
    syncFromDisk,
    set(spaceId, agentId, options) {
      if (!Number.isSafeInteger(spaceId) || spaceId < 0) {
        throw new Error("Invalid space ID");
      }
      syncFromDisk();
      const current = owners.get(spaceId) ?? null;
      if (agentId === null) {
        if (current === null) {
          return;
        }
        const next = new Map(owners);
        next.delete(spaceId);
        persist(next);
        return;
      }
      const nextEntry: SpaceOwnerEntry = {
        ownerAgentId: agentId,
        resumeAgentId: options?.resumeAgentId ?? agentId,
        archived: false,
      };
      if (current && entriesEqual(current, nextEntry)) {
        return;
      }
      const next = new Map(owners);
      next.set(spaceId, nextEntry);
      persist(next);
    },
    archiveAgent(agentId) {
      if (!agentId.trim()) {
        return;
      }
      archivedAgentIds.add(agentId);
      pendingArchivedAgents.add(agentId);
      try {
        syncFromDisk();
      } catch {
        // Pending archive stays queued and metadata remains unhealthy until recovery.
      }
    },
    isArchivedAgent(agentId) {
      if (!agentId.trim()) {
        return false;
      }
      if (pendingArchivedAgents.has(agentId) || archivedAgentIds.has(agentId)) {
        return true;
      }
      for (const entry of owners.values()) {
        if (entry.archived && entry.ownerAgentId === agentId) {
          return true;
        }
      }
      return false;
    },
    delete(spaceId) {
      if (!Number.isSafeInteger(spaceId) || spaceId < 0) {
        throw new Error("Invalid space ID");
      }
      syncFromDisk();
      if (!owners.has(spaceId)) {
        return;
      }
      const next = new Map(owners);
      next.delete(spaceId);
      persist(next);
    },
    prune(liveSpaceIds) {
      syncFromDisk();
      const live = new Set(liveSpaceIds);
      const next = new Map([...owners].filter(([id]) => live.has(id)));
      if (next.size !== owners.size) persist(next);
    },
  };
}
