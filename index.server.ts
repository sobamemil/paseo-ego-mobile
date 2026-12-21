import { execCommand, type PluginServerContext } from "@getpaseo/plugin/server";
import {
  egoEmulationRpc,
  egoFormInspectRpc,
  egoFormRefreshCaptchaRpc,
  egoFormSubmitRpc,
  egoInputRpc,
  egoNavigateRpc,
  egoProfilesListRpc,
  egoSpaceCloseRpc,
  egoSpaceControlRpc,
  egoSpaceCreateRpc,
  egoSpaceOwnerRpc,
  egoStatusRpc,
  egoStreamSubscription,
  egoSummarySubscription,
  egoTabActionRpc,
  egoTabsListRpc,
  egoWindowOpenRpc,
  type EgoStreamEvent,
  type EgoSummaryEvent,
} from "./shared/contracts";
import { egoMobileSettings } from "./shared/settings";
import { registerAgentHooks } from "./server/agent-hooks";
import {
  createAgentResumer,
  shouldResumeAfterControlRelease,
  shouldResumeAfterFormSubmit,
} from "./server/agent-resume";
import { createController, type EgoController } from "./server/controller";
import { openDesktopEgoWindow } from "./server/desktop-window";
import { createSpaceOwnerStore } from "./server/space-owners";
import { createHandoffWatcher, type HandoffWatcher } from "./server/handoff-watcher";
import { createWorkerBridge, resolveEgoBrowserPath, type WorkerBridge } from "./server/worker-manager";

export default function contribute(server: PluginServerContext) {
  const settingsHandle = server.registerSettings(egoMobileSettings);
  const runtimeState = {
    latestSettings: egoMobileSettings.schema.parse({}),
    previousBrowserPath: null as string | null,
    resolvedEgoPath: "",
  };
  const settings = () => runtimeState.latestSettings;

  const bridge: WorkerBridge = createWorkerBridge({
    egoBrowserPath: async () => {
      const resolved = await resolveEgoBrowserPath(settings().egoBrowserPath);
      if (resolved) {
        runtimeState.resolvedEgoPath = resolved;
        return resolved;
      }
      return settings().egoBrowserPath || runtimeState.resolvedEgoPath;
    },
  });

  const unsubscribeSettings = settingsHandle.subscribe((state) => {
    if (state.status !== "ready") {
      return;
    }
    runtimeState.latestSettings = state.values;
    const nextPath = state.values.egoBrowserPath;
    const pathChanged = runtimeState.previousBrowserPath !== null
      && runtimeState.previousBrowserPath !== nextPath;
    runtimeState.previousBrowserPath = nextPath;
    if (pathChanged) {
      runtimeState.resolvedEgoPath = "";
      void resolveEgoBrowserPath(nextPath).then((resolved) => {
        if (resolved) {
          runtimeState.resolvedEgoPath = resolved;
        }
      });
    }
  });

  const controller: EgoController = createController({
    bridge,
    settings,
  });

  const owners = createSpaceOwnerStore();
  const resumer = createAgentResumer({ owners, settings });
  const summarySubscribers = new Set<(event: EgoSummaryEvent) => void>();
  let latestSummary: EgoSummaryEvent | null = null;
  const watcher: HandoffWatcher = createHandoffWatcher({
    owners,
    bridge,
    settings,
    wasSelfReleased: (spaceId) => controller.wasSelfReleased(spaceId),
    notify: (input) => server.notifications.send(input),
    onSpaceEnteredWaiting: (spaceId) => resumer.resetSpace(spaceId),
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

  server.handle(egoStatusRpc, async () => {
    const result = await controller.status();
    if (result.available) {
      void watcher.pollOnce();
    }
    return result;
  });
  server.handle(egoProfilesListRpc, () => controller.profilesList());
  server.handle(egoSpaceCreateRpc, async (input) => {
    const { space } = await controller.spaceCreate(input);
    // A corrupt space-owners.json must never fail an already-succeeded creation.
    try { owners.set(space.id, input.agentId ?? null); } catch {}
    resumer.resetSpace(space.id);
    void watcher.pollOnce();
    return { space: { ...space, ownerAgentId: owners.get(space.id) } };
  });
  server.handle(egoSpaceOwnerRpc, ({ spaceId, agentId }) => {
    owners.set(spaceId, agentId);
    resumer.resetSpace(spaceId);
    void watcher.pollOnce();
    return { ok: true };
  });
  server.handle(egoSpaceControlRpc, async (input, { paseo }) => {
    const result = await controller.spaceControl(input);
    void watcher.pollOnce();
    if (shouldResumeAfterControlRelease(input, result)) {
      void resumer.resume(input.spaceId, "live_screen_done", paseo).catch(() => {});
    }
    return result;
  });
  server.handle(egoSpaceCloseRpc, async (input) => {
    const result = await controller.spaceClose(input);
    if (result.ok) {
      try { owners.set(input.spaceId, null); } catch {}
      resumer.resetSpace(input.spaceId);
    }
    void watcher.pollOnce();
    return result;
  });
  server.handle(egoWindowOpenRpc, () =>
    openDesktopEgoWindow({
      resolvedEgoPath: runtimeState.resolvedEgoPath,
      platform: process.platform,
      runCommand: execCommand,
    }),
  );
  server.handle(egoTabsListRpc, (input) => controller.tabsList(input));
  server.handle(egoTabActionRpc, (input) => controller.tabAction(input));
  server.handle(egoNavigateRpc, (input) => controller.navigate(input));
  server.handle(egoInputRpc, (input) => controller.input(input));
  server.handle(egoEmulationRpc, (input) => controller.emulation(input));
  server.handle(egoFormInspectRpc, (input) => controller.inspectForm(input));
  server.handle(egoFormRefreshCaptchaRpc, (input) => controller.refreshCaptcha(input));
  server.handle(egoFormSubmitRpc, async (input, { paseo }) => {
    const result = await controller.submitForm(input);
    if (shouldResumeAfterFormSubmit(input, result)) {
      void watcher.pollOnce();
      void resumer.resume(input.spaceId, "inline_quick_fill", paseo).catch(() => {});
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

  const unregisterAgentHooks = registerAgentHooks(server, {
    owners,
    settings,
    onOwnershipChanged: () => {
      void watcher.pollOnce();
    },
  });

  void resolveEgoBrowserPath(settings().egoBrowserPath).then((resolved) => {
    if (resolved) {
      runtimeState.resolvedEgoPath = resolved;
    }
  });

  watcher.start();

  return async () => {
    resumer.dispose();
    unregisterAgentHooks();
    watcher.stop();
    await unsubscribeSettings();
    await controller.dispose();
    await bridge.dispose();
  };
}
