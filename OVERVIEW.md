# Ego Mobile

View and control the ego lite browser running on your computer from Paseo on mobile, desktop, and web. The plugin streams the active tab as a live picture, forwards taps, drags, typing, and key presses into the page, and lists the task spaces an agent has handed to you.

Open **Ego Browser** in the sidebar or the Command Center. The screen shows the live frame, the tab strip, an address field, and a control bar with back, forward, reload, text insertion, quick keys, and a desktop or mobile site toggle.

Task spaces appear in a list above the viewport. A space an agent delegated to you is marked as waiting. Take control to interact, give control back to return it to the agent, or close the space. Creating a space opens a fresh one you own.

When an agent hands a space to you and the plugin is running, Paseo sends a notification. Opening it jumps to that space. The handoff watcher polls the daemon on an interval you set, so notifications arrive within a few seconds of the handoff.

The plugin starts a local worker process the first time you open a space. The worker attaches to ego lite over the loopback interface, holds the screencast, and exits when the parent daemon exits or after a period without activity. Closing the viewport stops the screencast immediately, so an idle browser costs no frames.

Settings live under the plugin settings screen. You can point the plugin at a specific ego-browser binary, choose the frame format and quality, turn handoff notifications on or off, set the handoff poll interval, pick a default profile, and set how long a controlled space stays controlled without input.

The worker talks to ego lite only over loopback HTTP with a per-run token. Typed text, addresses, and page content stay on your machine and are never written to logs. Navigation addresses are normalized before they reach the browser, and only HTTP and HTTPS links are opened.