# Ego Mobile

Ego Mobile lets you take over when an agent pauses on a browser login, two-factor prompt, or CAPTCHA, and finish it directly from Paseo on your phone, tablet, desktop, or browser. Open **Ego Mobile** from the Paseo sidebar, Command Center, a Workspace Panel, the `/ego-mobile` workspace command, or the sign-in card at the bottom of an agent chat. A panel updates its title to the active space name and restores the default title when you return to the space list.

## Setup

Ego Mobile requires Paseo 0.20.3 or later on macOS, Linux, or Windows. Install ego lite on the same machine as the Paseo daemon first. The daemon checks any configured path, `EGO_BROWSER_PATH`, `EGO_BROWSER_BIN`, `PATH`, and standard per-OS installation folders to locate `ego-browser` automatically.

Open **Settings → Plugins → Ego Mobile Settings** to check the live connection card at the top. When connected, it displays the detected profile count, active space count, and waiting spaces. If automatic detection cannot find `ego-browser`, expand **Advanced: ego-browser path** in the settings screen and enter the executable path.

## Quick Fill and Live Screen

- **Quick Fill**: Detects login, sign-up, and verification forms across multiple languages, including non-standard `onclick` and detached SPA submit controls, and renders native fields inside the chat footer card or the browser view. When a login form includes an image-based text CAPTCHA, Quick Fill captures only the cropped CAPTCHA image box with an optional refresh button so you can type it manually. Interactive challenges (reCAPTCHA, Turnstile, hCaptcha) and single sign-on flows stay on **Live Screen**.
- **Live Screen**: Streams the active browser tab so you can tap, scroll (including mouse wheel scrolling on desktop web), switch between desktop and mobile layouts, manage tabs, handle browser dialogs, and type or paste text through the Direct Screen Typing utility bar. Staying in **Live Screen** persists across multi-step sign-in screens until you explicitly switch back to **Quick Fill**. If `ego lite` starts offline, the screen recovers automatically once reachable and provides a **Retry** button.
- **Chat binding and auto-resume**: When enabled, non-background agents across all providers receive the `ego_mobile_bind_space` tool so waiting spaces appear right inside that conversation. Unassigned waiting spaces can also appear in chat when no space is bound to the current agent. When **Auto-resume agent when done** is enabled (default), tapping **Done** or finishing an inline Quick Fill sign-in sends a short fixed prompt to wake the idle bound agent and continue its task.
- **Returning control**: Tap **Done** when finished to return control to the agent. Closing the screen also releases control without auto-resuming, and reaching the idle auto-release timeout clears viewport emulation, stops active streams, and returns control automatically.

## Settings

Settings are grouped into three sections, and each option includes an expandable `ⓘ` help note:

- **Display & Stream**: Frame format (`JPEG` by default or `WebP`), quality (`Low`, `Medium`, `High`), and idle auto-release timeout (`30–900` seconds, default `120`).
- **Agent Handoff & Alerts**: Toggle automatic chat binding (`ego_mobile_bind_space`), automatic agent resume when done, unassigned waiting spaces in chat, sign-in request notifications, and the waiting check interval (`3–60` seconds, default `5`).
- **Browser & Search**: Choose the default ego lite profile by name when connected, pick a default address bar search engine with one-tap presets (`Google`, `DuckDuckGo`, `Naver`, or a `Custom` URL template using `{query}`), and optionally override the `ego-browser` executable path.

## Privacy, security, and limits

To bridge the local browser, the plugin generates `worker.mjs`, `worker-config.json`, and `worker-ready.json` with owner-only permissions (`0600`) inside a private runtime directory (`0700`), and passes launch configuration via isolated module URL query parameters without mutating shared host environment variables. The bridge listens only on loopback, authenticates requests with a per-launch Bearer token, restricts `POST /cdp` to navigation, input, dialog, and viewport emulation methods, and exits automatically once no active streams, controlled spaces, or waiting spaces remain.

Quick Fill inspects only form metadata such as field labels, input types, and autocomplete hints, without reading existing field values, browser cookies, or CAPTCHA image URLs. For image-based text CAPTCHAs, only a bounded cropped raster screenshot (up to 96 KB base64) is returned for manual human entry. Auto-resume prompts contain only the space number and never include page content, URLs, or credentials. Screen frames and submitted text travel through Paseo between your client and daemon host, so visible browser tabs can contain sensitive information. Ego Mobile does not include a credential vault, and native desktop OS/browser popups (such as macOS Keychain or extension verification sheets) or interactive OAuth and CAPTCHA challenges must be handled directly on **Live Screen** or on the host machine.
