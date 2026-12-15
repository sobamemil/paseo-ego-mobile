import { EgoStreamEventSchema, type EgoStreamEvent } from "../shared/contracts";
import { QUALITY_MAP } from "../shared/settings";
import type { ControllerDeps, EgoController } from "./controller";
import type { StreamHandle } from "./worker-manager";

interface StreamRoom {
  spaceId: number;
  subscribers: Set<(event: EgoStreamEvent) => void>;
  stream: StreamHandle | null;
  lastState: EgoStreamEvent | null;
  generation: number;
  attempts: number;
  timer?: ReturnType<typeof setTimeout>;
}

export function createStreamRooms(
  deps: ControllerDeps,
  cancelIdle: (spaceId: number) => void,
  scheduleIdle: (spaceId: number) => void,
  onViewportSize?: (spaceId: number, targetId: string, size: { width: number; height: number }) => void,
) {
  const rooms = new Map<string, StreamRoom>();
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? clearTimeout;

  function stop(room: StreamRoom) {
    room.generation++;
    if (room.timer) clearTimer(room.timer);
    room.timer = undefined;
    room.stream?.close();
    room.stream = null;
  }

  const openStream: EgoController["openStream"] = (input, push) => {
    const { spaceId, targetId } = input;
    const key = spaceId + ":" + targetId;
    const room: StreamRoom = rooms.get(key) ?? {
      spaceId, subscribers: new Set(), stream: null, lastState: null, generation: 0, attempts: 0,
    };
    rooms.set(key, room);
    room.subscribers.add(push);
    cancelIdle(spaceId);

    function publish(event: EgoStreamEvent) {
      for (const subscriber of room.subscribers) {
        try { subscriber(event); } catch { /* subscriber gone */ }
      }
    }

    function start() {
      if (room.stream || room.timer || !room.subscribers.size) return;
      const generation = ++room.generation;
      const effectiveQuality = deps.settings().quality ?? input.quality;
      const preset = QUALITY_MAP[effectiveQuality];
      room.stream = deps.bridge.openStream({
        spaceId, targetId,
        format: deps.settings().frameFormat,
        quality: preset.quality,
        settleMs: preset.settleMs,
        maxWidth: input.maxWidth ?? 0,
        maxHeight: input.maxHeight ?? 0,
      }, (raw) => {
        if (generation !== room.generation) return;
        const event = EgoStreamEventSchema.safeParse(raw);
        if (!event.success) return;
        room.attempts = 0;
        if (event.data.type === "frame" && event.data.width > 0 && event.data.height > 0) {
          onViewportSize?.(spaceId, targetId, { width: event.data.width, height: event.data.height });
        }
        if (event.data.type === "state") room.lastState = event.data;
        publish(event.data);
      }, (error) => {
        if (generation === room.generation) {
          publish({ type: "error", code: "stream", message: error.message });
        }
      }, () => {
        if (generation !== room.generation) return;
        room.stream = null;
        if (room.subscribers.size && room.attempts < 3) {
          room.timer = setTimer(() => {
            room.timer = undefined;
            start();
          }, 250 * 2 ** room.attempts++);
        }
      });
    }

    start();
    if (room.lastState) push(room.lastState);
    return () => {
      if (!room.subscribers.delete(push) || room.subscribers.size) return;
      stop(room);
      rooms.delete(key);
      void deps.bridge.request("GET", "/emulation?spaceId=" + spaceId +
        "&targetId=" + encodeURIComponent(targetId) + "&preset=desktop").catch(() => {});
      if (![...rooms.values()].some(other => other.spaceId === spaceId)) scheduleIdle(spaceId);
    };
  };

  return {
    openStream,
    hasSpace(spaceId: number): boolean {
      for (const room of rooms.values()) {
        if (room.spaceId === spaceId && room.subscribers.size > 0) {
          return true;
        }
      }
      return false;
    },
    stopSpace(spaceId: number) {
      for (const room of rooms.values()) if (room.spaceId === spaceId) stop(room);
    },
    dispose() {
      for (const room of rooms.values()) stop(room);
      rooms.clear();
    },
  };
}
