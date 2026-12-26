import { defineTranslations } from "@getpaseo/plugin/client";
import en from "./locales/en.json";
import ko from "./locales/ko.json";

export const messages = defineTranslations({ resources: { en, ko } });

export type MessageKey = keyof typeof en;

const CONTROL_TIMEOUT_RE = /ego[._-]?mobile\.ego\.space\.control|ego\.space\.control/i;
const TIMEOUT_RE = /plugin rpc timed out|\btimed?\s*out\b|timeout|etimedout|timeouterror/i;
const ABORT_RE = /\babort(?:ed)?\b|aborterror/i;
const OVERLOAD_RE = /input_overloaded|overloaded|too many requests|\b429\b|queue full|page_busy/i;
const DISCONNECT_RE = /econnrefused|econnreset|enotfound|fetch failed|socket hang up|network|disconnected|offline|not connected|worker disposed|unavailable|stream http/i;

function errorText(error: unknown): string {
  if (typeof error === "string") {
    return error;
  }
  if (!error || typeof error !== "object") {
    return error == null ? "" : String(error);
  }
  const candidate = error as {
    readonly name?: unknown;
    readonly message?: unknown;
    readonly code?: unknown;
    readonly reason?: unknown;
  };
  const parts: string[] = [];
  for (const value of [candidate.name, candidate.message, candidate.code, candidate.reason]) {
    if (typeof value === "string" && value.length > 0) {
      parts.push(value);
    }
  }
  return parts.join(" ");
}

/**
 * Map any RPC, worker, or transport error to a localized message key.
 * Unknown internal English messages always fall back to a safe localized key
 * so raw diagnostic strings never surface in the UI.
 */
export function errorMessageKey(error: unknown, fallbackKey: MessageKey = "requestFailed"): MessageKey {
  const text = errorText(error);
  if (!text) {
    return fallbackKey;
  }
  if (CONTROL_TIMEOUT_RE.test(text) && TIMEOUT_RE.test(text)) {
    return "errorControlTimeout";
  }
  if (TIMEOUT_RE.test(text)) {
    return "errorTimeout";
  }
  if (ABORT_RE.test(text)) {
    return "errorAborted";
  }
  if (OVERLOAD_RE.test(text)) {
    return "errorOverloaded";
  }
  if (DISCONNECT_RE.test(text)) {
    return "errorDisconnected";
  }
  return fallbackKey;
}

export function translateError(
  t: (key: MessageKey) => string,
  error: unknown,
  fallbackKey: MessageKey = "requestFailed",
): string {
  return t(errorMessageKey(error, fallbackKey));
}
