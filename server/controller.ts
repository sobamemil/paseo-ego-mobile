import type { EgoMobileSettings } from "../shared/settings";
import { z } from "zod";
import {
  EgoProfileSchema, egoFormInspectRpc, egoFormRefreshCaptchaRpc, egoFormSubmitRpc, egoSpaceCreateRpc, egoSpaceControlRpc,
  egoSpaceCloseRpc, egoTabsListRpc, normalizeNavigationUrl, SpaceListSchema,
  type EgoEmulationPreset, type EgoFormSnapshot, type EgoOwnership, type EgoProfile, type EgoStreamEvent,
  type EgoTab, type EgoTaskSpace,
} from "../shared/contracts";
import { DEFAULT_MOBILE_HEIGHT_PIXELS, DEFAULT_MOBILE_WIDTH_PIXELS } from "../shared/hybrid";
import {
  dispatchInput, mergeWheelInput, normalizeInputDispatchError,
  type InputRequest, type InputResult,
} from "./controller-input";
import { createStreamRooms } from "./stream-rooms";
import type { WorkerBridge } from "./worker-manager";
import { createCoalescingScheduler, type CoalescingScheduler } from "../shared/input-scheduler";

export interface ControlledSpace {
  originalOwnership: EgoOwnership;
  emulationPreset: EgoEmulationPreset | null;
  mobileTakenAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  leaseGen: number;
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
const MILLISECONDS_PER_SECOND = 1000;

export interface EgoController {
  status(): Promise<{
    available: boolean; version: string | null; nodeVersion: string | null; error: string | null;
  }>;
  profilesList(): Promise<{ available: boolean; profiles: EgoProfile[] }>;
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
  refreshCaptcha(input: {
    spaceId: number;
    targetId: string;
    signature: string;
    mode?: "controlled" | "inline";
  }): Promise<{
    ok: boolean;
    form: EgoFormSnapshot | null;
    url?: string;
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
  const viewportSizes = new Map<string, { width: number; height: number }>();
  const spaceLocks = new Map<number, Promise<void>>();
  const inputSchedulers = new Map<number, CoalescingScheduler<InputRequest, InputResult>>();
  const leaseGenerations = new Map<number, number>();
  const state = { disposed: false };
  const rooms = createStreamRooms(
    deps,
    cancelIdleRelease,
    scheduleIdleRelease,
    (spaceId, targetId, size) => {
      viewportSizes.set(spaceId + ":" + targetId, size);
    },
  );

  async function withSpaceLock<T>(spaceId: number, fn: () => Promise<T>): Promise<T> {
    const previous = spaceLocks.get(spaceId) ?? Promise.resolve();
    const current = previous.then(fn, fn);
    const tail = current.then(() => {}, () => {});
    spaceLocks.set(spaceId, tail);
    try {
      return await current;
    } finally {
      if (spaceLocks.get(spaceId) === tail) {
        spaceLocks.delete(spaceId);
      }
    }
  }

  function resetInputScheduler(spaceId: number): void {
    const scheduler = inputSchedulers.get(spaceId);
    if (!scheduler) {
      return;
    }
    scheduler.reset();
  }

  async function dispatchControllerInput(request: InputRequest): Promise<InputResult> {
    if (!controlled.has(request.spaceId)) {
      return { ok: false, reason: "control_lease_required" };
    }
    try {
      return await dispatchInput(deps.bridge, request, {
        viewportCenter: resolveViewportCenter(request.spaceId, request.targetId),
      });
    } catch (error) {
      const normalized = normalizeInputDispatchError(error);
      if (normalized) {
        return normalized;
      }
      throw error;
    }
  }

  function inputSchedulerFor(spaceId: number): CoalescingScheduler<InputRequest, InputResult> {
    const existing = inputSchedulers.get(spaceId);
    if (existing) {
      return existing;
    }
    const scheduler = createCoalescingScheduler<InputRequest, InputResult>({
      send: (request) => dispatchControllerInput(request),
      isContinuous: (request) => request.event.kind === "wheel",
      mergeContinuous: mergeWheelInput,
      throttleMs: 0,
      maxPending: 16,
    });
    inputSchedulers.set(spaceId, scheduler);
    return scheduler;
  }

  async function clearEmulation(spaceId: number): Promise<void> {
    const entry = controlled.get(spaceId);
    if (!entry || !entry.emulationPreset) {
      return;
    }
    try {
      await deps.bridge.request("GET", "/emulation?spaceId=" + spaceId + "&preset=desktop");
    } catch (error) {
      log("emulation clear failed: " + String(error));
    }
    entry.emulationPreset = null;
  }

  async function releaseSpaceUnlocked(
    spaceId: number,
    requestedMode?: "restore" | "hand_to_agent" | "keep_user",
  ): Promise<{ ok: boolean; ownership: EgoOwnership }> {
    cancelIdleRelease(spaceId);
    const entry = controlled.get(spaceId);
    const releaseMode = requestedMode
      || (entry?.originalOwnership === "agentDelegatedToUser"
        ? "restore"
        : entry?.originalOwnership === "user"
          ? "keep_user"
          : "hand_to_agent");
    try {
      resetInputScheduler(spaceId);
      await clearEmulation(spaceId);
      rooms.stopSpace(spaceId);
      const result = egoSpaceControlRpc.output.parse(await deps.bridge.request(
        "POST", "/space/control", { spaceId, action: "release", releaseMode },
      ));
      selfReleased.set(spaceId, now());
      return { ok: result.ok, ownership: result.ownership };
    } finally {
      resetInputScheduler(spaceId);
      controlled.delete(spaceId);
    }
  }

  async function releaseIdleSpace(spaceId: number, expectedGen: number): Promise<void> {
    try {
      await withSpaceLock(spaceId, async () => {
        if (state.disposed) {
          return;
        }
        const entry = controlled.get(spaceId);
        if (!entry || entry.leaseGen !== expectedGen) {
          return;
        }
        await releaseSpaceUnlocked(spaceId);
      });
    } catch (error) {
      log("idle release failed: " + String(error));
    }
  }

  function scheduleIdleRelease(spaceId: number): void {
    const entry = controlled.get(spaceId);
    if (!entry || state.disposed) {
      return;
    }
    if (entry.idleTimer) {
      clearTimer(entry.idleTimer);
    }
    const seconds = deps.settings().idleReleaseSeconds;
    const expectedGen = entry.leaseGen;
    entry.idleTimer = setTimer(() => {
      entry.idleTimer = null;
      void releaseIdleSpace(spaceId, expectedGen);
    }, seconds * MILLISECONDS_PER_SECOND);
    if (typeof entry.idleTimer === "object" && entry.idleTimer && "unref" in entry.idleTimer) {
      entry.idleTimer.unref();
    }
  }

  function cancelIdleRelease(spaceId: number): void {
    const entry = controlled.get(spaceId);
    if (entry && entry.idleTimer) {
      clearTimer(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function touchActivity(spaceId: number): void {
    if (!controlled.has(spaceId) || rooms.hasSpace(spaceId)) {
      return;
    }
    scheduleIdleRelease(spaceId);
  }

  function resolveViewportCenter(spaceId: number, targetId: string): { x: number; y: number } | undefined {
    const known = viewportSizes.get(spaceId + ":" + targetId);
    if (known && known.width > 0 && known.height > 0) {
      return { x: Math.round(known.width / 2), y: Math.round(known.height / 2) };
    }
    return undefined;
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

    async profilesList() {
      try {
        const raw = await deps.bridge.request("GET", "/profiles");
        const parsed = z.object({ profiles: z.array(EgoProfileSchema) }).parse(raw);
        return { available: true, profiles: parsed.profiles };
      } catch {
        return { available: false, profiles: [] };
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
      return withSpaceLock(spaceId, async () => {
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
          const leaseGen = (leaseGenerations.get(spaceId) ?? 0) + 1;
          leaseGenerations.set(spaceId, leaseGen);
          resetInputScheduler(spaceId);
          cancelIdleRelease(spaceId);
          controlled.set(spaceId, {
            originalOwnership,
            emulationPreset: existing?.emulationPreset ?? null,
            mobileTakenAt: now(),
            idleTimer: null,
            leaseGen,
          });
          if (!rooms.hasSpace(spaceId)) {
            scheduleIdleRelease(spaceId);
          }
          return { ok: result.ok, ownership: result.ownership };
        }
        return releaseSpaceUnlocked(spaceId, input.releaseMode);
      });
    },

    async spaceClose(input) {
      return withSpaceLock(input.spaceId, async () => {
        resetInputScheduler(input.spaceId);
        inputSchedulers.get(input.spaceId)?.dispose();
        inputSchedulers.delete(input.spaceId);
        rooms.stopSpace(input.spaceId);
        const entry = controlled.get(input.spaceId);
        if (entry && entry.idleTimer) {
          clearTimer(entry.idleTimer);
        }
        controlled.delete(input.spaceId);
        selfReleased.delete(input.spaceId);
        leaseGenerations.set(input.spaceId, (leaseGenerations.get(input.spaceId) ?? 0) + 1);
        for (const key of [...viewportSizes.keys()]) {
          if (key.startsWith(input.spaceId + ":")) {
            viewportSizes.delete(key);
          }
        }
        const result = egoSpaceCloseRpc.output.parse(await deps.bridge.request(
          "POST", "/space/close", { spaceId: input.spaceId },
        ));
        return { ok: result.ok };
      });
    },

    async tabsList(input) {
      const result = egoTabsListRpc.output.parse(await deps.bridge.request(
        "GET", "/tabs?spaceId=" + input.spaceId,
      ));
      return { tabs: result.tabs || [], activeTargetId: result.activeTargetId ?? null };
    },

    async tabAction(input) {
      touchActivity(input.spaceId);
      let targetId = input.targetId ?? null;
      if (input.action === "create") {
        let url: string | undefined;
        if (input.url) {
          const normalized = normalizeNavigationUrl(input.url, deps.settings().searchEngineUrl);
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
        return { ok: false, reason: "control_lease_required" };
      }
      if (!input.targetId) {
        return { ok: false, reason: "target_id_required" };
      }
      touchActivity(input.spaceId);
      if (input.action === "goto") {
        if (!input.url) return { ok: false, reason: "url_required" };
        const normalized = normalizeNavigationUrl(input.url, deps.settings().searchEngineUrl);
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
        if (!entry) return { ok: false, reason: "no_history_entry" };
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
      touchActivity(spaceId);
      if (input.event.kind === "dialog") {
        // A paused tap/keyPress holds its CDP response until this dialog is handled.
        return dispatchControllerInput(input);
      }
      const scheduler = inputSchedulerFor(spaceId);
      const outcome = await scheduler.enqueue(input);
      if (outcome.status === "overloaded") {
        return { ok: false, reason: "input_overloaded" };
      }
      if (outcome.status === "reset") {
        return { ok: false, reason: "space_control_changed" };
      }
      return outcome.value;
    },

    async emulation(input) {
      const entry = controlled.get(input.spaceId);
      if (entry) {
        entry.emulationPreset = input.preset;
      }
      touchActivity(input.spaceId);
      if (input.targetId) {
        if (input.preset === "mobile") {
          viewportSizes.set(input.spaceId + ":" + input.targetId, {
            width: input.width ?? DEFAULT_MOBILE_WIDTH_PIXELS,
            height: input.height ?? DEFAULT_MOBILE_HEIGHT_PIXELS,
          });
        } else {
          viewportSizes.delete(input.spaceId + ":" + input.targetId);
        }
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
      } else {
        touchActivity(input.spaceId);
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

    async refreshCaptcha(input) {
      const mode = input.mode ?? "controlled";
      if (mode === "inline") {
        if (controlled.has(input.spaceId)) {
          return { ok: false, form: null, reason: "space_in_use" };
        }
      } else if (!controlled.has(input.spaceId)) {
        return { ok: false, form: null, reason: "control lease required" };
      } else {
        touchActivity(input.spaceId);
      }
      if (!input.targetId) {
        return { ok: false, form: null, reason: "targetId required" };
      }
      if (!input.signature.trim()) {
        return { ok: false, form: null, reason: "signature required" };
      }
      if (mode === "inline") {
        selfReleased.set(input.spaceId, now());
      }
      try {
        const raw = await deps.bridge.request("POST", "/form/refresh-captcha", {
          spaceId: input.spaceId,
          targetId: input.targetId,
          signature: input.signature,
          mode,
        }).catch(() => null);
        if (raw === null) {
          return { ok: false, form: null, reason: "refresh_captcha_failed" };
        }
        const parsed = egoFormRefreshCaptchaRpc.output.safeParse(raw);
        if (!parsed.success) {
          return { ok: false, form: null, reason: "invalid_form_response" };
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
      state.disposed = true;
      for (const entry of controlled.values()) {
        if (entry.idleTimer) clearTimer(entry.idleTimer);
      }
      for (const scheduler of inputSchedulers.values()) {
        scheduler.dispose();
      }
      inputSchedulers.clear();
      controlled.clear();
      viewportSizes.clear();
      rooms.dispose();
    },
  };

  return controller;
}
