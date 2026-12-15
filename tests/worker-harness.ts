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
  readSubmitted(): Promise<unknown>;
  hold(method: string): Promise<void>;
  release(method: string): Promise<void>;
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
let failingCdpMethod = null;
let failingEgoMethod = null;
let failingEgoRemaining = 0;
let fakeSpaces = [{ id: 1, name: "space", ownership: "agent" }];
let fakeProfiles = [
  { id: "prof-1", name: "Work Profile" },
  { id: "Profile 9", name: "" },
  { id: "Profile 10", name: "   " },
];
let nextCreateSpaceId = ${JSON.stringify(createSpaceId)};
let egoCalls = [];
const heldMethods = new Set();
const heldResponses = new Map();
let pageState = {
  location: { href: "https://example.test/", origin: "https://example.test", pathname: "/" },
  title: "Tab",
  cookie: "session=SECRET_COOKIE_DO_NOT_LEAK",
  body: { tagName: "BODY", children: [] },
  activeElement: null,
  lastSubmission: null,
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
    rect: props.rect || { width: 200, height: 32 },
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
  pageState.location = { href: "https://example.test/", origin: "https://example.test", pathname: "/" };
  pageState.title = "Tab";
  pageState.body = makeEl("body", {}, []);
}
function field(x) {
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
  },
  async listTabs() {
    egoCalls.push("listTabs");
    return { tabs: [{ targetId: "t1", title: "Tab", url: "https://example.test/", active: true }] };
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
  async createTab(url) { return { targetId: "t2", url: url || "" }; },
  async closeTaskSpace() { return {}; },
  async setAgentTaskState() {},
  sendCDPMessage(spaceId, json) {
    const msg = JSON.parse(json);
    appendFileSync(callsPath, JSON.stringify({
      method: msg.method, params: msg.params || {}, sessionId: msg.sessionId ?? null,
    }) + "\\n");
    queueMicrotask(() => {
      if (failingCdpMethod && msg.method === failingCdpMethod) {
        globalThis.ego.onCDPMessage({
          id: msg.id,
          error: { message: "CDP_FORCED_FAILURE_SECRET_DO_NOT_LEAK" },
        });
        return;
      }
      let result = {};
      if (msg.method === "Target.attachToTarget") result = { sessionId: "sess-1" };
      else if (msg.method === "Page.getLayoutMetrics") {
        result = {
          cssLayoutViewport: { clientWidth: 800, clientHeight: 600 },
          layoutViewport: { clientWidth: 800, clientHeight: 600 },
        };
      } else if (msg.method === "Page.captureScreenshot") {
        // Deliberately NO metadata: this is the root-cause payload shape.
        result = { data: fixedShot !== null ? fixedShot : "SHOT" + (++shot) };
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
      } else if (msg.method === "Page.handleJavaScriptDialog" && blocked !== null) {
        globalThis.ego.onCDPMessage({ method: "Page.javascriptDialogClosed", sessionId: msg.sessionId });
        globalThis.ego.onCDPMessage({ id: blocked, result: {} });
        blocked = null;
      } else if (msg.method === "Input.dispatchKeyEvent" && msg.params.type === "keyUp" && msg.params.key === "Enter"
          && pageState.location.pathname === "/signin") {
        pageState.location = { href: "https://spa.example.test/home", origin: "https://spa.example.test", pathname: "/home" };
        pageState.body = makeEl("body", {}, []);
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
        result = { result: { value: fn(...args) } };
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
        result = { currentIndex: 0, entries: [{}, {}] };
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
