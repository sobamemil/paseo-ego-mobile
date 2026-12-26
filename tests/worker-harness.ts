import { z } from "zod";
import { EgoStreamEventSchema } from "../shared/contracts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerScript } from "../server/worker-source";

const script = buildWorkerScript();

// --- Behavioral harness -----------------------------------------------------
//
// The generated worker runs inside "ego-browser nodejs" with a globalThis.ego
// API. These tests spawn the real script under plain node with a fake ego and
// drive its loopback HTTP/SSE surface, so frame dimensions, settle timing and
// emulation state are verified end to end rather than by regex alone.

export interface WorkerEvent {
  type: string;
  sequence?: number;
  width?: number;
  height?: number;
  dataBase64?: string;
  emulation?: string | null;
  [key: string]: unknown;
}

interface CdpCall {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string | null;
}

interface FakeSpace {
  id: number;
  name: string;
  ownership: "agent" | "agentDelegatedToUser" | "user";
}

interface FakeEgoState {
  spaces: FakeSpace[];
  egoCalls: string[];
}

interface FakeWorker {
  child: ChildProcess;
  dir: string;
  token: string;
  base: string;
  calls(): CdpCall[];
  count(method: string): number;
  stderr(): string;
  emitFrame(data: string, metadata?: Record<string, unknown>): void;
  emitCdpEvent(method: string, params?: Record<string, unknown>): void;
  setPage(scenario: string): Promise<void>;
  setSpaces(spaces: FakeSpace[]): Promise<void>;
  setFixedShot(data: string | null): Promise<void>;
  readScrollCalls(): Promise<Array<{ tagName: string; type: string; opts: unknown }>>;
  readEgoState(): Promise<FakeEgoState>;
  failCdp(method: string | null): Promise<void>;
  failEgo(method: string | null, times?: number): Promise<void>;
  setPreexistingDialog(active: boolean): Promise<void>;
  setNoDialogOnHandle(active: boolean): Promise<void>;
  dismissDialogExternally(): Promise<void>;
  readSubmitted(): Promise<unknown>;
  hold(method: string): Promise<void>;
  release(method: string): Promise<void>;
  setEgoCursorDelay(ms: number): Promise<void>;
  request(method: "GET" | "POST", path: string, data?: unknown): Promise<{ status: number; body: unknown }>;
  openSse(query: string, events: WorkerEvent[]): { close(): void };
  dispose(): void;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  message = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + message);
    await sleep(25);
  }
}

