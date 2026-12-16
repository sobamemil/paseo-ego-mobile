<p align="center">
  <img src="assets/promo/en/01-hero.png" width="100%" alt="Ego Mobile showing the same sample browser tab on a computer and a phone">
</p>

<h1 align="center">Ego Mobile</h1>

<p align="center"><strong>When your agent pauses, pick up the same browser tab on your phone.</strong></p>

<p align="center">
  <img alt="Ego Mobile 0.7.2" src="https://img.shields.io/badge/version-0.7.2-61E7FB?style=flat-square">
  <img alt="Paseo 0.20.3+" src="https://img.shields.io/badge/Paseo-0.20.3%2B-A7A5FF?style=flat-square">
  <img alt="Mobile, desktop and web" src="https://img.shields.io/badge/client-mobile%20%2F%20desktop%20%2F%20web-6BFACD?style=flat-square">
  <a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-82BFFF?style=flat-square"></a>
</p>

<p align="center"><a href="README.md">English</a> | <a href="README.ko.md">한국어</a></p>

## Quick start

1. Install [ego lite](https://ego.app) on the **computer running the Paseo daemon** (macOS, Linux or Windows). You need Paseo **0.20.3 or later** and the Ego Mobile plugin enabled on that host.
2. Open **Settings → Plugins → Ego Mobile Settings**. Check that ego lite is connected. If it is not, start it on the host and retry.
3. Enter `/ego-mobile` in a workspace or open **Ego Mobile** from the sidebar, Command Center or a workspace panel. Choose an existing browser space or create one.
4. Check the site and space before interacting. When you want to return control, choose **Done**. Closing the view is not a request to resume the agent.

## Three views of the same workspace

The illustrations below use sample data. See the [settings and privacy guide](OVERVIEW.md) for defaults and limits.

### 02 · Pick up a waiting task

A card in the chat footer can show a waiting space linked to that conversation. **Quick Fill** offers a compact view of recognized forms in several languages. If a supported text CAPTCHA appears as an image, you read it yourself. Use **Live Screen** for the full site, single sign-on and interactive challenges.

![Chat card with Quick Fill and Live Screen options](assets/promo/en/02-inline-quick-fill.png)

### 03 · Use the full tab

In **Live Screen**, switch tabs, scroll, zoom or change the page layout. **Direct Screen Typing** lets you type in a focused field and use shortcuts such as Tab, Esc and Paste. The view stays on the page through a multi-step flow until you switch back.

![Sample notes page with direct typing and utility keys](assets/promo/en/03-live-screen.png)

### 04 · Choose your defaults

Pick the profile used for **new** spaces, adjust frame quality or change idle release time. You can configure chat binding, notifications and automatic resume separately. Settings belong to the host, not just your phone.

![Host settings showing quality, idle release and default profile](assets/promo/en/04-settings-profiles.png)

## How the handoff works

```mermaid
flowchart LR
    A["Paseo chat or workspace"] <--> B["Ego Mobile client"]
    B <--> C["Paseo daemon on host"]
    C <--> D["Local worker"]
    D <--> E["ego lite browser space"]
    C -.->|Optional resume| F["Linked idle agent"]
```

**Done** can wake an idle, linked agent if the handoff succeeds and auto-resume is enabled. A completed **inline** Quick Fill submission can do the same. An unfinished form, closing the screen or an idle timeout is not a completion signal.

> **Privacy:** The local worker listens on loopback. Screen images and your input still travel between Paseo and the host. Use only trusted devices and your own authorized spaces. Do not paste sensitive values into agent messages.

## Development

With dependencies installed, run `npm run check` for TypeScript and the test suite. The browser harness uses simulated data; these checks do not replace an end-to-end device test.

[Host settings and limitations](OVERVIEW.md) · [MIT license](LICENSE)
