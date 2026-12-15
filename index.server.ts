import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  egoEmulationRpc,
  egoFormInspectRpc,
  egoFormSubmitRpc,
  egoInputRpc,
  egoNavigateRpc,
  egoSpaceCloseRpc,
  egoSpaceControlRpc,
  egoSpaceCreateRpc,
  egoSpaceOwnerRpc,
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
import { createSpaceOwnerStore } from "./server/space-owners";
import { createHandoffWatcher, type HandoffWatcher } from "./server/handoff-watcher";
import { createWorkerBridge, resolveEgoBrowserPath, type WorkerBridge } from "./server/worker-manager";

export default function contribute(server: PluginServerContext) {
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

  const owners = createSpaceOwnerStore();
  const summarySubscribers = new Set<(event: EgoSummaryEvent) => void>();
  let latestSummary: EgoSummaryEvent | null = null;
  const watcher: HandoffWatcher = createHandoffWatcher({
    owners,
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
    const { space } = await controller.spaceCreate(input);
    // A corrupt space-owners.json must never fail an already-succeeded creation.
    try { owners.set(space.id, input.agentId ?? null); } catch {}
    void watcher.pollOnce();
    return { space: { ...space, ownerAgentId: owners.get(space.id) } };
  });
  server.handle(egoSpaceOwnerRpc, ({ spaceId, agentId }) => {
    owners.set(spaceId, agentId);
    void watcher.pollOnce();
    return { ok: true };
  });
  server.handle(egoSpaceControlRpc, async (input) => {
    const result = await controller.spaceControl(input);
    void watcher.pollOnce();
    return result;
  });
  server.handle(egoSpaceCloseRpc, async (input) => {
    const result = await controller.spaceClose(input);
    if (result.ok) {
      try { owners.set(input.spaceId, null); } catch {}
    }
    void watcher.pollOnce();
    return result;
  });
  server.handle(egoTabsListRpc, (input) => controller.tabsList(input));
  server.handle(egoTabActionRpc, (input) => controller.tabAction(input));
  server.handle(egoNavigateRpc, (input) => controller.navigate(input));
  server.handle(egoInputRpc, (input) => controller.input(input));
  server.handle(egoEmulationRpc, (input) => controller.emulation(input));
  server.handle(egoFormInspectRpc, (input) => controller.inspectForm(input));
  server.handle(egoFormSubmitRpc, async (input) => {
    const result = await controller.submitForm(input);
    if (input.mode === "inline" && result.completed) {
      void watcher.pollOnce();
    }
    return result;
  });

  server.handle(egoStreamSubscription, (input, context) => {
    let closed = false;
    let inFlight = false;
    // Coalesce fast frames without losing a title, navigation, or dialog update.
    const pending = new Map<EgoStreamEvent["type"], EgoStreamEvent>();
    let close = () => {};

    const cleanup = () => {
      if (closed) return;
      closed = true;
      pending.clear();
      close();
    };

    const pushEvent = (streamEvent: EgoStreamEvent) => {
      if (closed || context.signal.aborted) return;
      if (inFlight) {
        // Delete first so a coalesced event keeps chronological arrival order.
        pending.delete(streamEvent.type);
        pending.set(streamEvent.type, streamEvent);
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
            const next = pending.values().next();
            if (!closed && !next.done) {
              pending.delete(next.value.type);
              pushEvent(next.value);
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
    const push = (event: EgoSummaryEvent) => context.push(event);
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

  return async () => {
    watcher.stop();
    await unsubscribeSettings();
    await controller.dispose();
    await bridge.dispose();
  };
}
