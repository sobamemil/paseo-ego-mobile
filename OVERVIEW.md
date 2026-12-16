# Ego Mobile 0.7.2

Use the **same ego lite browser space** from Paseo on mobile, desktop or the web. The browser runs on the daemon host. Changing clients does not create a separate copy of the page.

## Connect the host

- Use **Paseo 0.20.3+** and install ego lite on the same macOS, Linux or Windows computer as the Paseo daemon.
- Check **Settings → Plugins → Ego Mobile Settings**. The connection card shows profile, space and waiting counts when connected. If offline, start ego lite and use **Retry**. Set **Advanced: ego-browser path** only when automatic detection misses your installation.
- Open Ego Mobile from the sidebar, Command Center, a workspace panel or `/ego-mobile` in a workspace. A panel title follows your selected space and resets on return to the list.

## Which view should I use?

| Situation | View |
| --- | --- |
| A linked task is waiting | Check the card at the bottom of that chat. Verify the space and destination before interacting. |
| A supported form is recognized | **Quick Fill** can present a compact form in the chat card or browser view. Recognition supports multiple languages but is not universal. A supported image CAPTCHA still needs a person to read it. |
| You need the full page | **Live Screen** shows the active tab. Scroll, zoom, switch tabs, choose a desktop or mobile layout and use **Direct Screen Typing** for focused fields. It stays selected across multi-step pages. |
| The site uses SSO or an interactive challenge | Use the original site in Live Screen. A native OS prompt or a browser extension may still require the host computer. |

### Returning to the agent

Chat binding makes it possible to associate a space with a conversation; opening a chat alone does not guarantee a match. If enabled, an unassigned waiting space may appear where no linked space is available.

**Done** can resume a linked, idle agent after a successful handoff. Completing a supported Quick Fill form **inside chat** can also request a resume. A form that remains open, closing the browser view, or idle release does not request one. Running, unavailable or permission-blocked agents may not resume. Check the chat for the next message.

## Host preferences

| Option | Default | Choices |
| --- | --- | --- |
| Frame format and quality | JPEG · Medium | JPEG or WebP; Low, Medium or High |
| Auto-release when idle | 120 seconds | 30–900 whole seconds |
| Chat binding and auto-resume | Both on | Independent switches |
| Unassigned spaces and sign-in alerts | Both on | Independent switches |
| Waiting check interval | 5 seconds | 3–60 whole seconds |
| Profile for new spaces | Automatic | A profile available on this host |
| Search engine | Google | DuckDuckGo, Naver or a custom HTTP(S) template with `{query}` |
| Browser path | Automatic | Optional path to the host executable |

## What leaves the browser?

The worker listens on host loopback, **not** on a public interface. That does not make the session device-only: screen frames and input travel between Paseo and the host. An inline form can display field labels and a cropped challenge image. Resume notices use a fixed message and the space number, not the text of the page. Ego Mobile is not a password manager.

Use only a trusted host and authorized browser spaces. Review visible tabs and notification previews before sharing a screen. If the destination or handoff looks unfamiliar, stop and confirm it on the host.
