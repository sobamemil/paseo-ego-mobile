# Ego Mobile

A Paseo plugin that puts the local [ego lite](https://ego.app) browser inside Paseo on mobile, desktop, and web. You see the active tab as a live screencast, send taps, drags, text, and key presses, manage tabs, and pick up task spaces that agents hand to you.

## How it works

```
Paseo client (React)  <->  plugin server (index.server.ts)
                              |
                              v
                        controller (RPC logic, stream rooms)
                              |
                              v
                        worker bridge (loopback HTTP + SSE)
                              |
                              v
                   worker.mjs child process  <->  ego lite (CDP)
```

- The plugin server registers ten RPCs and two subscriptions, and owns one worker bridge and one handoff watcher.
- The worker bridge spawns `ego-browser nodejs -e ...` with a config file (0600) under `PASEO_HOME/plugin-data/ego-mobile/runtime/` (0700). The worker binds `127.0.0.1:0`, writes an atomic ready file with its port, and keeps `server.keepAliveTimeout` at 120 seconds so idle connections survive.
- The worker attaches to a tab with `Target.attachToTarget`, enables `Page`, and runs `Page.startScreencast`. Every `Page.screencastFrame` is acked immediately and forwarded over loopback SSE. The controller multiplexes one worker stream per space and tab into as many client subscribers as you like, replays the last state to new viewers, and closes the worker stream when the last viewer leaves.
- CDP commands are fire-and-forget on the ego side, so the worker correlates responses by numeric id with a timeout and also listens for send errors.
- A watchdog inside the worker exits when the parent process disappears or after the idle timeout without activity. Liveness is probed with `GET /ping`, never by child exit code.
- The handoff watcher polls task space ownership, seeds on the first poll, notifies when a space enters `agentDelegatedToUser` (unless the plugin released it moments ago), and broadcasts a summary for the spaces list and agent chat banners.

## Requirements

- Paseo 0.20.3 or newer.
- ego lite installed on the same machine as the Paseo daemon, with the `ego-browser` CLI reachable from PATH or pointed at by the `ego-browser path` setting.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| ego-browser path | empty | Binary path. Empty resolves from PATH. |
| Frame format | webp | Screencast image format, webp or jpeg. |
| Quality | medium | Low, medium, or high. Maps to CDP quality and settle values. |
| Notify when an agent hands off | on | Send a Paseo notification on handoff. |
| Handoff poll seconds | 5 | Ownership poll interval, 3 to 60. |
| Default profile id | empty | Profile used when creating a space without one. |
| Idle release seconds | 120 | Release control after this long without input, 30 to 900. |

## RPCs and subscriptions

- `ego.status`, `ego.space.create`, `ego.space.owner`, `ego.space.control`, `ego.space.close`
- `ego.tabs.list`, `ego.tab.action`, `ego.navigate`, `ego.input`, `ego.emulation`
- `ego.stream` subscription pushes frame, state, and error events for one space and tab.
- `ego.summary` subscription pushes spaces and waiting spaces with their optional `ownerAgentId`.

## Agent handoffs

Pass `agentId` to `ego.space.create`, or call `ego.space.owner` with `{ "spaceId": 42, "agentId": "agent-id" }`. Use `null` to clear the owner. The first waiting space for that agent appears in its chat. Unassigned spaces remain available in the sidebar and through notifications.

Local scripts can atomically replace `$PASEO_HOME/plugin-data/ego-mobile/space-owners.json` with a JSON object such as `{"42":"agent-id"}`. Preserve other entries and use mode `0600`. The default Paseo home is `$HOME/.paseo`. The watcher reloads changes on its next poll and removes IDs missing from a successful space list.

## Security

- The worker listens on loopback only and requires a per-run bearer token.
- The tap response contains editability, keyboard type, and up to 60 placeholder characters. It never reads the field value. Text you explicitly send travels through the input RPC to the browser.
- Navigation addresses pass through a normalizer that accepts only HTTP and HTTPS links and turns plain phrases into a search query.
- The runtime directory is 0700 and the config and ready files are 0600.

## Repository layout

```
index.client.tsx      client entry: screen, sidebar item, settings screen
index.server.ts       server entry: RPC handlers, subscriptions, watcher
client/               screens, viewport, input bar, spaces list, web helpers
server/               controller, worker bridge, worker script, handoff watcher
shared/               Zod contracts, settings, geometry helpers
```

## Development

- `npm run typecheck` runs the TypeScript compiler with no DOM lib.
- `npm test` runs the unit tests with tsx. Worker integration tests launch a local Node process with a simulated ego API.
- Client code must not touch DOM globals outside `client/web.ts`, which is gated on `Platform.OS === "web"`.
