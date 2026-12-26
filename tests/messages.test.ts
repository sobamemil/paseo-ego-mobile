import assert from "node:assert/strict";
import test from "node:test";
import { errorMessageKey, translateError, type MessageKey } from "../client/messages";
import en from "../client/locales/en.json";
import ko from "../client/locales/ko.json";

function translatorFor(locale: typeof en | typeof ko) {
  return (key: MessageKey): string => locale[key] ?? key;
}

test("abort, RPC timeout, overload, and disconnect errors map to localized messages in ko and en", () => {
  const cases: Array<{ name: string; error: unknown; expected: MessageKey; forbidden: string[] }> = [
    {
      name: "raw AbortError message",
      error: new Error("This operation was aborted"),
      expected: "errorAborted",
      forbidden: ["This operation was aborted"],
    },
    {
      name: "DOMException style AbortError",
      error: { name: "AbortError", message: "The operation was aborted." },
      expected: "errorAborted",
      forbidden: ["aborted", "AbortError"],
    },
    {
      name: "space control plugin RPC timeout",
      error: new Error("Plugin RPC timed out: ego-mobile.ego.space.control"),
      expected: "errorControlTimeout",
      forbidden: ["Plugin RPC timed out", "ego-mobile.ego.space.control"],
    },
    {
      name: "generic plugin RPC timeout",
      error: new Error("Plugin RPC timed out: ego-mobile.ego.input"),
      expected: "errorTimeout",
      forbidden: ["Plugin RPC timed out", "ego-mobile.ego.input"],
    },
    {
      name: "worker timeout code",
      error: new Error("worker_request_timeout"),
      expected: "errorTimeout",
      forbidden: ["worker_request_timeout"],
    },
    {
      name: "worker overload",
      error: new Error("input_overloaded"),
      expected: "errorOverloaded",
      forbidden: ["input_overloaded"],
    },
    {
      name: "HTTP 429",
      error: new Error("HTTP 429"),
      expected: "errorOverloaded",
      forbidden: ["HTTP 429"],
    },
    {
      name: "disconnect",
      error: new Error("fetch failed: ECONNREFUSED"),
      expected: "errorDisconnected",
      forbidden: ["fetch failed", "ECONNREFUSED"],
    },
  ];

  for (const locale of [ko, en]) {
    const t = translatorFor(locale);
    for (const entry of cases) {
      const key = errorMessageKey(entry.error);
      assert.equal(key, entry.expected, `${entry.name} key`);
      const message = translateError(t, entry.error);
      assert.ok(message.length > 0, `${entry.name} message`);
      assert.equal(message, locale[entry.expected]);
      for (const forbidden of entry.forbidden) {
        assert.equal(message.includes(forbidden), false, `${entry.name} must not leak ${forbidden}`);
      }
    }
  }
});

test("unknown raw English internal errors never surface verbatim and use the localized fallback", () => {
  for (const locale of [ko, en]) {
    const t = translatorFor(locale);
    const raw = new Error("CDP_FORCED_FAILURE_SECRET_DO_NOT_LEAK");
    const message = translateError(t, raw, "inputFailed");
    assert.equal(message, locale.inputFailed);
    assert.equal(message.includes("CDP_FORCED_FAILURE"), false);
    assert.equal(errorMessageKey(raw, "requestFailed"), "requestFailed");
    assert.equal(translateError(t, raw), locale.requestFailed);
  }
  // Korean UI must render Hangul for every mapped error key.
  const koText = [
    translateError(translatorFor(ko), new Error("This operation was aborted")),
    translateError(translatorFor(ko), new Error("Plugin RPC timed out: ego-mobile.ego.space.control")),
    translateError(translatorFor(ko), new Error("input_overloaded")),
    translateError(translatorFor(ko), new Error("ECONNRESET")),
    translateError(translatorFor(ko), new Error("unknown internal failure")),
  ];
  for (const message of koText) {
    assert.match(message, /[가-힣]/, `expected Korean text for ${message}`);
  }
});
