import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  egoEmulationRpc,
  egoInputRpc,
  egoNavigateRpc,
  egoSpaceCloseRpc,
  egoSpaceControlRpc,
  egoSpaceCreateRpc,
  egoStatusRpc,
  egoStreamSubscription,
  egoSummarySubscription,
  egoTabActionRpc,
  egoTabsListRpc,
  type EgoStreamEvent,
  type EgoSummaryEvent,
} from "./shared/contracts";
import { egoMobileSettings } from "./shared/settings";
import { createController, type EgoController } from "./server/controller";
import { createHandoffWatcher, type HandoffWatcher } from "./server/handoff-watcher";
import { createWorkerBridge, resolveEgoBrowserPath, type WorkerBridge } from "./server/worker-manager";

export default function contribute(server: PluginServerContext): () => void {
  const settingsHandle = server.registerSettings(egoMobileSettings);
  let latestSettings = egoMobileSettings.schema.parse({});
  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    if (state.status === "ready") latestSettings = state.values;
  });
  const settings = () => latestSettings;

  // Resolved once at startup; the bridge reads it lazily on spawn.
  let resolvedEgoPath = "";

  const bridge: WorkerBridge = createWorkerBridge({
    egoBrowserPath: () => settings().egoBrowserPath || resolvedEgoPath,
  });

  const controller: EgoController = createController({
    bridge,
    settings,
  });

  const summarySubscribers = new Set<(event: EgoSummaryEvent) => void>();
  let latestSummary: EgoSummaryEvent | null = null;
  const watcher: HandoffWatcher = createHandoffWatcher({
    bridge,
    settings,
    wasSelfReleased: (spaceId) => controller.wasSelfReleased(spaceId),
    notify: (input) => server.notifications.send(input),
    onSummary: (summary) => {
      const event: EgoSummaryEvent = { type: "summary", ...summary };
      latestSummary = event;
      for (const push of [...summarySubscribers]) {
        try {
          void Promise.resolve(push(event)).catch(() => {
            summarySubscribers.delete(push);
          });
        } catch {
          summarySubscribers.delete(push);
        }
      }
    },
  });

  server.handle(egoStatusRpc, () => controller.status());
  server.handle(egoSpaceCreateRpc, async (input) => {
    const result = await controller.spaceCreate(input);
    void watcher.pollOnce();
    return result;
  });
  server.handle(egoSpaceControlRpc, async (input) => {
    const result = await controller.spaceControl(input);
    void watcher.pollOnce();
    return result;
  });
  server.handle(egoSpaceCloseRpc, async (input) => {
    const result = await controller.spaceClose(input);
    void watcher.pollOnce();
    return result;
  });
  server.handle(egoTabsListRpc, (input) => controller.tabsList(input));
  server.handle(egoTabActionRpc, (input) => controller.tabAction(input));
  server.handle(egoNavigateRpc, (input) => controller.navigate(input));
  server.handle(egoInputRpc, (input) => controller.input(input));
  server.handle(egoEmulationRpc, (input) => controller.emulation(input));

  server.handle(egoStreamSubscription, (input, context) => {
    let closed = false;
    let inFlight = false;
    let pendingFrame: EgoStreamEvent | null = null;
    let close = () => {};

    const cleanup = () => {
      if (closed) return;
      closed = true;
      pendingFrame = null;
      close();
    };

    const pushEvent = (event: unknown) => {
      if (closed || context.signal.aborted) return;
      const streamEvent = event as EgoStreamEvent;
      if (inFlight) {
        if (streamEvent && typeof streamEvent === "object" && streamEvent.type === "frame") {
          pendingFrame = streamEvent;
        }
        return;
      }
      inFlight = true;
      try {
        Promise.resolve(context.push(streamEvent))
          .catch(() => {
            cleanup();
          })
          .finally(() => {
            inFlight = false;
            if (!closed && pendingFrame) {
              const next = pendingFrame;
              pendingFrame = null;
              pushEvent(next);
            }
          });
      } catch {
        inFlight = false;
        cleanup();
      }
    };

    close = controller.openStream(input, pushEvent);
    context.signal.addEventListener("abort", cleanup);
  });

  server.handle(egoSummarySubscription, (_input, context) => {
    const push = context.push as (event: EgoSummaryEvent) => void;
    summarySubscribers.add(push);
    context.signal.addEventListener("abort", () => {
      summarySubscribers.delete(push);
    });
    if (latestSummary) {
      try {
        void Promise.resolve(push(latestSummary)).catch(() => {
          summarySubscribers.delete(push);
        });
      } catch {
        summarySubscribers.delete(push);
      }
    } else {
      void watcher.pollOnce();
    }
  });

  void resolveEgoBrowserPath(settings().egoBrowserPath, async () => {}).then((resolved) => {
    if (resolved) resolvedEgoPath = resolved;
  });

  watcher.start();

  return () => {
    watcher.stop();
    unsubscribeSettings();
    void controller.dispose();
    void bridge.dispose();
  };
}