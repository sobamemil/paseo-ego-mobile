import type { EgoEmulationPreset, EgoOwnership, EgoTab, EgoTaskSpace } from "../shared/contracts";
import { normalizeNavigationUrl } from "../shared/contracts";
import type { EgoMobileSettings } from "../shared/settings";
import { QUALITY_CDP } from "../shared/settings";
import type { StreamHandle, WorkerBridge } from "./worker-manager";

export interface ControlledSpace {
  originalOwnership: EgoOwnership;
  emulationPreset: EgoEmulationPreset | null;
  mobileTakenAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface StreamRoom {
  spaceId: number;
  targetId: string;
  subscribers: Set<(event: unknown) => void>;
  workerStream: StreamHandle | null;
  lastState: Record<string, unknown> | null;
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
  input(input: {
    spaceId: number; targetId: string;
    event: Record<string, unknown> & { kind: string };
  }): Promise<{ ok: boolean; reason: string | null }>;
  emulation(input: {
    spaceId: number; targetId?: string; preset: EgoEmulationPreset;
  }): Promise<{ ok: boolean; preset: EgoEmulationPreset }>;
  openStream(input: {
    spaceId: number; targetId: string; quality: "low" | "medium" | "high";
    maxWidth?: number; maxHeight?: number;
  }, push: (event: unknown) => void): () => void;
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
  const rooms = new Map<string, StreamRoom>();

  function roomKey(spaceId: number, targetId: string): string {
    return spaceId + ":" + targetId;
  }

  async function clearEmulation(spaceId: number): Promise<void> {
    const entry = controlled.get(spaceId);
    if (!entry || !entry.emulationPreset) return;
    try {
      await deps.bridge.request("GET", "/emulation?spaceId=" + spaceId + "&preset=desktop");
    } catch (error) {
      log("emulation clear failed: " + String((error as Error).message));
    }
    entry.emulationPreset = null;
  }

  function stopRoomStreams(spaceId: number): void {
    for (const [key, room] of rooms) {
      if (room.spaceId === spaceId && room.workerStream) {
        room.workerStream.close();
        room.workerStream = null;
      }
    }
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
      stopRoomStreams(spaceId);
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
          error: String((error as Error).message || error),
        };
      }
    },

    async spaceCreate(input) {
      const body: Record<string, unknown> = {};
      const profileId = input.profileId || deps.settings().defaultProfileId;
      if (profileId) body.profileId = profileId;
      if (input.name) body.name = input.name;
      const result = await deps.bridge.request<{ space: EgoTaskSpace }>(
        "POST", "/space/create", body,
      );
      return { space: result.space };
    },

    async spaceControl(input) {
      const { spaceId, action } = input;
      if (action === "take") {
        const spaces = await deps.bridge.request<{ spaces: EgoTaskSpace[] }>("GET", "/spaces");
        const space = spaces.spaces.find((candidate) => candidate.id === spaceId);
        const originalOwnership: EgoOwnership = space ? space.ownership : "agent";
        const result = await deps.bridge.request<{ ok: boolean; ownership: EgoOwnership }>(
          "POST", "/space/control", { spaceId, action: "take" },
        );
        cancelIdleRelease(spaceId);
        controlled.set(spaceId, {
          originalOwnership,
          emulationPreset: controlled.get(spaceId)?.emulationPreset ?? null,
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
      stopRoomStreams(spaceId);
      const result = await deps.bridge.request<{ ok: boolean; ownership: EgoOwnership }>(
        "POST", "/space/control", { spaceId, action: "release", releaseMode },
      );
      selfReleased.set(spaceId, now());
      controlled.delete(spaceId);
      return { ok: result.ok, ownership: result.ownership };
    },

    async spaceClose(input) {
      stopRoomStreams(input.spaceId);
      const entry = controlled.get(input.spaceId);
      if (entry && entry.idleTimer) clearTimer(entry.idleTimer);
      controlled.delete(input.spaceId);
      selfReleased.delete(input.spaceId);
      const result = await deps.bridge.request<{ ok: boolean }>(
        "POST", "/space/close", { spaceId: input.spaceId },
      );
      return { ok: result.ok };
    },

    async tabsList(input) {
      const result = await deps.bridge.request<{ tabs: EgoTab[]; activeTargetId: string | null }>(
        "GET", "/tabs?spaceId=" + input.spaceId,
      );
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
        const created = await deps.bridge.request<{ targetId: string | null }>(
          "POST", "/tab/create", { spaceId: input.spaceId, url },
        );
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
      const params: { ignoreCache?: boolean; entryId?: string } =
        method === "Page.reload" ? { ignoreCache: false } : {};
      if (method === "Page.navigateToHistoryEntry") {
        // Resolve the entry index from history, then navigate to it.
        const history = await deps.bridge.request<{ result: {
          entries: Array<{ id: string }>; currentIndex: number;
        } | null }>("POST", "/cdp", {
          spaceId: input.spaceId, targetId: input.targetId, method: "Page.getNavigationHistory", params: {},
        });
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
      const { spaceId, targetId, event } = input;
      if (!controlled.has(spaceId)) {
        return { ok: false, reason: "control lease required" };
      }
      if (!targetId) {
        return { ok: false, reason: "targetId required" };
      }
      const button = "left";
      let method = "";
      let params: Record<string, unknown> = {};
      switch (event.kind) {
        case "tap": {
          const clickCount = typeof event.clickCount === "number" ? event.clickCount : 1;
          method = "Input.dispatchMouseEvent";
          params = {
            type: "mousePressed", x: event.x, y: event.y, button,
            clickCount, buttons: 1,
          };
          await deps.bridge.request("POST", "/cdp", { spaceId, targetId, method, params });
          await deps.bridge.request("POST", "/cdp", {
            spaceId, targetId, method: "Input.dispatchMouseEvent",
            params: { type: "mouseReleased", x: event.x, y: event.y, button, clickCount, buttons: 0 },
          });
          return { ok: true, reason: null };
        }
        case "doubleTap": {
          for (const clickCount of [1, 2]) {
            await deps.bridge.request("POST", "/cdp", {
              spaceId, targetId, method: "Input.dispatchMouseEvent",
              params: {
                type: "mousePressed", x: event.x, y: event.y, button,
                clickCount, buttons: 1,
              },
            });
            await deps.bridge.request("POST", "/cdp", {
              spaceId, targetId, method: "Input.dispatchMouseEvent",
              params: {
                type: "mouseReleased", x: event.x, y: event.y, button,
                clickCount, buttons: 0,
              },
            });
          }
          return { ok: true, reason: null };
        }
        case "rightClick": {
          await deps.bridge.request("POST", "/cdp", {
            spaceId, targetId, method: "Input.dispatchMouseEvent",
            params: {
              type: "mousePressed", x: event.x, y: event.y,
              button: "right", clickCount: 1, buttons: 2,
            },
          });
          await deps.bridge.request("POST", "/cdp", {
            spaceId, targetId, method: "Input.dispatchMouseEvent",
            params: {
              type: "mouseReleased", x: event.x, y: event.y,
              button: "right", clickCount: 1, buttons: 0,
            },
          });
          return { ok: true, reason: null };
        }
        case "wheel": {
          await deps.bridge.request("POST", "/cdp", {
            spaceId, targetId, method: "Input.dispatchMouseEvent",
            params: {
              // Anchor at the viewport centre so wheel scrolls hit the
              // scrollable container under the user's focus, not the corner.
              type: "mouseWheel", x: 200, y: 300,
              deltaX: event.deltaX, deltaY: event.deltaY,
            },
          });
          return { ok: true, reason: null };
        }
        case "insertText": {
          await deps.bridge.request("POST", "/cdp", {
            spaceId, targetId, method: "Input.insertText",
            params: { text: String(event.text) },
          });
          return { ok: true, reason: null };
        }
        case "keyPress": {
          const key = String(event.key);
          const definition = keyDefinition(key);
          await deps.bridge.request("POST", "/cdp", {
            spaceId, targetId, method: "Input.dispatchKeyEvent",
            params: { type: "keyDown", ...definition },
          });
          await deps.bridge.request("POST", "/cdp", {
            spaceId, targetId, method: "Input.dispatchKeyEvent",
            params: { type: "keyUp", ...definition },
          });
          return { ok: true, reason: null };
        }
        case "dialog": {
          await deps.bridge.request("POST", "/cdp", {
            spaceId, targetId, method: "Page.handleJavaScriptDialog",
            params: {
              accept: event.action === "accept",
              promptText: event.promptText,
            },
          });
          return { ok: true, reason: null };
        }
        default:
          return { ok: false, reason: "unknown input event" };
      }
    },

    async emulation(input) {
      const entry = controlled.get(input.spaceId);
      if (entry) entry.emulationPreset = input.preset;
      const targetQuery = input.targetId ? "&targetId=" + encodeURIComponent(input.targetId) : "";
      await deps.bridge.request(
        "GET", "/emulation?spaceId=" + input.spaceId + targetQuery + "&preset=" + input.preset,
      );
      return { ok: true, preset: input.preset };
    },

    openStream(input, push) {
      const key = roomKey(input.spaceId, input.targetId);
      let room = rooms.get(key);
      if (!room) {
        room = {
          spaceId: input.spaceId, targetId: input.targetId,
          subscribers: new Set(), workerStream: null, lastState: null,
        };
        rooms.set(key, room);
      }
      const roomRef = room as typeof room & {
        streamGen?: number;
        reconnectTimer?: ReturnType<typeof setTimeout> | null;
        reconnectAttempts?: number;
      };
      if (roomRef.streamGen === undefined) roomRef.streamGen = 0;
      if (roomRef.reconnectAttempts === undefined) roomRef.reconnectAttempts = 0;
      roomRef.subscribers.add(push);
      cancelIdleRelease(input.spaceId);

      const startWorkerStream = () => {
        if (roomRef.workerStream || roomRef.subscribers.size === 0) return;
        const gen = ++roomRef.streamGen!;
        const quality = QUALITY_CDP[input.quality];
        roomRef.workerStream = deps.bridge.openStream({
          spaceId: input.spaceId,
          targetId: input.targetId,
          format: deps.settings().frameFormat,
          quality: quality.stream,
          maxWidth: input.maxWidth ?? 0,
          maxHeight: input.maxHeight ?? 0,
        }, (event) => {
          if (gen !== roomRef.streamGen) return;
          roomRef.reconnectAttempts = 0;
          const typed = event as { type?: string };
          if (typed && typed.type === "state") roomRef.lastState = event as Record<string, unknown>;
          for (const subscriber of [...roomRef.subscribers]) {
            try { subscriber(event); } catch { /* subscriber gone */ }
          }
        }, (error) => {
          if (gen !== roomRef.streamGen) return;
          for (const subscriber of [...roomRef.subscribers]) {
            try {
              subscriber({
                type: "error", code: "stream",
                message: String((error as Error).message || error),
              });
            } catch { /* subscriber gone */ }
          }
        }, () => {
          if (gen !== roomRef.streamGen) return;
          roomRef.workerStream = null;
          if (roomRef.subscribers.size > 0 && (roomRef.reconnectAttempts ?? 0) < 3) {
            const attempt = roomRef.reconnectAttempts ?? 0;
            roomRef.reconnectAttempts = attempt + 1;
            const delayMs = 250 * Math.pow(2, attempt);
            roomRef.reconnectTimer = setTimer(() => {
              roomRef.reconnectTimer = null;
              startWorkerStream();
            }, delayMs);
          }
        });
      };

      if (!roomRef.workerStream) {
        startWorkerStream();
      }

      // Replay the last known state to the new subscriber immediately.
      if (roomRef.lastState) {
        try { push(roomRef.lastState); } catch { /* gone */ }
      }

      return () => {
        roomRef.subscribers.delete(push);
        if (roomRef.subscribers.size === 0) {
          // Last viewer left: close the worker SSE at once (G3 idle CPU 0%).
          roomRef.streamGen = (roomRef.streamGen ?? 0) + 1;
          if (roomRef.reconnectTimer) {
            clearTimer(roomRef.reconnectTimer);
            roomRef.reconnectTimer = null;
          }
          if (roomRef.workerStream) {
            roomRef.workerStream.close();
            roomRef.workerStream = null;
          }
          rooms.delete(key);
          void deps.bridge.request(
            "GET",
            "/emulation?spaceId=" + input.spaceId + "&targetId=" + encodeURIComponent(input.targetId) + "&preset=desktop",
          ).catch(() => {});
          scheduleIdleRelease(input.spaceId);
        }
      };
    },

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
      for (const room of rooms.values()) {
        if (room.workerStream) room.workerStream.close();
      }
      rooms.clear();
    },
  };

  return controller;
}

/** CDP key definitions for the quick-key bar. */
function keyDefinition(key: string): Record<string, unknown> {
  switch (key) {
    case "Enter":
      return { key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    case "Tab":
      return { key: "Tab", code: "Tab", text: "\t", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
    case "Backspace":
      return { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 };
    case "Escape":
      return { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
    case "ArrowUp":
      return { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 };
    case "ArrowDown":
      return { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 };
    default:
      return { key, code: "Key" + key.toUpperCase(), text: key, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), nativeVirtualKeyCode: key.toUpperCase().charCodeAt(0) };
  }
}