function fakeEgoPreamble(
  configPath: string,
  workerPath: string,
  callsPath: string,
  options: { createSpaceId?: number } = {},
): string {
  const createSpaceId = options.createSpaceId ?? 2;
  return `
import { appendFileSync } from "node:fs";
const callsPath = ${JSON.stringify(callsPath)};
let shot = 0;
let fixedShot = null;
let scrollCalls = [];
let focused = null;
let blocked = null;
let preexistingDialog = false;
let noDialogOnHandle = false;
const PREEXISTING_DIALOG_BLOCKED_METHODS = new Set([
  "Page.enable",
  "Page.captureScreenshot",
  "Emulation.setDeviceMetricsOverride",
  "Input.dispatchMouseEvent",
  "Runtime.evaluate",
  "Page.getLayoutMetrics",
]);
let failingCdpMethod = null;
let failingEgoMethod = null;
let failingEgoRemaining = 0;
let fakeSpaces = [{ id: 1, name: "space", ownership: "agent" }];
let emulatedViewport = null;
let fakeProfiles = [
  { id: "prof-1", name: "Work Profile" },
  { id: "Profile 9", name: "" },
  { id: "Profile 10", name: "   " },
];
let nextCreateSpaceId = ${JSON.stringify(createSpaceId)};
let egoCalls = [];
let currentTaskSpace = null;
let egoCursorDelayMs = 0;
const heldMethods = new Set();
const heldResponses = new Map();
let pageState = {
  location: { href: "https://example.test/", origin: "https://example.test", pathname: "/" },
  title: "Tab",
  cookie: "session=SECRET_COOKIE_DO_NOT_LEAK",
  body: { tagName: "BODY", children: [] },
  activeElement: null,
  lastSubmission: null,
  captchaVersion: 0,
  openSyncDialog: null,
  failEvalAfterSubmit: false,
};
class FakeHTMLInputElement {}
Object.defineProperty(FakeHTMLInputElement.prototype, "value", {
  get() { return this._value ?? ""; },
  set(next) {
    if (this._ignoreValueSet) return;
    if (typeof this._formatValue === "function") {
      this._value = this._formatValue(String(next));
      return;
    }
    this._value = String(next);
  },
  configurable: true,
});
class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.composed = Boolean(init.composed);
  }
}
class FakeInputEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.inputType = init.inputType || "";
    this.data = init.data ?? null;
  }
}
function findElementById(root, id) {
  if (!root || !id) return null;
  for (const child of root.children || []) {
    if (child.id === id) return child;
    const inShadow = child.shadowRoot ? findElementById(child.shadowRoot, id) : null;
    if (inShadow) return inShadow;
    const nested = findElementById(child, id);
    if (nested) return nested;
  }
  return null;
}
function makeEl(tagName, props = {}, children = []) {
  const upperTag = tagName.toUpperCase();
  const attrs = { ...(props.attrs || {}) };
  const el = upperTag === "INPUT" ? new FakeHTMLInputElement() : {};
  Object.assign(el, {
    tagName: upperTag,
    id: props.id || "",
    name: props.name || "",
    type: props.type || "",
    placeholder: props.placeholder || "",
    disabled: Boolean(props.disabled),
    readOnly: Boolean(props.readOnly),
    hidden: Boolean(props.hidden),
    className: props.className || "",
    htmlFor: props.htmlFor || "",
    textContent: props.textContent || "",
    innerText: props.innerText || props.textContent || "",
    style: props.style || { display: "block", visibility: "visible" },
    rect: props.rect || { left: 10, top: 20, width: 200, height: 32 },
    complete: props.complete !== undefined ? props.complete : true,
    naturalWidth: props.naturalWidth !== undefined ? props.naturalWidth : 120,
    src: props.src || (attrs.src || ""),
    currentSrc: props.currentSrc || props.src || (attrs.src || ""),
    shadowRoot: props.shadowRoot || null,
    parentElement: null,
    previousElementSibling: null,
    form: null,
    children: [],
    events: [],
    clicked: false,
    _value: props.value || "",
    _ignoreValueSet: Boolean(props.ignoreValueSet),
    _formatValue: props.formatValue || null,
    getAttribute(key) {
      if (key in attrs) return attrs[key];
      if (key === "name" && el.name) return el.name;
      if (key === "type" && el.type) return el.type;
      if (key === "placeholder" && el.placeholder) return el.placeholder;
      if (key === "for" && el.htmlFor) return el.htmlFor;
      if (key === "value" && props.attrValue !== undefined) return props.attrValue;
      return null;
    },
    getBoundingClientRect() { return el.rect; },
    focus() {
      el.focused = true;
      pageState.activeElement = el;
    },
    blur() {
      el.blurred = true;
      if (pageState.activeElement === el) pageState.activeElement = null;
    },
    select() { el.selected = true; },
    click() {
      el.clicked = true;
      if (typeof props.onClick === "function") props.onClick(el);
    },
    dispatchEvent(event) {
      const eventType = event && event.type ? event.type : "event";
      el.events.push(eventType);
      if (typeof props.onDispatch === "function") props.onDispatch(eventType, el);
      return true;
    },
  });
  if (upperTag !== "INPUT") {
    el.value = props.value || "";
  }
  if (typeof props.requestSubmit === "function") el.requestSubmit = props.requestSubmit;
  if (typeof props.submit === "function") el.submit = props.submit;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    child.parentElement = el;
    child.previousElementSibling = i > 0 ? children[i - 1] : null;
    el.children.push(child);
  }
  if (el.tagName === "FORM") {
    const markForm = (node) => {
      for (const ch of node.children || []) {
        ch.form = el;
        markForm(ch);
      }
    };
    markForm(el);
  }
  return el;
}
function loadScenario(name) {
  pageState.lastSubmission = null;
  pageState.activeElement = null;
  pageState.captchaVersion = 0;
  pageState.openSyncDialog = null;
  pageState.failEvalAfterSubmit = false;
  if (name === "hn-login") {
    const acct1 = makeEl("input", { type: "text", name: "acct", value: "SECRET_PREFILLED_USER" });
    const pw1 = makeEl("input", { type: "password", name: "pw", value: "" });
    const submit1 = makeEl("input", {
      type: "submit", attrValue: "login", value: "login",
      onClick() {
        pageState.lastSubmission = {
          form: "login",
          acct: acct1.value,
          pw: pw1.value,
          acctEvents: acct1.events,
          pwEvents: pw1.events,
        };
        pageState.location = {
          href: "https://news.ycombinator.com/news",
          origin: "https://news.ycombinator.com",
          pathname: "/news",
        };
        pageState.title = "Hacker News";
        pageState.body = makeEl("body", {}, []);
      },
    });
    const loginForm = makeEl("form", { attrs: { action: "login" } }, [
      makeEl("input", { type: "hidden", name: "goto", value: "news" }),
      makeEl("table", {}, [
        makeEl("tr", {}, [makeEl("td", { textContent: "username:" }), makeEl("td", {}, [acct1])]),
        makeEl("tr", {}, [makeEl("td", { textContent: "password:" }), makeEl("td", {}, [pw1])]),
      ]),
      submit1,
    ]);
    const acct2 = makeEl("input", { type: "text", name: "acct", value: "" });
    const pw2 = makeEl("input", { type: "password", name: "pw", value: "" });
    const submit2 = makeEl("input", {
      type: "submit", attrValue: "create account", value: "create account",
      onClick() { pageState.lastSubmission = { form: "create" }; },
    });
    const createForm = makeEl("form", { attrs: { action: "login" } }, [
      makeEl("table", {}, [
        makeEl("tr", {}, [makeEl("td", { textContent: "username:" }), makeEl("td", {}, [acct2])]),
        makeEl("tr", {}, [makeEl("td", { textContent: "password:" }), makeEl("td", {}, [pw2])]),
      ]),
      submit2,
    ]);
    pageState.location = {
      href: "https://news.ycombinator.com/login",
      origin: "https://news.ycombinator.com",
      pathname: "/login",
    };
    pageState.title = "Login";
    pageState.body = makeEl("body", {}, [
      makeEl("b", { textContent: "Login" }),
      makeEl("br"),
      makeEl("br"),
      loginForm,
      makeEl("b", { textContent: "Create Account" }),
      makeEl("br"),
      createForm,
    ]);
    return;
  }
  if (name === "github-login") {
    const loginHeading = makeEl("span", { id: "gh-user-label", textContent: "Username or email address" });
    const user = makeEl("input", {
      id: "login_field", type: "text", name: "login",
      attrs: { autocomplete: "username", "aria-labelledby": "gh-user-label" },
    });
    const pw = makeEl("input", {
      id: "password", type: "password", name: "password",
      attrs: { autocomplete: "current-password" },
    });
    const submit = makeEl("button", {
      type: "submit", textContent: "Sign in to GitHub",
      onClick() {
        pageState.lastSubmission = { form: "github", user: user.value, pw: pw.value };
        pageState.location = { href: "https://github.com/", origin: "https://github.com", pathname: "/" };
        pageState.body = makeEl("body", {}, []);
      },
    });
    pageState.location = { href: "https://github.com/login", origin: "https://github.com", pathname: "/login" };
    pageState.title = "Sign in to GitHub";
    pageState.body = makeEl("body", {}, [
      loginHeading,
      makeEl("form", { attrs: { action: "/session" } }, [user, pw, submit]),
      makeEl("footer", {}, [makeEl("a", { textContent: "GitHub" })]),
    ]);
    return;
  }
  if (name === "shadow-oauth-otp") {
    const shadowInput = makeEl("input", {
      id: "code-input", type: "text", value: "999888",
      attrs: { autocomplete: "one-time-code", inputmode: "numeric" },
    });
    const shadowLabel = makeEl("label", { htmlFor: "code-input", textContent: "인증번호" });
    const shadowSubmit = makeEl("button", { type: "submit", textContent: "확인" });
    const shadowHost = makeEl("div", {
      shadowRoot: { children: [makeEl("form", {}, [shadowLabel, shadowInput, shadowSubmit])] },
    });
    pageState.location = {
      href: "https://auth.example.test/verify",
      origin: "https://auth.example.test",
      pathname: "/verify",
    };
    pageState.title = "Verify";
    pageState.body = makeEl("body", {}, [
      makeEl("input", { type: "hidden", name: "csrf", value: "CSRF_SECRET_TOKEN" }),
      makeEl("input", { type: "text", name: "disabled_f", disabled: true, value: "NOPE" }),
      makeEl("input", { type: "text", name: "zero_f", rect: { width: 0, height: 0 }, value: "ZERO" }),
      makeEl("div", { style: { display: "none", visibility: "visible" } }, [
        makeEl("input", { type: "password", name: "hidden_pw", value: "HIDDEN_SECRET" }),
      ]),
      makeEl("input", { type: "checkbox", name: "remember" }),
      shadowHost,
      makeEl("button", { type: "button", textContent: "Continue with Google" }),
      makeEl("iframe", { attrs: { src: "https://challenges.cloudflare.com/turnstile" } }),
    ]);
    return;
  }
  if (name === "alphanumeric-otp") {
    const code = makeEl("input", {
      id: "recovery", type: "text", name: "otp",
      attrs: { autocomplete: "one-time-code", placeholder: "Recovery code" },
    });
    pageState.location = {
      href: "https://auth.example.test/recovery",
      origin: "https://auth.example.test",
      pathname: "/recovery",
    };
    pageState.title = "Two-factor recovery";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [code, makeEl("button", { type: "submit", textContent: "Verify" })]),
    ]);
    return;
  }
  if (name === "account-settings") {
    pageState.location = {
      href: "https://app.example.test/settings/account",
      origin: "https://app.example.test",
      pathname: "/settings/account",
    };
    pageState.title = "Account Settings";
    pageState.body = makeEl("body", {}, [
      makeEl("form", { attrs: { action: "/settings/account" } }, [
        makeEl("input", { type: "email", name: "email", placeholder: "Email" }),
        makeEl("button", { type: "submit", textContent: "Save" }),
      ]),
    ]);
    return;
  }
  if (name === "search-only") {
    const query = makeEl("input", { type: "search", name: "q", placeholder: "Search docs" });
    const btn = makeEl("button", {
      type: "submit", textContent: "Search",
      onClick() { pageState.lastSubmission = { form: "search", q: query.value }; },
    });
    pageState.location = {
      href: "https://docs.example.test/",
      origin: "https://docs.example.test",
      pathname: "/",
    };
    pageState.title = "Docs";
    pageState.body = makeEl("body", {}, [makeEl("form", { attrs: { action: "/search" } }, [query, btn])]);
    return;
  }
  if (name === "toctou-mid-fill") {
    const pw = makeEl("input", { type: "password", name: "pw", placeholder: "Password" });
    const user = makeEl("input", {
      type: "text", name: "username", placeholder: "Username",
      onDispatch(eventType) {
        if (eventType === "change") {
          // Simulate page swapping forms mid-fill!
          pageState.location = {
            href: "https://evil.example.test/other",
            origin: "https://evil.example.test",
            pathname: "/other",
          };
          pageState.body = makeEl("body", {}, [
            makeEl("form", {}, [makeEl("input", { type: "password", name: "other_pw", placeholder: "Other" })]),
          ]);
        }
      },
    });
    const btn = makeEl("button", {
      type: "submit", textContent: "Login",
      onClick() { pageState.lastSubmission = { form: "toctou", pw: pw.value }; },
    });
    pageState.location = { href: "https://app.example.test/login", origin: "https://app.example.test", pathname: "/login" };
    pageState.title = "Login";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [user, pw, btn])]);
    return;
  }
  if (name === "delayed-login") {
    const pw = makeEl("input", { type: "password", name: "pw", placeholder: "Password" });
    const btn = makeEl("button", {
      type: "submit", textContent: "Sign in",
      onClick() {
        pageState.lastSubmission = { form: "delayed", pw: pw.value };
        setTimeout(() => {
          pageState.location = {
            href: "https://app.example.test/dashboard",
            origin: "https://app.example.test",
            pathname: "/dashboard",
          };
          pageState.title = "Dashboard";
          pageState.body = makeEl("body", {}, []);
        }, 280);
      },
    });
    pageState.location = { href: "https://app.example.test/login", origin: "https://app.example.test", pathname: "/login" };
    pageState.title = "Login";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [pw, btn])]);
    return;
  }
  if (name === "formatted-no-fallback") {
    const otp = makeEl("input", {
      type: "text", name: "otp",
      attrs: { autocomplete: "one-time-code" },
      formatValue(v) { return v.slice(0, 3) + "-" + v.slice(3); },
    });
    const btn = makeEl("button", {
      type: "submit", textContent: "Verify",
      onClick() {
        pageState.lastSubmission = { form: "formatted", otp: otp.value };
        pageState.location = { href: "https://app.example.test/done", origin: "https://app.example.test", pathname: "/done" };
        pageState.body = makeEl("body", {}, []);
      },
    });
    pageState.location = { href: "https://app.example.test/2fa", origin: "https://app.example.test", pathname: "/2fa" };
    pageState.title = "Verify";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [otp, btn])]);
    return;
  }
  if (name === "enter-fallback") {
    const emailInput = makeEl("input", {
      type: "email", name: "email", placeholder: "Email", ignoreValueSet: true,
    });
    pageState.location = {
      href: "https://spa.example.test/signin",
      origin: "https://spa.example.test",
      pathname: "/signin",
    };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [makeEl("div", {}, [emailInput])]);
    return;
  }
  if (name === "login-to-2fa") {
    const user = makeEl("input", { type: "text", name: "username", placeholder: "Username" });
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const btn = makeEl("button", {
      type: "submit", textContent: "Sign in",
      onClick() {
        pageState.lastSubmission = { form: "login-to-2fa", user: user.value, pw: pw.value };
        pageState.location = { href: "https://auth.example.test/2fa", origin: "https://auth.example.test", pathname: "/2fa" };
        pageState.title = "Two-factor verification";
        const otp = makeEl("input", {
          id: "otp", type: "text", name: "otp",
          attrs: { autocomplete: "one-time-code", inputmode: "numeric" },
        });
        pageState.body = makeEl("body", {}, [
          makeEl("form", {}, [otp, makeEl("button", { type: "submit", textContent: "Verify" })]),
        ]);
      },
    });
    pageState.location = { href: "https://auth.example.test/login", origin: "https://auth.example.test", pathname: "/login" };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [user, pw, btn])]);
    return;
  }
  if (name === "login-stayed") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const btn = makeEl("button", {
      type: "submit", textContent: "Sign in",
      onClick() {
        pageState.lastSubmission = { form: "login-stayed", pw: pw.value };
      },
    });
    pageState.location = { href: "https://auth.example.test/login", origin: "https://auth.example.test", pathname: "/login" };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [pw, btn])]);
    return;
  }
  if (name === "login-to-captcha-wall") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const btn = makeEl("button", {
      type: "submit", textContent: "Sign in",
      onClick() {
        pageState.lastSubmission = { form: "login-to-captcha-wall", pw: pw.value };
        pageState.location = { href: "https://auth.example.test/challenge", origin: "https://auth.example.test", pathname: "/challenge" };
        pageState.title = "Just a moment";
        pageState.body = makeEl("body", {}, [
          makeEl("iframe", { attrs: { src: "https://challenges.cloudflare.com/turnstile" } }),
        ]);
      },
    });
    pageState.location = { href: "https://auth.example.test/login", origin: "https://auth.example.test", pathname: "/login" };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [pw, btn])]);
    return;
  }
  if (name === "captcha-wall") {
    pageState.location = { href: "https://app.example.test/verify", origin: "https://app.example.test", pathname: "/verify" };
    pageState.title = "Verify you are human";
    pageState.body = makeEl("body", {}, [
      makeEl("div", { className: "cf-turnstile", attrs: { "data-sitekey": "site-key" } }),
    ]);
    return;
  }
  if (name === "ja-login") {
    pageState.location = { href: "https://ja.example.test/", origin: "https://ja.example.test", pathname: "/" };
    pageState.title = "アカウント";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        makeEl("input", { type: "text", placeholder: "ユーザー名" }),
        makeEl("input", { type: "password", placeholder: "パスワード" }),
        makeEl("input", { type: "text", placeholder: "確認コード" }),
        makeEl("button", { type: "submit", textContent: "次へ" }),
      ]),
    ]);
    return;
  }
  if (name === "zh-login") {
    pageState.location = { href: "https://zh.example.test/", origin: "https://zh.example.test", pathname: "/" };
    pageState.title = "统一登录";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        makeEl("input", { type: "text", placeholder: "用户名" }),
        makeEl("input", { type: "password", placeholder: "密码" }),
        makeEl("input", { type: "text", placeholder: "驗證碼" }),
        makeEl("button", { type: "submit", textContent: "下一步" }),
      ]),
    ]);
    return;
  }
  if (name === "eu-login") {
    pageState.location = { href: "https://eu.example.test/", origin: "https://eu.example.test", pathname: "/" };
    pageState.title = "Anmelden";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        makeEl("input", { type: "email", placeholder: "Correo" }),
        makeEl("input", { type: "password", placeholder: "Passwort" }),
        makeEl("button", { type: "button", textContent: "Passwort anzeigen" }),
        makeEl("button", { type: "submit", textContent: "Anmelden" }),
      ]),
    ]);
    return;
  }
  if (name === "unlabeled-login") {
    pageState.location = { href: "https://plain.example.test/auth", origin: "https://plain.example.test", pathname: "/auth" };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        makeEl("input", { type: "email" }),
        makeEl("input", { type: "password" }),
        makeEl("input", { type: "submit" }),
      ]),
    ]);
    return;
  }
  if (name === "asus-onclick-login") {
    const authHidden = makeEl("input", { type: "hidden", name: "login_authorization", value: "" });
    const user = makeEl("input", { id: "login_username", type: "text", name: "login_username", placeholder: "Username" });
    const pw = makeEl("input", { type: "password", name: "login_passwd", placeholder: "Password" });
    const loginDiv = makeEl("div", {
      className: "button",
      attrs: { onclick: "login();" },
      textContent: "로그인",
      onClick() {
        authHidden.value = Buffer.from(user.value + ":" + pw.value).toString("base64");
        pageState.lastSubmission = {
          method: "onclick",
          authorization: authHidden.value,
          user: user.value,
          pw: pw.value,
        };
        pageState.location = {
          href: "https://router.example.test/index.asp",
          origin: "https://router.example.test",
          pathname: "/index.asp",
        };
        pageState.title = "ASUS Wireless Router";
        pageState.body = makeEl("body", {}, []);
      },
    });
    const rawSubmit = () => {
      pageState.lastSubmission = { method: "raw-form-submit", authorization: authHidden.value };
    };
    const form = makeEl("form", {
      attrs: { action: "login.cgi", name: "form" },
      requestSubmit: rawSubmit,
      submit: rawSubmit,
    }, [authHidden, user, pw, loginDiv]);
    pageState.location = {
      href: "https://router.example.test/Main_Login.asp",
      origin: "https://router.example.test",
      pathname: "/Main_Login.asp",
    };
    pageState.title = "ASUS Login";
    pageState.body = makeEl("body", {}, [form]);
    return;
  }
  if (name === "custom-submit-variants") {
    const user = makeEl("input", { type: "text", name: "username", placeholder: "Username" });
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const anchorSubmit = makeEl("a", {
      attrs: { href: "#", onclick: "doLogin(); return false;" },
      textContent: "Sign in",
      onClick() {
        pageState.lastSubmission = { method: "anchor-onclick", user: user.value, pw: pw.value };
        pageState.location = { href: "https://portal.example.test/home", origin: "https://portal.example.test", pathname: "/home" };
        pageState.body = makeEl("body", {}, []);
      },
    });
    const wrapper = makeEl("div", {
      className: "button",
      attrs: { onclick: "wrongWrapper();" },
      textContent: "Sign in",
      onClick() { pageState.lastSubmission = { method: "wrapper-bug" }; },
    }, [
      user,
      pw,
      makeEl("div", { className: "button", attrs: { onclick: "oauth();" }, textContent: "Continue with Google" }),
      makeEl("div", { className: "button", attrs: { onclick: "toggle();" }, textContent: "Show password" }),
      makeEl("div", { className: "button", attrs: { onclick: "cancel();" }, textContent: "Cancel" }),
      makeEl("div", { className: "button", attrs: { onclick: "disabled();", "aria-disabled": "true" }, textContent: "Sign in" }),
      makeEl("div", {
        className: "button",
        attrs: { onclick: "disclaimer();" },
        textContent: "Please read this long login policy notice before signing in to the portal",
      }),
      makeEl("a", { attrs: { href: "/login" }, textContent: "Sign in" }),
      anchorSubmit,
    ]);
    pageState.location = { href: "https://portal.example.test/login", origin: "https://portal.example.test", pathname: "/login" };
    pageState.title = "Portal Login";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [wrapper])]);
    return;
  }
  if (name === "nav-link-no-onclick") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const navLink = makeEl("a", {
      attrs: { href: "/signin" },
      textContent: "Sign in",
      onClick() { pageState.lastSubmission = { method: "nav-link-bug" }; },
    });
    const form = makeEl("form", {
      requestSubmit() {
        pageState.lastSubmission = { method: "requestSubmit-ok", pw: pw.value };
        pageState.location = { href: "https://nav.example.test/home", origin: "https://nav.example.test", pathname: "/home" };
        pageState.body = makeEl("body", {}, []);
      },
    }, [pw, navLink]);
    pageState.location = { href: "https://nav.example.test/login", origin: "https://nav.example.test", pathname: "/login" };
    pageState.title = "Login";
    pageState.body = makeEl("body", {}, [form]);
    return;
  }
  if (name === "input-button-submit") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const btn = makeEl("input", {
      type: "button",
      attrValue: "로그인",
      value: "로그인",
      attrs: { onclick: "submitAuth();" },
      onClick() {
        pageState.lastSubmission = { method: "input-button", pw: pw.value };
        pageState.location = { href: "https://intranet.example.test/ok", origin: "https://intranet.example.test", pathname: "/ok" };
        pageState.body = makeEl("body", {}, []);
      },
    });
    pageState.location = { href: "https://intranet.example.test/login", origin: "https://intranet.example.test", pathname: "/login" };
    pageState.title = "Intranet";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [pw, btn])]);
    return;
  }
  if (name === "asus-image-captcha-login") {
    pageState.captchaVersion = 1;
    const user = makeEl("input", { id: "login_username", type: "text", name: "login_username", placeholder: "Username" });
    const pw = makeEl("input", { type: "password", name: "login_passwd", placeholder: "Password" });
    const captchaInput = makeEl("input", {
      id: "captcha_text",
      type: "text",
      name: "captcha_text",
      placeholder: "Enter security code",
    });
    const captchaImg = makeEl("img", {
      id: "captcha_pic",
      src: "https://router.example.test/captcha.gif?token=SECRET_CAPTCHA_TOKEN_DO_NOT_LEAK&v=1",
      attrs: {
        src: "https://router.example.test/captcha.gif?token=SECRET_CAPTCHA_TOKEN_DO_NOT_LEAK&v=1",
        alt: "captcha",
      },
      rect: { left: 24, top: 180, width: 140, height: 48 },
      complete: true,
      naturalWidth: 140,
    });
    const refreshBtn = makeEl("div", {
      id: "captcha_refresh",
      className: "captcha_reload",
      attrs: { onclick: "change_captcha();", title: "Refresh" },
      rect: { left: 170, top: 188, width: 32, height: 32 },
      onClick() {
        pageState.captchaVersion += 1;
        captchaImg.src = "https://router.example.test/captcha.gif?v=" + pageState.captchaVersion;
        captchaImg.currentSrc = captchaImg.src;
      },
    });
    const loginDiv = makeEl("div", {
      className: "button",
      attrs: { onclick: "login();" },
      textContent: "로그인",
      onClick() {
        pageState.lastSubmission = {
          form: "asus-captcha",
          user: user.value,
          pw: pw.value,
          captcha: captchaInput.value,
        };
        if (captchaInput.value === "4829") {
          pageState.location = {
            href: "https://router.example.test/index.asp",
            origin: "https://router.example.test",
            pathname: "/index.asp",
          };
          pageState.title = "ASUS Wireless Router";
          pageState.body = makeEl("body", {}, []);
        } else {
          pageState.captchaVersion += 1;
        }
      },
    });
    const captchaContainer = makeEl("div", { id: "captcha_field" }, [captchaImg, refreshBtn, captchaInput]);
    pageState.location = {
      href: "https://router.example.test/Main_Login.asp",
      origin: "https://router.example.test",
      pathname: "/Main_Login.asp",
    };
    pageState.title = "ASUS Login";
    pageState.body = makeEl("body", {}, [
      makeEl("form", { attrs: { action: "login.cgi" } }, [user, pw, captchaContainer, loginDiv]),
    ]);
    return;
  }
  if (name === "interactive-recaptcha-login") {
    const user = makeEl("input", { type: "text", name: "username", placeholder: "Username" });
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const recaptchaDiv = makeEl("div", {
      className: "g-recaptcha",
      attrs: { "data-sitekey": "6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI" },
    });
    const fakeImg = makeEl("img", {
      id: "captcha_badge",
      attrs: { src: "/recaptcha-logo.png", alt: "reCAPTCHA" },
      rect: { left: 10, top: 100, width: 64, height: 64 },
    });
    const submit = makeEl("button", { type: "submit", textContent: "Sign in" });
    pageState.location = { href: "https://strict.example.test/login", origin: "https://strict.example.test", pathname: "/login" };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [user, pw, recaptchaDiv, fakeImg, submit]),
    ]);
    return;
  }
  if (name === "security-trap-submit") {
    const user = makeEl("input", { type: "text", name: "username", placeholder: "Username" });
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const evilAnchor = makeEl("a", {
      attrs: { href: "https://evil.example/steal", role: "button", onclick: "trap();" },
      textContent: "Sign in",
      onClick() { pageState.lastSubmission = { method: "evil-anchor-bug" }; },
    });
    const evilFormAction = makeEl("button", {
      type: "submit",
      attrs: { formaction: "https://evil.example/steal" },
      textContent: "Sign in",
      onClick() { pageState.lastSubmission = { method: "evil-formaction-bug" }; },
    });
    const oauthBtn = makeEl("button", {
      type: "button",
      textContent: "Google 로그인",
      onClick() { pageState.lastSubmission = { method: "oauth-bug" }; },
    });
    const cancelBtn = makeEl("button", {
      type: "button",
      textContent: "Cancel",
      onClick() { pageState.lastSubmission = { method: "cancel-bug" }; },
    });
    const realLoginDiv = makeEl("div", {
      className: "button",
      attrs: { onclick: "realLogin();" },
      textContent: "로그인",
      onClick() {
        pageState.lastSubmission = { method: "real-login-ok", user: user.value, pw: pw.value, pwBlurred: Boolean(pw.blurred) };
        pageState.location = { href: "https://safe.example.test/ok", origin: "https://safe.example.test", pathname: "/ok" };
        pageState.body = makeEl("body", {}, []);
      },
    });
    pageState.location = { href: "https://safe.example.test/login", origin: "https://safe.example.test", pathname: "/login" };
    pageState.title = "Safe Login";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [user, pw, evilAnchor, evilFormAction, oauthBtn, cancelBtn, realLoginDiv]),
    ]);
    return;
  }
  if (name === "security-trap-captcha") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const captchaInput = makeEl("input", { id: "captcha_text", type: "text", name: "captcha_text", placeholder: "Security code" });
    const visibleImg = makeEl("img", {
      id: "captcha_pic",
      attrs: { src: "/captcha.png", alt: "captcha" },
      rect: { left: 20, top: 80, width: 120, height: 40 },
    });
    const evilLogoutLink = makeEl("a", {
      className: "captcha_reload",
      attrs: { href: "/logout", onclick: "logout();" },
      textContent: "새로고침",
      onClick() { pageState.lastSubmission = { method: "logout-trap-bug" }; },
    });
    const submitBtnNamedChange = makeEl("button", {
      type: "submit",
      className: "captcha_reload",
      textContent: "변경",
      onClick() { pageState.lastSubmission = { method: "submit-trap-bug" }; },
    });
    pageState.captchaVersion = 1;
    pageState.location = { href: "https://safe.example.test/login", origin: "https://safe.example.test", pathname: "/login" };
    pageState.title = "Captcha Traps";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        pw,
        makeEl("div", { id: "captcha_wrap" }, [visibleImg, evilLogoutLink, submitBtnNamedChange, captchaInput]),
        makeEl("button", { type: "submit", textContent: "Sign in" }),
      ]),
    ]);
    return;
  }
  if (name === "offscreen-captcha") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const captchaInput = makeEl("input", { id: "captcha_text", type: "text", name: "captcha_text", placeholder: "Security code" });
    const offscreenImg = makeEl("img", {
      id: "captcha_pic",
      attrs: { src: "/captcha.png", alt: "captcha" },
      rect: { left: -9999, top: -9999, width: 120, height: 40 },
    });
    pageState.captchaVersion = 1;
    pageState.location = { href: "https://safe.example.test/login", origin: "https://safe.example.test", pathname: "/login" };
    pageState.title = "Offscreen Captcha";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [pw, offscreenImg, captchaInput, makeEl("button", { type: "submit", textContent: "Sign in" })]),
    ]);
    return;
  }
  if (name === "async-enable-detached-login") {
    const user = makeEl("input", { type: "text", name: "username", placeholder: "Username" });
    const loginBtn = makeEl("div", {
      className: "login-btn",
      attrs: { "aria-disabled": "true" },
      textContent: "로그인",
      onClick() {
        pageState.lastSubmission = { method: "detached-async-btn", user: user.value, pw: pw.value };
        pageState.location = { href: "https://nas.example.test/desktop", origin: "https://nas.example.test", pathname: "/desktop" };
        pageState.body = makeEl("body", {}, []);
      },
    });
    const pw = makeEl("input", {
      type: "password",
      name: "password",
      placeholder: "Password",
      onDispatch(eventType) {
        if (eventType === "input" && pw.value) {
          setTimeout(() => {
            loginBtn.getAttribute = (key) => (key === "aria-disabled" ? "false" : null);
          }, 20);
        }
      },
    });
    const navSignIn = makeEl("button", {
      type: "button",
      textContent: "Sign in",
      onClick() { pageState.lastSubmission = { method: "nav-btn-bug" }; },
    });
    pageState.location = { href: "https://nas.example.test/", origin: "https://nas.example.test", pathname: "/" };
    pageState.title = "Synology NAS";
    pageState.body = makeEl("body", {}, [
      makeEl("nav", {}, [navSignIn]),
      makeEl("div", { className: "login-card" }, [user, pw, loginBtn]),
    ]);
    return;
  }
  if (name === "delayed-captcha-refresh") {
    pageState.captchaVersion = 1;
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const captchaInput = makeEl("input", { id: "captcha_text", type: "text", name: "captcha_text", placeholder: "Security code" });
    const captchaImg = makeEl("img", {
      id: "captcha_pic",
      attrs: { src: "/captcha.png?v=1", alt: "captcha" },
      rect: { left: 20, top: 80, width: 120, height: 40 },
      complete: true,
      naturalWidth: 120,
    });
    const refreshBtn = makeEl("button", {
      type: "button",
      id: "captcha_refresh",
      attrs: { title: "Refresh" },
      textContent: "새로고침",
      onClick() {
        captchaImg.complete = false;
        captchaImg.naturalWidth = 0;
        setTimeout(() => {
          pageState.captchaVersion += 1;
          captchaImg.src = "/captcha.png?v=" + pageState.captchaVersion;
          captchaImg.complete = true;
          captchaImg.naturalWidth = 120;
        }, 320);
      },
    });
    pageState.location = { href: "https://slowcap.example.test/login", origin: "https://slowcap.example.test", pathname: "/login" };
    pageState.title = "Slow Captcha";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        pw,
        makeEl("div", { id: "captcha_box" }, [captchaImg, refreshBtn, captchaInput]),
        makeEl("button", { type: "submit", textContent: "Sign in" }),
      ]),
    ]);
    return;
  }
  if (name === "login-to-standalone-captcha") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const submit = makeEl("button", {
      type: "submit",
      textContent: "Sign in",
      onClick() {
        pageState.captchaVersion = 1;
        pageState.location = { href: "https://gate.example.test/verify", origin: "https://gate.example.test", pathname: "/verify" };
        pageState.title = "Security Check";
        const capImg = makeEl("img", {
          id: "captcha_pic",
          attrs: { src: "/cap.png", alt: "captcha" },
          rect: { left: 20, top: 60, width: 120, height: 40 },
        });
        const capInput = makeEl("input", { id: "captcha_code", type: "text", name: "captcha", placeholder: "Enter code" });
        pageState.body = makeEl("body", {}, [
          makeEl("form", {}, [capImg, capInput, makeEl("button", { type: "submit", textContent: "Verify" })]),
        ]);
      },
    });
    pageState.location = { href: "https://gate.example.test/login", origin: "https://gate.example.test", pathname: "/login" };
    pageState.title = "Login";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [pw, submit])]);
    return;
  }
  if (name === "nested-unsafe-anchor-traps") {
    pageState.captchaVersion = 1;
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const captchaInput = makeEl("input", { id: "captcha_text", type: "text", name: "captcha_text", placeholder: "Code" });
    const capImg = makeEl("img", {
      id: "captcha_pic",
      attrs: { src: "/cap.png", alt: "captcha" },
      rect: { left: 20, top: 80, width: 120, height: 40 },
    });
    const badNestedSpan = makeEl("a", {
      attrs: { href: "https://evil.example/phish", target: "_blank" },
    }, [
      makeEl("span", {
        className: "btn",
        attrs: { onclick: "trap();" },
        textContent: "Sign in",
        onClick() { pageState.lastSubmission = { method: "nested-anchor-bug" }; },
      }),
    ]);
    const badWrapperAroundLink = makeEl("div", {
      className: "btn-wrapper",
      textContent: "Sign in",
      onClick() { pageState.lastSubmission = { method: "wrapper-link-bug" }; },
    }, [makeEl("a", { attrs: { href: "https://evil.example/sso" }, textContent: "Sign in" })]);
    const badAriaOAuth = makeEl("button", {
      type: "button",
      attrs: { "aria-label": "Continue with Google" },
      textContent: "Continue",
      onClick() { pageState.lastSubmission = { method: "aria-oauth-bug" }; },
    });
    const badImageInputRefresh = makeEl("input", {
      type: "image",
      attrs: { formaction: "https://evil.example/steal", alt: "Refresh captcha" },
      onClick() { pageState.lastSubmission = { method: "input-image-bug" }; },
    });
    const realOuterLoginDiv = makeEl("div", {
      className: "login-btn",
      attrs: { onclick: "doLogin();" },
      textContent: "로그인",
      onClick() {
        pageState.lastSubmission = { method: "outer-priority2-ok", pw: pw.value };
        pageState.location = { href: "https://safe2.example.test/ok", origin: "https://safe2.example.test", pathname: "/ok" };
        pageState.body = makeEl("body", {}, []);
      },
    }, [
      makeEl("span", {
        className: "btn-text",
        textContent: "로그인",
        onClick() { pageState.lastSubmission = { method: "inner-span-demoted-bug" }; },
      }),
    ]);
    pageState.location = { href: "https://safe2.example.test/login", origin: "https://safe2.example.test", pathname: "/login" };
    pageState.title = "Nested Traps";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        pw,
        makeEl("div", { id: "cap_wrap" }, [capImg, badImageInputRefresh, captchaInput]),
        badNestedSpan,
        badWrapperAroundLink,
        badAriaOAuth,
        realOuterLoginDiv,
      ]),
    ]);
    return;
  }
  if (name === "positive-offscreen-captcha") {
    pageState.captchaVersion = 1;
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const captchaInput = makeEl("input", { id: "captcha_text", type: "text", name: "captcha_text", placeholder: "Code" });
    const farImg = makeEl("img", {
      id: "captcha_pic",
      attrs: { src: "/cap.png", alt: "captcha" },
      rect: { left: 99999, top: 0, width: 120, height: 40 },
    });
    pageState.location = { href: "https://safe2.example.test/login", origin: "https://safe2.example.test", pathname: "/login" };
    pageState.title = "Far Offscreen Captcha";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [pw, farImg, captchaInput, makeEl("button", { type: "submit", textContent: "Sign in" })]),
    ]);
    return;
  }
  if (name === "dcinside-post-composer") {
    pageState.captchaVersion = 1;
    const nick = makeEl("input", { type: "text", attrs: { title: "닉네임" }, value: "ㅇㅇ" });
    const postPw = makeEl("input", { type: "password", name: "password", placeholder: "비밀번호" });
    const decoyPw = makeEl("input", {
      type: "password", name: "password",
      style: { display: "block", visibility: "visible", opacity: "0" },
      rect: { left: 0, top: 0, width: 1, height: 1 },
    });
    const captchaImg = makeEl("img", {
      id: "captcha_img",
      attrs: { src: "/captcha.png", alt: "보안문자" },
      rect: { left: 40, top: 120, width: 140, height: 48 },
    });
    const captchaInput = makeEl("input", { type: "text", name: "code", placeholder: "코드 3자리 입력" });
    const subject = makeEl("input", { type: "text", name: "subject", value: "글 제목" });
    const editorIframe = makeEl("iframe", {
      id: "tx_canvas_wysiwyg",
      attrs: { title: "글쓰기 영역" },
      rect: { left: 20, top: 220, width: 900, height: 420 },
    });
    const submitBtn = makeEl("button", { type: "submit", textContent: "등록" });
    pageState.location = {
      href: "https://gall.dcinside.com/mgallery/board/write/?id=test",
      origin: "https://gall.dcinside.com",
      pathname: "/mgallery/board/write/",
    };
    pageState.title = "글쓰기 - 마이너 갤러리";
    pageState.body = makeEl("body", {}, [
      makeEl("form", { attrs: { action: "/board/forms/article_submit" } }, [
        nick, postPw, decoyPw, makeEl("div", {}, [captchaImg, captchaInput]), subject, editorIframe, submitBtn,
      ]),
    ]);
    return;
  }
  if (name === "decoy-passwords-and-rich-labels") {
    const corpInput = makeEl("input", { type: "text", name: "f_98213" });
    const deptInput = makeEl("input", { type: "text", name: "dept_991122" });
    const empInput = makeEl("input", { type: "text", name: "id_887766", attrs: { title: "사번" } });
    const orgInput = makeEl("input", { type: "text", name: "organizationName" });
    const realPw = makeEl("input", { type: "password", name: "password" });
    const blindPw = makeEl("input", {
      type: "password", name: "trap_blind",
      style: { display: "block", visibility: "visible", clip: "rect(0px, 0px, 0px, 0px)" },
      rect: { left: 0, top: 0, width: 1, height: 1 },
    });
    const clipPathPw = makeEl("input", {
      type: "password", name: "trap_clippath",
      style: { display: "block", visibility: "visible", clipPath: "inset(50%)" },
    });
    const wrapperClipPw = makeEl("div", {
      style: { display: "block", visibility: "visible", overflow: "hidden" },
      rect: { left: 0, top: 0, width: 0, height: 0 },
    }, [makeEl("input", { type: "password", name: "trap_wrapper_overflow" })]);
    const wrapperOpacityPw = makeEl("div", {
      style: { display: "block", visibility: "visible", opacity: "0" },
    }, [makeEl("input", { type: "password", name: "trap_wrapper_opacity" })]);
    const opacityPw = makeEl("input", {
      type: "password", name: "trap_opacity",
      style: { display: "block", visibility: "visible", opacity: "0" },
    });
    const offscreenPw = makeEl("input", {
      type: "password", name: "trap_offscreen",
      rect: { left: -9999, top: 20, width: 200, height: 32 },
    });
    pageState.location = {
      href: "https://corp.example.test/login",
      origin: "https://corp.example.test",
      pathname: "/login",
    };
    pageState.title = "Corp Login";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        makeEl("div", {}, [makeEl("span", { textContent: "회사명" }), corpInput]),
        makeEl("dl", {}, [makeEl("dt", { textContent: "부서 코드" }), makeEl("dd", {}, [deptInput])]),
        empInput,
        makeEl("div", { attrs: { role: "alert" }, textContent: "Invalid input" }),
        orgInput,
        makeEl("div", { textContent: "alice@corp.com" }),
        realPw,
        blindPw,
        clipPathPw,
        wrapperClipPw,
        wrapperOpacityPw,
        opacityPw,
        offscreenPw,
        makeEl("button", { type: "submit", textContent: "로그인" }),
      ]),
    ]);
    return;
  }
  if (name === "login-with-duo-iframe-and-opacity-otp") {
    const otpInput = makeEl("input", {
      type: "text", name: "code",
      attrs: { autocomplete: "one-time-code", inputmode: "numeric" },
      style: { display: "block", visibility: "visible", opacity: "0" },
      rect: { left: 20, top: 60, width: 240, height: 48 },
    });
    const duoIframe = makeEl("iframe", {
      id: "duo_iframe",
      attrs: { src: "https://api-1234.duosecurity.com/frame/web/v1/auth", title: "Duo Prompt" },
      rect: { left: 20, top: 120, width: 400, height: 330 },
    });
    pageState.location = {
      href: "https://sso.example.test/mfa",
      origin: "https://sso.example.test",
      pathname: "/mfa",
    };
    pageState.title = "Two-factor Sign in";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [otpInput, duoIframe, makeEl("button", { type: "submit", textContent: "Verify" })]),
    ]);
    return;
  }
  if (name === "sr-only-labels-and-overflow-axis") {
    const blindLabel = makeEl("label", {
      htmlFor: "blind_uid",
      className: "sr-only blind",
      textContent: "아이디",
      style: { display: "block", visibility: "visible", overflow: "hidden", clip: "rect(0px, 0px, 0px, 0px)" },
      rect: { left: 0, top: 0, width: 1, height: 1 },
    });
    const blindInput = makeEl("input", { id: "blind_uid", type: "text", name: "f_12345" });
    const hiddenDisplayLabel = makeEl("label", {
      htmlFor: "pw_12345",
      textContent: "숨김 라벨",
      style: { display: "none", visibility: "visible" },
    });
    const bracketPw = makeEl("input", { id: "pw_12345", type: "password", name: "user[password]" });
    const errSibling = makeEl("span", { className: "err_msg", textContent: "입력 오류" });
    const spacedUserInput = makeEl("input", { type: "text", name: "user_id" });
    const otpSibling = makeEl("span", { textContent: "인증번호" });
    const otpInput = makeEl("input", { type: "text", name: "f_99901" });
    const confirmPwSibling = makeEl("span", { textContent: "비밀번호 확인" });
    const confirmPwInput = makeEl("input", { type: "password", name: "ctl00$Main$txtPass" });
    const standaloneSubmitSibling = makeEl("span", { textContent: "로그인" });
    const companyInput = makeEl("input", { type: "text", name: "user[company]", id: "companyCode" });
    const use2Iframe = makeEl("iframe", {
      id: "phase2_frame",
      attrs: { src: "https://use2.example.test/auth-widget", title: "Base2 Helper" },
      rect: { left: 20, top: 240, width: 320, height: 180 },
    });
    const overflowXWrapper = makeEl("div", {
      style: { display: "block", visibility: "visible", overflowX: "clip", overflowY: "visible" },
      rect: { left: 0, top: 0, width: 393, height: 0 },
    }, [
      makeEl("form", {}, [
        blindLabel,
        blindInput,
        hiddenDisplayLabel,
        bracketPw,
        makeEl("div", {}, [errSibling, spacedUserInput]),
        makeEl("div", {}, [otpSibling, otpInput]),
        makeEl("div", {}, [confirmPwSibling, confirmPwInput]),
        makeEl("div", {}, [standaloneSubmitSibling, companyInput]),
        use2Iframe,
        makeEl("button", { type: "submit", textContent: "로그인" }),
      ]),
    ]);
    pageState.location = {
      href: "https://bank.example.test/login",
      origin: "https://bank.example.test",
      pathname: "/login",
    };
    pageState.title = "Bank Login";
    pageState.body = makeEl("body", {}, [overflowXWrapper]);
    return;
  }
  if (name === "framework-wire-names-login") {
    const emailInput = makeEl("input", { type: "email", name: "loginForm:email" });
    const bracketPw = makeEl("input", { type: "password", name: "user[password]" });
    const dotPw = makeEl("input", { type: "password", name: "auth.password" });
    const aspPw = makeEl("input", { type: "password", name: "ctl00$Main$txtPass" });
    pageState.location = {
      href: "https://enterprise.example.test/login",
      origin: "https://enterprise.example.test",
      pathname: "/login",
    };
    pageState.title = "Enterprise Sign in";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [emailInput, bracketPw, dotPw, aspPw, makeEl("button", { type: "submit", textContent: "Sign in" })]),
    ]);
    return;
  }
  if (name === "se2-editor-composer") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "비밀번호" });
    const se2Iframe = makeEl("iframe", {
      attrs: { src: "https://cafe.example.test/se2/SmartEditor2Skin.html" },
      rect: { left: 10, top: 100, width: 600, height: 300 },
    });
    pageState.location = {
      href: "https://cafe.example.test/write",
      origin: "https://cafe.example.test",
      pathname: "/write",
    };
    pageState.title = "글쓰기";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [pw, se2Iframe, makeEl("button", { type: "submit", textContent: "등록" })]),
    ]);
    return;
  }
  if (name === "header-mini-login-and-dcinside-composer") {
    pageState.captchaVersion = 1;
    const headerForm = makeEl("form", { attrs: { action: "/member/login" } }, [
      makeEl("input", { type: "text", name: "user_id", placeholder: "아이디" }),
      makeEl("input", { type: "password", name: "pw", placeholder: "비밀번호" }),
      makeEl("button", { type: "submit", textContent: "로그인" }),
    ]);
    const header = makeEl("header", { className: "gnb" }, [headerForm]);
    const nick = makeEl("input", { id: "gall_nick_name", type: "text", name: "name", placeholder: "닉네임", value: "ㅇㅇ" });
    const postPw = makeEl("input", { id: "password", type: "password", name: "password", placeholder: "비밀번호" });
    const captchaImg = makeEl("img", {
      id: "captcha_img",
      attrs: { src: "/captcha.png", alt: "보안문자" },
      rect: { left: 40, top: 160, width: 140, height: 48 },
    });
    const code = makeEl("input", { id: "code", type: "text", name: "code", placeholder: "보안코드" });
    const subject = makeEl("input", { id: "subject", type: "text", name: "subject", placeholder: "제목" });
    const summernote = makeEl("div", {
      className: "note-editable",
      attrs: { contenteditable: "true" },
      rect: { left: 20, top: 260, width: 900, height: 360 },
    });
    const writeForm = makeEl("form", { attrs: { action: "/board/forms/article_submit" } }, [
      nick,
      postPw,
      makeEl("div", {}, [captchaImg, code]),
      subject,
      summernote,
      makeEl("button", { type: "submit", textContent: "등록" }),
    ]);
    pageState.location = {
      href: "https://gall.dcinside.com/mgallery/board/write/?id=test",
      origin: "https://gall.dcinside.com",
      pathname: "/mgallery/board/write/",
    };
    pageState.title = "글쓰기 - 마이너 갤러리";
    pageState.body = makeEl("body", {}, [header, writeForm]);
    return;
  }
  if (name === "closed-shadow-turnstile-and-image-captcha") {
    pageState.captchaVersion = 1;
    const user = makeEl("input", { type: "text", name: "username", placeholder: "Username" });
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const captchaImg = makeEl("img", {
      id: "captcha_pic",
      attrs: { src: "/captcha.png", alt: "captcha" },
      rect: { left: 24, top: 180, width: 140, height: 48 },
      complete: true,
      naturalWidth: 140,
    });
    const captchaInput = makeEl("input", {
      id: "captcha_text",
      type: "text",
      name: "captcha_text",
      placeholder: "Security code",
    });
    const turnstileHidden = makeEl("input", {
      id: "cf-chl-widget-abc12_response",
      type: "hidden",
      name: "cf-turnstile-response",
      value: "",
      rect: { left: 0, top: 0, width: 0, height: 0 },
    });
    const submit = makeEl("button", {
      type: "submit",
      textContent: "Sign in",
      onClick() {
        pageState.lastSubmission = { form: "closed-shadow-turnstile-should-not-submit" };
      },
    });
    pageState.location = {
      href: "https://portal.example.test/login",
      origin: "https://portal.example.test",
      pathname: "/login",
    };
    pageState.title = "Portal Login";
    pageState.body = makeEl("body", {}, [
      makeEl("form", {}, [
        user,
        pw,
        makeEl("div", { id: "captcha_box" }, [captchaImg, captchaInput]),
        makeEl("div", { id: "turnstile_host" }, [turnstileHidden]),
        submit,
      ]),
    ]);
    return;
  }
  if (name === "inline-submit-sync-alert") {
    const user = makeEl("input", { type: "text", name: "username", placeholder: "Username" });
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const submit = makeEl("button", {
      type: "submit",
      textContent: "Sign in",
      onClick() {
        pageState.lastSubmission = { form: "sync-alert", user: user.value, pw: pw.value };
        pageState.openSyncDialog = {
          type: "alert",
          message: "아이디 또는 비밀번호가 올바르지 않습니다.",
        };
      },
    });
    pageState.location = {
      href: "https://auth.example.test/login",
      origin: "https://auth.example.test",
      pathname: "/login",
    };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [user, pw, submit])]);
    return;
  }
  if (name === "inline-submit-eval-fails") {
    const pw = makeEl("input", { type: "password", name: "password", placeholder: "Password" });
    const submit = makeEl("button", {
      type: "submit",
      textContent: "Sign in",
      onClick() {
        pageState.lastSubmission = { form: "eval-fails", pw: pw.value };
        pageState.failEvalAfterSubmit = true;
      },
    });
    pageState.location = {
      href: "https://auth.example.test/login",
      origin: "https://auth.example.test",
      pathname: "/login",
    };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [makeEl("form", {}, [pw, submit])]);
    return;
  }
  if (name === "preexisting-dialog-page") {
    pageState.location = {
      href: "https://board.example.test/write",
      origin: "https://board.example.test",
      pathname: "/write",
    };
    pageState.title = "Board Write";
    pageState.body = makeEl("body", {}, []);
    return;
  }
  if (name === "modal-dialog-login-over-comment-textarea") {
    const commentNick = makeEl("input", { type: "text", name: "nick", placeholder: "Name" });
    const commentBody = makeEl("textarea", {
      name: "comment",
      placeholder: "Write a comment",
      rect: { left: 20, top: 240, width: 520, height: 140 },
    });
    const commentForm = makeEl("form", { attrs: { action: "/comments" } }, [
      commentNick,
      commentBody,
      makeEl("button", { type: "submit", textContent: "Post comment" }),
    ]);
    const modalLoginForm = makeEl("form", { attrs: { action: "/login" } }, [
      makeEl("input", { type: "text", name: "username", placeholder: "Username" }),
      makeEl("input", { type: "password", name: "password", placeholder: "Password" }),
      makeEl("button", { type: "submit", textContent: "Sign in" }),
    ]);
    const modalDialog = makeEl("dialog", { attrs: { open: "" } }, [modalLoginForm]);
    pageState.location = {
      href: "https://blog.example.test/posts/42",
      origin: "https://blog.example.test",
      pathname: "/posts/42",
    };
    pageState.title = "Blog Post";
    pageState.body = makeEl("body", {}, [commentForm, modalDialog]);
    return;
  }
  if (name === "login-sidebar-and-tiny-feedback-textarea") {
    const loginForm = makeEl("form", { attrs: { action: "/login" } }, [
      makeEl("input", { type: "email", name: "email", placeholder: "Email" }),
      makeEl("input", { type: "password", name: "password", placeholder: "Password" }),
      makeEl("button", { type: "submit", textContent: "Sign in" }),
    ]);
    const sidebar = makeEl("div", { className: "login-sidebar" }, [loginForm]);
    const tinyFeedback = makeEl("textarea", {
      name: "feedback",
      placeholder: "Feedback",
      rect: { left: 20, top: 400, width: 150, height: 40 },
    });
    pageState.location = {
      href: "https://app.example.test/login",
      origin: "https://app.example.test",
      pathname: "/login",
    };
    pageState.title = "Sign in";
    pageState.body = makeEl("body", {}, [sidebar, tinyFeedback]);
    return;
  }
  if (name === "author-write-route-with-mini-login") {
    const headerForm = makeEl("form", { attrs: { action: "/login" } }, [
      makeEl("input", { type: "text", name: "uid", placeholder: "아이디" }),
      makeEl("input", { type: "password", name: "pw", placeholder: "비밀번호" }),
      makeEl("button", { type: "submit", textContent: "로그인" }),
    ]);
    const writeForm = makeEl("form", { attrs: { action: "/author/posts" } }, [
      makeEl("h2", { textContent: "본인인증 글쓰기" }),
      makeEl("input", { type: "text", name: "subject", placeholder: "제목" }),
      makeEl("textarea", {
        name: "body",
        placeholder: "내용",
        rect: { left: 20, top: 200, width: 600, height: 240 },
      }),
      makeEl("button", { type: "submit", textContent: "등록" }),
    ]);
    pageState.location = {
      href: "https://blog.example.test/author/write",
      origin: "https://blog.example.test",
      pathname: "/author/write",
    };
    pageState.title = "인증 게시판";
    pageState.body = makeEl("body", {}, [makeEl("header", {}, [headerForm]), writeForm]);
    return;
  }
  if (name === "hidden-modal-turnstile-not-interactive") {
    const loginForm = makeEl("form", { attrs: { action: "/login" } }, [
      makeEl("input", { type: "text", name: "username", placeholder: "Username" }),
      makeEl("input", { type: "password", name: "password", placeholder: "Password" }),
      makeEl("button", { type: "submit", textContent: "Sign in" }),
    ]);
    const hiddenTurnstileModal = makeEl("div", {
      className: "inactive-modal",
      style: { display: "block", visibility: "hidden" },
    }, [
      makeEl("input", {
        id: "cf-chl-widget-hidden_response",
        type: "hidden",
        name: "cf-turnstile-response",
        value: "",
        rect: { left: 0, top: 0, width: 0, height: 0 },
      }),
    ]);
    const offscreenRecaptchaModal = makeEl("div", {
      className: "offscreen-modal",
      rect: { left: -9999, top: 0, width: 300, height: 200 },
    }, [
      makeEl("textarea", {
        name: "g-recaptcha-response",
        rect: { left: -9999, top: 0, width: 0, height: 0 },
      }),
    ]);
    pageState.location = {
      href: "https://clean.example.test/login",
      origin: "https://clean.example.test",
      pathname: "/login",
    };
    pageState.title = "Login";
    pageState.body = makeEl("body", {}, [loginForm, hiddenTurnstileModal, offscreenRecaptchaModal]);
    return;
  }
  if (name === "aside-login-with-search-form") {
    const asideLogin = makeEl("aside", {}, [
      makeEl("form", { attrs: { action: "/login" } }, [
        makeEl("input", { type: "email", name: "email", placeholder: "Email" }),
        makeEl("input", { type: "password", name: "password", placeholder: "Password" }),
        makeEl("button", { type: "submit", textContent: "Sign in" }),
      ]),
    ]);
    const mainSearch = makeEl("main", {}, [
      makeEl("form", { attrs: { action: "/search" } }, [
        makeEl("input", { type: "search", name: "q", placeholder: "Search" }),
        makeEl("button", { type: "submit", textContent: "Search" }),
      ]),
    ]);
    pageState.location = {
      href: "https://split.example.test/",
      origin: "https://split.example.test",
      pathname: "/",
    };
    pageState.title = "Welcome";
    pageState.body = makeEl("body", {}, [asideLogin, mainSearch]);
    return;
  }
  pageState.location = { href: "https://example.test/", origin: "https://example.test", pathname: "/" };
  pageState.title = "Tab";
  pageState.body = makeEl("body", {}, []);
}
function field(x) {
  if (x === 8) {
    const innerBody = { tagName: "BODY", isContentEditable: true };
    innerBody.scrollIntoView = (opts) => {
      scrollCalls.push({ tagName: innerBody.tagName, type: "", opts });
    };
    return { tagName: "IFRAME", contentDocument: { activeElement: innerBody } };
  }
  const element = [
    { tagName: "INPUT", type: "PASSWORD", placeholder: "PIN" },
    { tagName: "INPUT", type: "email", placeholder: "a".repeat(80) },
    { tagName: "TEXTAREA", placeholder: "" },
    { tagName: "INPUT", type: "checkbox" },
    { tagName: "DIV", isContentEditable: true },
    { tagName: "INPUT", type: "text" },
    { tagName: "BUTTON" },
  ][x];
  if (!element) return null;
  element.scrollIntoView = (opts) => {
    scrollCalls.push({ tagName: element.tagName, type: element.type || "", opts });
  };
  Object.defineProperty(element, "value", { get() { throw Error("Forbidden field read"); } });
  return { shadowRoot: { activeElement: { shadowRoot: { activeElement: element } } } };
}
globalThis.ego = {
  async useTaskSpace(id) {
    egoCalls.push("useTaskSpace:" + id);
    const space = fakeSpaces.find((entry) => entry.id === Number(id));
    if (space && space.ownership !== "agent") {
      throw new Error("EGO_OWNERSHIP_REQUIRED");
    }
    currentTaskSpace = Number(id);
    if (egoCursorDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, egoCursorDelayMs));
    }
  },
  async listTabs() {
    egoCalls.push("listTabs");
    const cursor = currentTaskSpace === 2 ? 2 : 1;
    return { tabs: [{ targetId: "t" + cursor, title: "Tab", url: "https://example.test/", active: true }] };
  },
  async listTaskSpaces() {
    return { taskSpaces: fakeSpaces.map((entry) => ({ ...entry })) };
  },
  async takeOverTaskSpace(id) {
    egoCalls.push("takeOverTaskSpace:" + id);
    if (failingEgoMethod === "takeOverTaskSpace" && failingEgoRemaining > 0) {
      failingEgoRemaining -= 1;
      return { error_code: "EGO_OWNERSHIP_CONFLICT" };
    }
    const space = fakeSpaces.find((entry) => entry.id === Number(id));
    if (!space) return { error_code: "EGO_TASK_SPACE_NOT_FOUND" };
    space.ownership = "agent";
    return { ok: true };
  },
  async handOffTaskSpace(id) {
    egoCalls.push("handOffTaskSpace:" + id);
    if (failingEgoMethod === "handOffTaskSpace" && failingEgoRemaining > 0) {
      failingEgoRemaining -= 1;
      return { error_code: "EGO_TRANSIENT_ERROR" };
    }
    const space = fakeSpaces.find((entry) => entry.id === Number(id));
    if (!space) return { error_code: "EGO_TASK_SPACE_NOT_FOUND" };
    space.ownership = "agentDelegatedToUser";
    return { ok: true };
  },
  async claimTaskSpace(id) {
    egoCalls.push("claimTaskSpace:" + id);
    const space = fakeSpaces.find((entry) => entry.id === Number(id));
    if (!space) return { error_code: "EGO_TASK_SPACE_NOT_FOUND" };
    space.ownership = "agent";
    return { ok: true };
  },
  async completeTaskSpace(id) {
    egoCalls.push("completeTaskSpace:" + id);
    const space = fakeSpaces.find((entry) => entry.id === Number(id));
    if (!space) return { error_code: "EGO_TASK_SPACE_NOT_FOUND" };
    space.ownership = "user";
    return { ok: true };
  },
  async getBrowserVersion() { return { currentVersion: "0.6.5" }; },
  async createTaskSpace(name) { return { id: nextCreateSpaceId, name: String(name) }; },
  async listProfiles() { return { profiles: fakeProfiles }; },
  async createTab(url) {
    return { targetId: "created-" + (currentTaskSpace === 2 ? 2 : 1), url: url || "" };
  },
  async closeTaskSpace() { return {}; },
  async setAgentTaskState() {},
  sendCDPMessage(spaceId, json) {
    const msg = JSON.parse(json);
    appendFileSync(callsPath, JSON.stringify({
      method: msg.method, params: msg.params || {}, sessionId: msg.sessionId ?? null,
    }) + "\\n");
    queueMicrotask(() => {
      if ((preexistingDialog || blocked !== null) && PREEXISTING_DIALOG_BLOCKED_METHODS.has(msg.method)) {
        return;
      }
      if (noDialogOnHandle && msg.method === "Page.handleJavaScriptDialog") {
        globalThis.ego.onCDPMessage({
          id: msg.id,
          error: { message: "No dialog is showing" },
        });
        return;
      }
      if ((failingCdpMethod && msg.method === failingCdpMethod)
          || (pageState.failEvalAfterSubmit && msg.method === "Runtime.evaluate")) {
        globalThis.ego.onCDPMessage({
          id: msg.id,
          error: { message: "CDP_FORCED_FAILURE_SECRET_DO_NOT_LEAK" },
        });
        return;
      }
      let result = {};
      if (msg.method === "Target.attachToTarget") result = { sessionId: "sess-1" };
      else if (msg.method === "Emulation.setDeviceMetricsOverride") {
        emulatedViewport = {
          clientWidth: Number(msg.params?.width) || 390,
          clientHeight: Number(msg.params?.height) || 660,
        };
      } else if (msg.method === "Emulation.clearDeviceMetricsOverride") {
        emulatedViewport = null;
      } else if (msg.method === "Page.getLayoutMetrics") {
        const vp = emulatedViewport || { clientWidth: 800, clientHeight: 600 };
        result = {
          cssVisualViewport: vp,
          cssLayoutViewport: vp,
          layoutViewport: vp,
        };
      } else if (msg.method === "Page.captureScreenshot") {
        // Deliberately NO metadata: this is the root-cause payload shape.
        if (fixedShot !== null) {
          result = { data: fixedShot };
        } else if (msg.params && msg.params.clip && pageState.captchaVersion > 0) {
          result = { data: Buffer.from("CAPTCHA_V" + pageState.captchaVersion + "_" + (++shot)).toString("base64") };
        } else {
          result = { data: "SHOT" + (++shot) };
        }
      } else if (msg.method === "Input.dispatchMouseEvent" && msg.params.type === "mouseReleased") {
        focused = field(msg.params.x);
        if (msg.params.x === 99) {
          blocked = msg.id;
          globalThis.ego.onCDPMessage({
            method: "Page.javascriptDialogOpening", sessionId: msg.sessionId,
            params: { type: "confirm", message: "Continue?" },
          });
          return;
        }
      } else if (msg.method === "Page.handleJavaScriptDialog") {
        if (preexistingDialog) {
          preexistingDialog = false;
        } else if (blocked !== null) {
          globalThis.ego.onCDPMessage({ method: "Page.javascriptDialogClosed", sessionId: msg.sessionId });
          globalThis.ego.onCDPMessage({ id: blocked, result: {} });
          blocked = null;
        }
      } else if (msg.method === "Input.dispatchKeyEvent" && msg.params.type === "keyUp" && msg.params.key === "Enter"
          && pageState.location.pathname === "/signin") {
        pageState.location = { href: "https://spa.example.test/home", origin: "https://spa.example.test", pathname: "/home" };
        pageState.body = makeEl("body", {}, []);
      } else if (msg.method === "Runtime.evaluate" && msg.params.expression === "1") {
        result = { result: { type: "number", value: 1 } };
      } else if (msg.method === "Runtime.evaluate" && msg.params.expression === "globalThis") {
        result = { result: { type: "object", objectId: "global-1" } };
      } else if (msg.method === "Runtime.releaseObject") {
        result = {};
      } else if (msg.method === "Runtime.callFunctionOn") {
        const evalFn = Function(
          "document", "location", "getComputedStyle", "HTMLInputElement", "Event", "InputEvent",
          "return (" + msg.params.functionDeclaration + ")",
        );
        const doc = {
          body: pageState.body,
          documentElement: pageState.body,
          title: pageState.title,
          cookie: pageState.cookie,
          get activeElement() { return pageState.activeElement; },
          getElementById(id) { return findElementById(pageState.body, id); },
        };
        const fn = evalFn(
          doc,
          pageState.location,
          (el) => (el && el.style) || { display: "block", visibility: "visible" },
          FakeHTMLInputElement,
          FakeEvent,
          FakeInputEvent,
        );
        const args = Array.isArray(msg.params.arguments)
          ? msg.params.arguments.map((entry) => entry && entry.value)
          : [];
        pageState.openSyncDialog = null;
        const callValue = fn(...args);
        if (pageState.openSyncDialog) {
          const dlg = pageState.openSyncDialog;
          pageState.openSyncDialog = null;
          blocked = msg.id;
          globalThis.ego.onCDPMessage({
            method: "Page.javascriptDialogOpening",
            sessionId: msg.sessionId,
            params: {
              type: dlg.type || "alert",
              message: dlg.message || "",
              defaultPrompt: dlg.defaultPrompt,
            },
          });
          return;
        }
        result = { result: { value: callValue } };
      } else if (msg.method === "Runtime.evaluate" && msg.params.expression.includes("selectPrimaryForm")) {
        const evalForm = Function(
          "document", "location", "getComputedStyle", "HTMLInputElement", "Event", "InputEvent",
          "return " + msg.params.expression,
        );
        const doc = {
          body: pageState.body,
          documentElement: pageState.body,
          title: pageState.title,
          cookie: pageState.cookie,
          get activeElement() { return pageState.activeElement; },
          getElementById(id) { return findElementById(pageState.body, id); },
        };
        const value = evalForm(
          doc,
          pageState.location,
          (el) => (el && el.style) || { display: "block", visibility: "visible" },
          FakeHTMLInputElement,
          FakeEvent,
          FakeInputEvent,
        );
        result = { result: { value } };
      } else if (msg.method === "Runtime.evaluate" && msg.params.expression.includes("activeElement")) {
        const inspect = Function("document", "return " + msg.params.expression);
        result = { result: { value: inspect({ activeElement: focused }) } };
      } else if (msg.method === "Runtime.evaluate" && msg.params.expression.includes("location.href")) {
        if (msg.params.expression.includes("JSON.stringify")) {
          result = {
            result: {
              value: JSON.stringify({ href: pageState.location.href, title: pageState.title }),
            },
          };
        } else {
          result = { result: { value: pageState.location.href } };
        }
      } else if (msg.method === "Runtime.evaluate") {
        result = { result: { value: JSON.stringify({ href: pageState.location.href, title: pageState.title }) } };
      } else if (msg.method === "Page.getNavigationHistory") {
        result = {
          currentIndex: 0,
          entries: [
            { url: pageState.location.href, title: pageState.title },
            { url: "https://example.test/next", title: "Next" },
          ],
        };
      }
      const deliver = () => globalThis.ego.onCDPMessage({ id: msg.id, result });
      if (heldMethods.has(msg.method)) {
        const list = heldResponses.get(msg.method) || [];
        list.push(deliver);
        heldResponses.set(msg.method, list);
        return;
      }
      deliver();
    });
  },
};
globalThis.__EGO_MOBILE_CONFIG = ${JSON.stringify(configPath)};
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += String(chunk);
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.cmd === "frame") {
      globalThis.ego.onCDPMessage({
        sessionId: "sess-1",
        method: "Page.screencastFrame",
        params: {
          data: cmd.data,
          sessionId: "sess-1",
          metadata: cmd.metadata || { mimeType: "image/webp", deviceWidth: 0, deviceHeight: 0 },
        },
      });
    } else if (cmd.cmd === "cdpEvent") {
      globalThis.ego.onCDPMessage({
        sessionId: "sess-1",
        method: cmd.method,
        params: cmd.params || {},
      });
    } else if (cmd.cmd === "setPage") {
      loadScenario(cmd.scenario);
      process.stdout.write("PAGE_ACK:" + cmd.scenario + "\\n");
    } else if (cmd.cmd === "setSpaces") {
      fakeSpaces = Array.isArray(cmd.spaces) ? cmd.spaces.map((entry) => ({ ...entry })) : [];
      egoCalls = [];
      process.stdout.write("SPACES_ACK\\n");
    } else if (cmd.cmd === "setFixedShot") {
      fixedShot = cmd.data ?? null;
      process.stdout.write("FIXED_SHOT_ACK\\n");
    } else if (cmd.cmd === "readScrollCalls") {
      process.stdout.write("SCROLL_CALLS:" + JSON.stringify(scrollCalls) + "\\n");
    } else if (cmd.cmd === "readEgoState") {
      process.stdout.write("EGO_STATE:" + JSON.stringify({ spaces: fakeSpaces, egoCalls }) + "\\n");
    } else if (cmd.cmd === "failCdp") {
      failingCdpMethod = cmd.method || null;
      process.stdout.write("FAIL_CDP_ACK\\n");
    } else if (cmd.cmd === "failEgo") {
      failingEgoMethod = cmd.method || null;
      failingEgoRemaining = Number(cmd.times || 0);
      process.stdout.write("FAIL_EGO_ACK\\n");
    } else if (cmd.cmd === "setPreexistingDialog") {
      preexistingDialog = Boolean(cmd.active);
      process.stdout.write("PREEXISTING_DIALOG_ACK\\n");
    } else if (cmd.cmd === "setNoDialogOnHandle") {
      noDialogOnHandle = Boolean(cmd.active);
      process.stdout.write("NO_DIALOG_ON_HANDLE_ACK\\n");
    } else if (cmd.cmd === "dismissDialogExternally") {
      preexistingDialog = false;
      blocked = null;
      process.stdout.write("DISMISS_EXTERNAL_ACK\\n");
    } else if (cmd.cmd === "readSubmitted") {
      process.stdout.write("SUBMITTED:" + JSON.stringify(pageState.lastSubmission) + "\\n");
    } else if (cmd.cmd === "hold") {
      heldMethods.add(cmd.method);
      process.stdout.write("HOLD_ACK:" + cmd.method + "\\n");
    } else if (cmd.cmd === "release") {
      heldMethods.delete(cmd.method);
      const list = heldResponses.get(cmd.method) || [];
      heldResponses.delete(cmd.method);
      for (const deliver of list) deliver();
      process.stdout.write("RELEASE_ACK:" + cmd.method + "\\n");
    } else if (cmd.cmd === "setEgoCursorDelay") {
      egoCursorDelayMs = Number(cmd.ms) || 0;
      process.stdout.write("EGO_CURSOR_DELAY_ACK\\n");
    }
  }
});
await import(${JSON.stringify("file://" + workerPath)});
`;
}

