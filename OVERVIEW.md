# Ego Mobile

View and control the ego lite browser running on your computer from Paseo on mobile, desktop, and web. The plugin streams the active tab as a live picture, forwards taps, drags, typing, and key presses into the page, and lists the task spaces an agent has handed to you.

Open **Ego Mobile** from the sidebar or Command Center and choose a space. Tap an editable field to open the matching keyboard. Passwords are masked by default. Use More to switch between mobile and desktop mode, open a new tab, copy the URL, or reset zoom.

A waiting space appears in the chat of its assigned agent. Unassigned spaces remain available from the sidebar. Select **Done** to give back control.

When an agent hands a space to you and the plugin is running, Paseo sends a notification. Opening it jumps to that space. The handoff watcher polls the daemon on an interval you set, so notifications arrive within a few seconds of the handoff.

The plugin starts a local worker process when the plugin loads. The worker attaches to ego lite over the loopback interface, holds the screencast, and exits when the parent daemon exits or after a period without activity. Closing the viewport stops the screencast immediately, so an idle browser costs no frames.

Settings live under the plugin settings screen. You can point the plugin at a specific ego-browser binary, choose the frame format and quality, turn handoff notifications on or off, set the handoff poll interval, pick a default profile, and set how long a controlled space stays controlled without input.

The local worker uses a per-run token. Page images and text you explicitly send travel through Paseo. Tapping a field never reads its existing value. Space and agent ID associations are stored on the daemon host.
