# Ego Mobile

Ego Mobile shows a local [ego lite](https://ego.app) browser in Paseo. The client offers Live Screen, Direct Screen Typing, and Quick Fill for recognized multilingual forms. A chat footer can show an inline sign-in card for spaces bound to that agent or unassigned waiting spaces.

## Setup

Use Paseo 0.20.3 or later on macOS, Linux, or Windows. Install ego lite on the daemon host. The server resolves `ego-browser` across the configured path, `EGO_BROWSER_PATH` and `EGO_BROWSER_BIN`, `PATH` (including `.exe`, `.cmd`, and `.bat` on Windows), and OS-specific install directories. The client targets mobile, desktop, and web.

## Client entry points

`index.client.tsx` registers a screen, a sidebar header item, a settings screen, a Workspace Panel, a global Command Center item, a chat footer item, and the workspace command `/ego-mobile`. The panel uses the selected space name as its title and restores the default title in the list or offline state. Desktop web isolates DOM wheel listeners inside `client/web.ts` gated by `Platform.OS === "web"`, and preserves hidden-input focus when pressing utility keys (`Tab`, `Esc`, `Backspace`).

## Host settings

The settings screen (`client/settings.tsx`) opens with a live host connection card showing `ego lite` availability, detected profile count, space count, waiting count, and a refresh button. Every option includes an expandable `ⓘ` help note, grouped into three sections:

| Section | Setting | Default | Behavior |
| --- | --- | --- | --- |
| Display & Stream | Frame format | `jpeg` | Segmented toggle for `JPEG` or `WebP`. |
| Display & Stream | Quality | `medium` | Segmented toggle for `low`, `medium`, or `high`. |
| Display & Stream | Auto-release when idle | `120` seconds | Whole seconds from `30` to `900`. Clears emulation, stops streams, and releases space control. |
| Agent Handoff & Alerts | Auto-bind browsers to chats | On | Inject `PASEO_EGO_MOBILE_AGENT_ID`, `ego_mobile_bind_space`, and a short system note across all providers. |
| Agent Handoff & Alerts | Show unassigned waiting spaces | On | Show unowned waiting spaces in chat when no space is bound to the current agent. |
| Agent Handoff & Alerts | Notify on sign-in requests | On | Notify on a transition into a waiting state. |
| Agent Handoff & Alerts | Waiting check interval | `5` seconds | Whole seconds from `3` to `60`. |
| Browser & Search | Default profile | Default (automatic) | Choose a loaded profile by name when ego lite is reachable. |
| Browser & Search | Default search engine | Google (`{query}`) | One-tap preset chips (`Google`, `DuckDuckGo`, `Naver`, `Custom`). Custom expands an HTTP/HTTPS URL field supporting `{query}`. |
| Browser & Search | Advanced: ego-browser path | Empty | Collapsible path override. Blank enables automatic detection. |

## Server contract

The server handles thirteen RPCs:

- Status, profiles, and spaces: `ego.status`, `ego.profiles.list`, `ego.space.create`, `ego.space.owner`, `ego.space.control`, `ego.space.close`
- Tabs and navigation: `ego.tabs.list`, `ego.tab.action`, `ego.navigate`
- Interaction: `ego.input`, `ego.emulation`, `ego.form.inspect`, `ego.form.submit`

The two subscriptions are `ego.stream` for tab frames and state, and `ego.summary` for space lists and handoff status. `agent.open.before` binds non-background agents across all providers, and `agent.archive.after` cleans up archived agent ownership. Closing `BrowserSession` sends a best-effort control release on unmount, and **Done** releases immediately.

## Runtime and data

The plugin stores space-to-agent mappings and runtime files under `PASEO_PLUGIN_DATA_DIR` (or `PASEO_HOME/plugin-data/<plugin-id>`). The runtime directory uses mode `0700` and `worker.mjs`, `worker-config.json`, and `worker-ready.json` are written atomically with mode `0600`. The worker uses a minimal environment whitelist, binds loopback only, checks Bearer tokens in constant time, caps JSON request bodies at 256 KB (`413`), and enforces a `POST /cdp` allowlist (`403` otherwise).

Quick Fill inspects form metadata (labels, field types, autocomplete hints, or `fallbackKind` when no label is present) and injects values with `Runtime.callFunctionOn` structured arguments rather than `Runtime.evaluate` string concatenation. Passive `/spaces?passive=1` polls and `/heartbeat` calls do not keep the worker alive indefinitely, so the worker exits when idle without active streams, controlled spaces, or waiting spaces.

## Development

- `npm run typecheck` checks the client and server with TypeScript.
- `npm test` runs `tsx --test tests/*.test.ts`. The worker harness uses a simulated browser.
- `npm run check` combines type checking and the test suite.
- Keep browser globals out of client components. Put web-only DOM listeners in `client/web.ts`.
