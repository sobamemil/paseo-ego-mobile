import type { EgoFocusedInput, EgoSummaryEvent } from "./contracts";

export function selectBannerSpace(summary: EgoSummaryEvent | null, agentId?: string | null) {
  if (!agentId?.trim()) return null;
  return summary?.waitingSpaces.find(space => space.ownerAgentId === agentId) ?? null;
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
    if (state.text) return state;
    return state.mode === "auto" ? initialDrawer : { ...state, field: null, masked: false };
  }
  // Never expose a pending password when a different field takes focus.
  const masked = field.inputType === "password" || (state.masked && !!state.text);
  return { ...state, mode: state.mode === "manual" ? "manual" : "auto", masked, field };
}
