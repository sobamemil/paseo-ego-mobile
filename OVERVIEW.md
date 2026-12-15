# Ego Mobile

Open **Ego Mobile** in the Paseo sidebar, Command Center, or a Workspace Panel. The workspace slash command is `/ego-mobile`. Choose a space to see its active browser tab. A panel follows the space name and restores its default title when you return to the list.

## Setup

Use Paseo 0.20.3 or later on macOS, Linux, or Windows. Install ego lite on the same computer as the Paseo daemon first. The host looks up `ego-browser` from your settings, `EGO_BROWSER_PATH` or `EGO_BROWSER_BIN`, `PATH`, and standard per-OS installation folders. If the daemon cannot locate it, set the executable path in **Ego Mobile Settings**. The client runs on mobile, desktop, and web.

## Using a space

- **Live Screen** shows the active tab. Direct Screen Typing uses the keyboard in the screen view, and desktop web supports mouse wheel scrolling.
- **Quick Fill** appears for recognized login, sign-up, and verification forms across multiple languages. When enabled, non-background agents receive the `ego_mobile_bind_space` tool so waiting spaces appear directly in that chat. Unassigned waiting spaces can also appear in chat or in the space list.
- Choose **Done** when finished. Closing the screen attempts a best-effort release, and reaching the idle cleanup timeout also releases mobile control and stops streams.

The settings screen includes frame format (JPEG by default), quality, handoff notifications, check interval, dynamic profile selection by name, idle release timeout, automatic agent binding, unassigned chat banner toggle, and custom search engine URL. Numeric edits and search URLs are checked when you leave the field.

## Data and limitations

The plugin generates `worker.mjs` and `worker-config.json` with owner-only permissions (`0600`) inside the plugin runtime directory (`0700`) to run the local browser bridge. The bridge listens on loopback only, verifies requests with a per-launch Bearer token, limits `POST /cdp` to navigation, input, dialog, and viewport emulation methods, and exits when idle without active streams, controlled spaces, or waiting spaces.

Quick Fill inspects form metadata such as field labels, types, and autocomplete hints without reading field values or cookies. Frames and submitted text travel through Paseo, so a visible page can contain sensitive information. The plugin does not provide a credential vault. Some forms require manual completion on **Live Screen**.
