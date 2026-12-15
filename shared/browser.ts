import type { EgoFocusedInput, EgoSummaryEvent } from "./contracts";

export interface BannerSpaceOptions {
  readonly showUnassigned?: boolean;
}

export function selectBannerSpace(
  summary: EgoSummaryEvent | null,
  agentId?: string | null,
  options: BannerSpaceOptions = {},
) {
  if (!agentId?.trim() || !summary?.available) {
    return null;
  }
  const owned = summary.waitingSpaces.find((space) => space.ownerAgentId === agentId);
  if (owned) {
    return owned;
  }
  if (!options.showUnassigned) {
    return null;
  }
  return summary.waitingSpaces.find((space) => space.ownerAgentId == null) ?? null;
}

export function resolveShowUnassignedBanner(
  settingsStatus: string,
  configuredValue?: boolean,
): boolean {
  return settingsStatus === "ready" ? Boolean(configuredValue) : false;
}

export function shouldSuppressUtilityBlur(isWebPlatform: boolean, suppressRequested: boolean): boolean {
  return isWebPlatform && suppressRequested;
}

export function hostnameFrom(url: string) {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

export const keyboardTypes = {
  text: "default", password: "default", email: "email-address", url: "url",
  number: "numeric", tel: "phone-pad", search: "web-search",
} as const;

export interface DrawerState {
  mode: "manual" | "auto" | "closed";
  text: string;
  masked: boolean;
  field: EgoFocusedInput | null;
}

export const initialDrawer: DrawerState = { mode: "closed", text: "", masked: false, field: null };

export function applyFocus(state: DrawerState, field: EgoFocusedInput): DrawerState {
  if (!field.editable) {
    if (state.text) {
      return state;
    }
    return state.mode === "auto" ? initialDrawer : { ...state, field: null, masked: false };
  }
  // Never expose a pending password when a different field takes focus.
  const masked = field.inputType === "password" || (state.masked && !!state.text);
  return { ...state, mode: state.mode === "manual" ? "manual" : "auto", masked, field };
}
