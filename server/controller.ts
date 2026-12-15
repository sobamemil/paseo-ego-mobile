import type { EgoMobileSettings } from "../shared/settings";
import { z } from "zod";
import {
  egoFormInspectRpc, egoFormSubmitRpc, egoSpaceCreateRpc, egoSpaceControlRpc, egoSpaceCloseRpc,
  egoTabsListRpc, normalizeNavigationUrl, SpaceListSchema,
  type EgoEmulationPreset, type EgoFormSnapshot, type EgoOwnership, type EgoStreamEvent,
  type EgoTab, type EgoTaskSpace,
} from "../shared/contracts";
import { dispatchInput, type InputRequest, type InputResult } from "./controller-input";
import { createStreamRooms } from "./stream-rooms";
import type { WorkerBridge } from "./worker-manager";

export interface ControlledSpace {
  originalOwnership: EgoOwnership;
  emulationPreset: EgoEmulationPreset | null;
  mobileTakenAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface ControllerDeps {
  bridge: WorkerBridge;
  settings: () => EgoMobileSettings;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  log?: (message: string) => void;
}

const SELF_RELEASE_WINDOW_MS = 15_000;

export interface EgoController {
  status(): Promise<{
    available: boolean; version: string | null; nodeVersion: string | null; error: string | null;
  }>;
  spaceCreate(input: { profileId?: string; name?: string }): Promise<{ space: EgoTaskSpace }>;
  spaceControl(input: {
    spaceId: number; action: "take" | "release";
    releaseMode?: "restore" | "hand_to_agent" | "keep_user";
  }): Promise<{ ok: boolean; ownership: EgoOwnership }>;
  spaceClose(input: { spaceId: number }): Promise<{ ok: boolean }>;
  tabsList(input: { spaceId: number }): Promise<{ tabs: EgoTab[]; activeTargetId: string | null }>;
  tabAction(input: {
    spaceId: number; action: "create" | "activate" | "close";
    targetId?: string; url?: string;
  }): Promise<{ ok: boolean; targetId: string | null; tabs: EgoTab[]; activeTargetId: string | null }>;
  navigate(input: {
    spaceId: number; targetId: string;
    action: "goto" | "back" | "forward" | "reload"; url?: string;
  }): Promise<{ ok: boolean; reason: string | null }>;
  input(input: InputRequest): Promise<InputResult>;
  emulation(input: {
    spaceId: number; targetId?: string; preset: EgoEmulationPreset;
    width?: number; height?: number;
  }): Promise<{ ok: boolean; preset: EgoEmulationPreset }>;
  inspectForm(input: {
    spaceId: number;
    targetId?: string;
  }): Promise<{
    form: EgoFormSnapshot | null;
    targetId?: string | null;
    url?: string;
    title?: string;
  }>;
  submitForm(input: {
    spaceId: number;
    targetId: string;
    signature: string;
    values: Array<{ id: string; value: string }>;
    submit?: boolean;
    mode?: "controlled" | "inline";
  }): Promise<{
    ok: boolean;
    submitted: boolean;
    form: EgoFormSnapshot | null;
    url: string;
    completed?: boolean;
    reason?: string;
  }>;
  openStream(input: {
    spaceId: number; targetId: string; quality: "low" | "medium" | "high";
    maxWidth?: number; maxHeight?: number;
  }, push: (event: EgoStreamEvent) => void): () => void;
  /** True while a self-handoff suppress window is open for the space (G8 handoff watch). */
  wasSelfReleased(spaceId: number): boolean;
  dispose(): Promise<void>;
}

export function createController(deps: ControllerDeps): EgoController {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((timer) => clearTimeout(timer));
  const log = deps.log ?? (() => {});

  const controlled = new Map<number, ControlledSpace>();
  const selfReleased = new Map<number, number>();
  const rooms = createStreamRooms(deps, cancelIdleRelease, scheduleIdleRelease);

  async function clearEmulation(spaceId: number): Promise<void> {
    const entry = controlled.get(spaceId);
    if (!entry || !entry.emulationPreset) return;
    try {
      await deps.bridge.request("GET", "/emulation?spaceId=" + spaceId + "&preset=desktop");
    } catch (error) {
      log("emulation clear failed: " + String(error));
    }
    entry.emulationPreset = null;
  }

  function scheduleIdleRelease(spaceId: number): void {
    const entry = controlled.get(spaceId);
    if (!entry) return;
    if (entry.idleTimer) clearTimer(entry.idleTimer);
    const seconds = deps.settings().idleReleaseSeconds;
    entry.idleTimer = setTimer(() => {
      entry.idleTimer = null;
      // Idle release clears mobile emulation and stops streams only;
      // tabs and cookies survive.
      void clearEmulation(spaceId);
      rooms.stopSpace(spaceId);
    }, seconds * 1000);
  }

  function cancelIdleRelease(spaceId: number): void {
    const entry = controlled.get(spaceId);
    if (entry && entry.idleTimer) {
      clearTimer(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  const controller: EgoController = {
    async status() {
      try {
        const info = await deps.bridge.ensure();
        return {
          available: true,
          version: info.version || null,
          nodeVersion: info.nodeVersion || null,
          error: null,
        };
      } catch (error) {
        return {
          available: false, version: null, nodeVersion: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async spaceCreate(input) {
      const body: Record<string, unknown> = {};
      const profileId = input.profileId || deps.settings().defaultProfileId;
      if (profileId) body.profileId = profileId;
      if (input.name) body.name = input.name;
      const result = egoSpaceCreateRpc.output.parse(await deps.bridge.request(
        "POST", "/space/create", body,
      ));
      return { space: result.space };
    },

    async spaceControl(input) {
      const { spaceId, action } = input;
      if (action === "take") {
        const existing = controlled.get(spaceId);
        let originalOwnership: EgoOwnership;
        if (existing) {
          originalOwnership = existing.originalOwnership;
        } else {
          const spaces = SpaceListSchema.parse(await deps.bridge.request("GET", "/spaces"));
          const space = spaces.spaces.find((candidate) => candidate.id === spaceId);
          originalOwnership = space ? space.ownership : "agent";
        }
        const result = egoSpaceControlRpc.output.parse(await deps.bridge.request(
          "POST", "/space/control", { spaceId, action: "take" },
        ));
        cancelIdleRelease(spaceId);
        controlled.set(spaceId, {
          originalOwnership,
          emulationPreset: existing?.emulationPreset ?? null,
          mobileTakenAt: now(),
          idleTimer: null,
        });
        return { ok: result.ok, ownership: result.ownership };
      }
      // release
      const entry = controlled.get(spaceId);
      const releaseMode = input.releaseMode
        || (entry && entry.originalOwnership === "agentDelegatedToUser" ? "restore" : "hand_to_agent");
      await clearEmulation(spaceId);
      rooms.stopSpace(spaceId);
      const result = egoSpaceControlRpc.output.parse(await deps.bridge.request(
        "POST", "/space/control", { spaceId, action: "release", releaseMode },
      ));
      selfReleased.set(spaceId, now());
      controlled.delete(spaceId);
      return { ok: result.ok, ownership: result.ownership };
    },

    async spaceClose(input) {
      rooms.stopSpace(input.spaceId);
      const entry = controlled.get(input.spaceId);
      if (entry && entry.idleTimer) clearTimer(entry.idleTimer);
      controlled.delete(input.spaceId);
      selfReleased.delete(input.spaceId);
      const result = egoSpaceCloseRpc.output.parse(await deps.bridge.request(
        "POST", "/space/close", { spaceId: input.spaceId },
      ));
      return { ok: result.ok };
    },

    async tabsList(input) {
      const result = egoTabsListRpc.output.parse(await deps.bridge.request(
        "GET", "/tabs?spaceId=" + input.spaceId,
      ));
      return { tabs: result.tabs || [], activeTargetId: result.activeTargetId ?? null };
    },

    async tabAction(input) {
      let targetId = input.targetId ?? null;
      if (input.action === "create") {
        let url: string | undefined;
        if (input.url) {
          const normalized = normalizeNavigationUrl(input.url);
          if (!normalized.ok) return { ok: false, targetId: null, tabs: [], activeTargetId: null };
          url = normalized.url;
        }
        const created = z.object({ targetId: z.string().nullable() }).parse(await deps.bridge.request(
          "POST", "/tab/create", { spaceId: input.spaceId, url },
        ));
        targetId = created.targetId;
      } else {
        if (!input.targetId) {
          return { ok: false, targetId: null, tabs: [], activeTargetId: null };
        }
        await deps.bridge.request("POST", "/tab/action", {
          spaceId: input.spaceId, targetId: input.targetId, action: input.action,
        });
      }
      const tabs = await controller.tabsList({ spaceId: input.spaceId });
      return { ok: true, targetId, tabs: tabs.tabs, activeTargetId: tabs.activeTargetId };
    },

    async navigate(input) {
      if (!controlled.has(input.spaceId)) {
        return { ok: false, reason: "control lease required" };
      }
      if (!input.targetId) {
        return { ok: false, reason: "targetId required" };
      }
      if (input.action === "goto") {
        if (!input.url) return { ok: false, reason: "url required" };
        const normalized = normalizeNavigationUrl(input.url);
        if (!normalized.ok) return { ok: false, reason: normalized.reason };
        await deps.bridge.request("POST", "/cdp", {
          spaceId: input.spaceId,
          targetId: input.targetId,
          method: "Page.navigate",
          params: { url: normalized.url },
        });
        return { ok: true, reason: null };
      }
      const method = input.action === "back" ? "Page.navigateToHistoryEntry"
        : input.action === "forward" ? "Page.navigateToHistoryEntry" : "Page.reload";
      const params: { ignoreCache?: boolean; entryId?: string | number } =
        method === "Page.reload" ? { ignoreCache: false } : {};
      if (method === "Page.navigateToHistoryEntry") {
        // Resolve the entry index from history, then navigate to it.
        const history = z.object({
          result: z.object({
            entries: z.array(z.object({ id: z.union([z.number(), z.string()]) })),
            currentIndex: z.number(),
          }).nullable(),
        }).parse(await deps.bridge.request("POST", "/cdp", {
          spaceId: input.spaceId, targetId: input.targetId, method: "Page.getNavigationHistory", params: {},
        }));
        const entries = history.result?.entries || [];
        const index = input.action === "back"
          ? Math.max(0, (history.result?.currentIndex ?? 1) - 1)
          : Math.min(entries.length - 1, (history.result?.currentIndex ?? 0) + 1);
        const entry = entries[index];
        if (!entry) return { ok: false, reason: "no history entry" };
        params.entryId = entry.id;
      }
      await deps.bridge.request("POST", "/cdp", {
        spaceId: input.spaceId, targetId: input.targetId, method, params,
      });
      return { ok: true, reason: null };
    },

    async input(input) {
      const { spaceId, targetId } = input;
      if (!controlled.has(spaceId)) {
        return { ok: false, reason: "control lease required" };
      }
      if (!targetId) {
        return { ok: false, reason: "targetId required" };
      }
      return dispatchInput(deps.bridge, input);
    },

    async emulation(input) {
      const entry = controlled.get(input.spaceId);
      if (entry) {
        entry.emulationPreset = input.preset;
      }
      const query = new URLSearchParams({
        spaceId: String(input.spaceId),
        preset: input.preset,
      });
      if (input.targetId) {
        query.set("targetId", input.targetId);
      }
      if (input.preset === "mobile" && input.width !== undefined && input.height !== undefined) {
        query.set("width", String(input.width));
        query.set("height", String(input.height));
      }
      await deps.bridge.request("GET", "/emulation?" + query.toString());
      return { ok: true, preset: input.preset };
    },

    async inspectForm(input) {
      if (input.targetId !== undefined && !input.targetId.trim()) {
        return { form: null };
      }
      const isWaitingPeek = input.targetId === undefined && !controlled.has(input.spaceId);
      if (isWaitingPeek) {
        selfReleased.set(input.spaceId, now());
      }
      try {
        const payload: { spaceId: number; targetId?: string } = { spaceId: input.spaceId };
        if (input.targetId !== undefined) {
          payload.targetId = input.targetId;
        }
        const raw = await deps.bridge.request("POST", "/form/inspect", payload).catch(() => null);
        if (raw === null) {
          return { form: null };
        }
        const parsed = egoFormInspectRpc.output.safeParse(raw);
        return parsed.success ? parsed.data : { form: null };
      } finally {
        if (isWaitingPeek) {
          selfReleased.set(input.spaceId, now());
        }
      }
    },

    async submitForm(input) {
      const mode = input.mode ?? "controlled";
      if (mode === "inline") {
        if (controlled.has(input.spaceId)) {
          return { ok: false, submitted: false, completed: false, form: null, url: "", reason: "space_in_use" };
        }
      } else if (!controlled.has(input.spaceId)) {
        return { ok: false, submitted: false, form: null, url: "", reason: "control lease required" };
      }
      if (!input.targetId) {
        return { ok: false, submitted: false, form: null, url: "", reason: "targetId required" };
      }
      if (!input.signature.trim()) {
        return { ok: false, submitted: false, form: null, url: "", reason: "signature required" };
      }
      if (mode === "inline") {
        selfReleased.set(input.spaceId, now());
      }
      try {
        const raw = await deps.bridge.request("POST", "/form/submit", {
          spaceId: input.spaceId,
          targetId: input.targetId,
          signature: input.signature,
          values: input.values,
          submit: input.submit ?? true,
          mode,
        }).catch(() => null);
        if (raw === null) {
          // Never surface bridge error details that might contain request context.
          return { ok: false, submitted: false, form: null, url: "", reason: "form_submit_failed" };
        }
        const parsed = egoFormSubmitRpc.output.safeParse(raw);
        if (!parsed.success) {
          return { ok: false, submitted: false, form: null, url: "", reason: "invalid_form_response" };
        }
        return parsed.data;
      } finally {
        if (mode === "inline") {
          selfReleased.set(input.spaceId, now());
        }
      }
    },

    openStream: rooms.openStream,

    wasSelfReleased(spaceId) {
      const at = selfReleased.get(spaceId);
      if (at === undefined) return false;
      if (now() - at > SELF_RELEASE_WINDOW_MS) {
        selfReleased.delete(spaceId);
        return false;
      }
      return true;
    },

    async dispose() {
      for (const entry of controlled.values()) {
        if (entry.idleTimer) clearTimer(entry.idleTimer);
      }
      controlled.clear();
      rooms.dispose();
    },
  };

  return controller;
}