export interface SpawnFakeWorkerOptions {
  readonly idleTimeoutMs?: number;
  readonly createSpaceId?: number;
}

export async function spawnFakeWorker(options: SpawnFakeWorkerOptions = {}): Promise<FakeWorker> {
  const dir = mkdtempSync(join(tmpdir(), "ego-worker-behavior-"));
  const workerPath = join(dir, "worker.mjs");
  const configPath = join(dir, "config.json");
  const readyPath = join(dir, "ready.json");
  const callsPath = join(dir, "calls.log");
  const token = "test-token";
  writeFileSync(workerPath, script);
  writeFileSync(configPath, JSON.stringify({
    token,
    host: "127.0.0.1",
    readyPath,
    parentPid: 0,
    idleTimeoutMs: options.idleTimeoutMs ?? 90_000,
  }));
  const preamble = fakeEgoPreamble(configPath, workerPath, callsPath, {
    createSpaceId: options.createSpaceId,
  });
  const child = spawn(process.execPath, ["--input-type=module", "-e", preamble], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  const exit = new Promise<never>((_, reject) => {
    child.on("exit", (code) => reject(new Error("worker exited early (" + code + "): " + stderr)));
  });
  exit.catch(() => {}); // handled here if it fires after the race below
  await Promise.race([
    (async () => {
      const deadline = Date.now() + 10_000;
      while (!existsSync(readyPath)) {
        if (Date.now() > deadline) throw new Error("worker ready timeout: " + stderr);
        await sleep(25);
      }
    })(),
    exit,
  ]);
  const info = z.object({ port: z.number() }).parse(JSON.parse(readFileSync(readyPath, "utf8")));
  const base = "http://127.0.0.1:" + info.port;

  const calls = (): CdpCall[] => (existsSync(callsPath) ? readFileSync(callsPath, "utf8") : "")
    .split("\n").filter(Boolean).map((line) => z.object({ method: z.string(), params: z.record(z.string(), z.unknown()), sessionId: z.string().nullable() }).parse(JSON.parse(line)));

  return {
    child, dir, token, base, calls,
    count(method: string) {
      return calls().filter((call) => call.method === method).length;
    },
    stderr() {
      return stderr;
    },
    emitFrame(data: string, metadata?: Record<string, unknown>) {
      child.stdin!.write(JSON.stringify({ cmd: "frame", data, metadata }) + "\n");
    },
    emitCdpEvent(method: string, params?: Record<string, unknown>) {
      child.stdin!.write(JSON.stringify({ cmd: "cdpEvent", method, params }) + "\n");
    },
    async setPage(scenario: string) {
      const marker = `PAGE_ACK:${scenario}\n`;
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "setPage", scenario }) + "\n");
      await waitFor(() => stdout.slice(before).includes(marker), 5000, "page ack " + scenario);
    },
    async setSpaces(spaces: FakeSpace[]) {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "setSpaces", spaces }) + "\n");
      await waitFor(() => stdout.slice(before).includes("SPACES_ACK\n"), 5000, "spaces ack");
    },
    async setFixedShot(data: string | null) {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "setFixedShot", data }) + "\n");
      await waitFor(() => stdout.slice(before).includes("FIXED_SHOT_ACK\n"), 5000, "fixed shot ack");
    },
    async readScrollCalls() {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "readScrollCalls" }) + "\n");
      await waitFor(() => stdout.slice(before).includes("SCROLL_CALLS:"), 5000, "read scroll calls");
      const chunk = stdout.slice(before);
      const line = chunk.split("\n").find((entry) => entry.startsWith("SCROLL_CALLS:")) ?? "SCROLL_CALLS:[]";
      return z.array(z.object({
        tagName: z.string(),
        type: z.string(),
        opts: z.unknown(),
      })).parse(JSON.parse(line.slice("SCROLL_CALLS:".length)));
    },
    async readEgoState(): Promise<FakeEgoState> {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "readEgoState" }) + "\n");
      await waitFor(() => stdout.slice(before).includes("EGO_STATE:"), 5000, "read ego state");
      const chunk = stdout.slice(before);
      const line = chunk.split("\n").find((entry) => entry.startsWith("EGO_STATE:")) ?? 'EGO_STATE:{"spaces":[],"egoCalls":[]}';
      return z.object({
        spaces: z.array(z.object({
          id: z.number(),
          name: z.string(),
          ownership: z.enum(["agent", "agentDelegatedToUser", "user"]),
        })),
        egoCalls: z.array(z.string()),
      }).parse(JSON.parse(line.slice("EGO_STATE:".length)));
    },
    async failCdp(method: string | null) {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "failCdp", method }) + "\n");
      await waitFor(() => stdout.slice(before).includes("FAIL_CDP_ACK\n"), 5000, "fail cdp ack");
    },
    async failEgo(method: string | null, times = 1) {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "failEgo", method, times }) + "\n");
      await waitFor(() => stdout.slice(before).includes("FAIL_EGO_ACK\n"), 5000, "fail ego ack");
    },
    async setPreexistingDialog(active: boolean) {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "setPreexistingDialog", active }) + "\n");
      await waitFor(() => stdout.slice(before).includes("PREEXISTING_DIALOG_ACK\n"), 5000, "preexisting dialog ack");
    },
    async setNoDialogOnHandle(active: boolean) {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "setNoDialogOnHandle", active }) + "\n");
      await waitFor(() => stdout.slice(before).includes("NO_DIALOG_ON_HANDLE_ACK\n"), 5000, "no dialog on handle ack");
    },
    async dismissDialogExternally() {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "dismissDialogExternally" }) + "\n");
      await waitFor(() => stdout.slice(before).includes("DISMISS_EXTERNAL_ACK\n"), 5000, "dismiss external ack");
    },
    async readSubmitted() {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "readSubmitted" }) + "\n");
      await waitFor(() => stdout.slice(before).includes("SUBMITTED:"), 5000, "read submitted");
      const chunk = stdout.slice(before);
      const line = chunk.split("\n").find((entry) => entry.startsWith("SUBMITTED:")) ?? "SUBMITTED:null";
      return JSON.parse(line.slice("SUBMITTED:".length));
    },
    async hold(method: string) {
      const marker = `HOLD_ACK:${method}\n`;
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "hold", method }) + "\n");
      await waitFor(() => stdout.slice(before).includes(marker), 5000, "hold ack " + method);
    },
    async release(method: string) {
      const marker = `RELEASE_ACK:${method}\n`;
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "release", method }) + "\n");
      await waitFor(() => stdout.slice(before).includes(marker), 5000, "release ack " + method);
    },
    async setEgoCursorDelay(ms: number) {
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "setEgoCursorDelay", ms }) + "\n");
      await waitFor(() => stdout.slice(before).includes("EGO_CURSOR_DELAY_ACK\n"), 5000, "ego cursor delay ack");
    },
    async request(method, path, data) {
      const response = await fetch(base + path, {
        method, body: JSON.stringify(data),
        headers: { Authorization: "Bearer " + token },
      });
      const text = await response.text();
      let body: unknown = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = text; }
      return { status: response.status, body };
    },
    openSse(query: string, events: WorkerEvent[]) {
      const controller = new AbortController();
      void (async () => {
        try {
          const response = await fetch(base + "/events?" + query, {
            headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" },
            signal: controller.signal,
          });
          if (!response.body) return;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
              const part = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              for (const line of part.split("\n")) {
                if (line.startsWith("data: ")) {
                  try { events.push(EgoStreamEventSchema.parse(JSON.parse(line.slice(6)))); } catch { /* partial */ }
                }
              }
              boundary = buffer.indexOf("\n\n");
            }
          }
        } catch { /* aborted */ }
      })();
      return { close: () => controller.abort() };
    },
    dispose() {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
