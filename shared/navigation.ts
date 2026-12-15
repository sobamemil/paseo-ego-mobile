import { DEFAULT_SEARCH_ENGINE_URL } from "./settings";

export type NavigationErrorReason =
  | "invalid_scheme"
  | "invalid_url"
  | "userinfo_forbidden"
  | "invalid_host_encoding"
  | "invalid_ipv4"
  | "invalid_input";

export type NavigationResult =
  | { ok: true; url: string }
  | { ok: false; reason: NavigationErrorReason };

const UNSAFE_INPUT = /[\u0000-\u001F\u007F\\]/u;
const HAS_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const IPV4 = /^[0-9]{1,3}(?:\.[0-9]{1,3}){3}$/u;
const IPV6 = /^[0-9A-Fa-f:.]+$/u;
const DOMAIN_LABEL = /^(?:[\p{L}\p{N}])(?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;
const MAX_INPUT_LENGTH = 2048;

function standardIpv4(host: string): boolean {
  return IPV4.test(host) && host.split(".").every(
    (octet) => String(Number(octet)) === octet && Number(octet) <= 255,
  );
}

function authorityOf(value: string): string {
  return value.split(/[/?#]/u, 1)[0];
}

function urlResult(value: string): NavigationResult {
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !parsed.hostname) {
      return { ok: false, reason: "invalid_scheme" };
    }
    const authority = authorityOf(value.slice(value.indexOf("://") + 3));
    if (!authority) {
      return { ok: false, reason: "invalid_url" };
    }
    if (authority.includes("@") || parsed.username || parsed.password) {
      return { ok: false, reason: "userinfo_forbidden" };
    }
    if (authority.includes("%")) {
      return { ok: false, reason: "invalid_host_encoding" };
    }
    if (IPV4.test(parsed.hostname) && !standardIpv4(authority.replace(/:[0-9]+$/u, ""))) {
      return { ok: false, reason: "invalid_ipv4" };
    }
    return { ok: true, url: parsed.href };
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
}

function buildSearchUrl(query: string, searchEngineUrl?: string): NavigationResult {
  const template = searchEngineUrl?.trim() || DEFAULT_SEARCH_ENGINE_URL;
  if (template.includes("{query}")) {
    return urlResult(template.replaceAll("{query}", encodeURIComponent(query)));
  }
  try {
    const search = new URL(template);
    search.searchParams.set("q", query);
    return urlResult(search.href);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }
}

/** Normalize a user-provided address or search phrase without opening a page. */
export function normalizeNavigationUrl(raw: string, searchEngineUrl?: string): NavigationResult {
  const input = raw.trim();
  if (!input || input.length > MAX_INPUT_LENGTH || UNSAFE_INPUT.test(raw)) {
    return { ok: false, reason: "invalid_input" };
  }
  if (/^https?:\/\//iu.test(input)) {
    return urlResult(input);
  }
  if (input.startsWith("//")) {
    return { ok: false, reason: "invalid_url" };
  }

  if (!/\s/u.test(input)) {
    const authority = authorityOf(input);
    if (authority.includes("@")) {
      return { ok: false, reason: "userinfo_forbidden" };
    }

    if (authority.startsWith("[")) {
      return urlResult("http://" + input);
    }
    if (authority.includes(":") && authority.split(":").length > 2 && IPV6.test(authority)) {
      return urlResult("http://[" + authority + "]" + input.slice(authority.length));
    }

    const host = authority.replace(/:[0-9]+$/u, "");
    if (host.replace(/\.$/u, "").toLowerCase() === "localhost" || IPV4.test(host)) {
      return urlResult("http://" + input);
    }

    const labels = host.replace(/\.$/u, "").split(".");
    const domain = labels.length > 1 && /\p{L}/u.test(labels[labels.length - 1])
      && labels.every((label) => DOMAIN_LABEL.test(label));
    if (domain) {
      return urlResult("https://" + input);
    }
  }
  if (HAS_SCHEME.test(input)) {
    return { ok: false, reason: "invalid_scheme" };
  }

  return buildSearchUrl(input, searchEngineUrl);
}
