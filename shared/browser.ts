import type { EgoFocusedInput, EgoSummaryEvent } from "./contracts";
import type { DeviceDisplayMode } from "./settings";

export type ClientRuntime = "native_mobile" | "mobile_web" | "desktop_electron" | "desktop_web";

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
  const owned = summary.waitingSpaces.find(
    (space) =>
      space.ownerAgentId === agentId &&
      space.ownerStatus !== "archived" &&
      space.ownerStatus !== "unknown",
  );
  if (owned) {
    return owned;
  }
  if (options.showUnassigned !== true) {
    return null;
  }
  return (
    summary.waitingSpaces.find(
      (space) =>
        space.ownerAgentId == null && (space.ownerStatus ?? "unassigned") === "unassigned",
    ) ?? null
  );
}

export function resolveEffectiveDisplayMode(
  mode: DeviceDisplayMode,
  runtime: ClientRuntime,
): Exclude<DeviceDisplayMode, "auto"> {
  if (mode !== "auto") {
    return mode;
  }
  switch (runtime) {
    case "native_mobile":
    case "mobile_web": {
      return "mobile_stream";
    }
    case "desktop_electron":
    case "desktop_web": {
      return "desktop_app";
    }
  }
}

export function resolveGatedDisplayMode(
  deviceSettingsStatus: string,
  configuredMode: DeviceDisplayMode | undefined,
  runtime: ClientRuntime,
): Exclude<DeviceDisplayMode, "auto"> | null {
  if (deviceSettingsStatus !== "ready" || configuredMode === undefined) {
    return null;
  }
  return resolveEffectiveDisplayMode(configuredMode, runtime);
}

export interface BannerTarget {
  readonly agentId: string;
  readonly spaceId: number | null;
}

export function isSameBannerTarget(current: BannerTarget, target: BannerTarget): boolean {
  return current.agentId === target.agentId && current.spaceId === target.spaceId;
}

export type BannerWaitingSpace = EgoSummaryEvent["waitingSpaces"][number];

export interface RetainedBannerSpace {
  readonly agentId: string;
  readonly space: BannerWaitingSpace;
}

export function resolveRetainedBannerSpace(
  retained: RetainedBannerSpace | null | undefined,
  agentId: string | null | undefined,
  summary: EgoSummaryEvent | null | undefined,
): BannerWaitingSpace | null {
  if (!retained || !agentId || retained.agentId !== agentId) {
    return null;
  }
  const retainedOwner = retained.space.ownerAgentId ?? null;
  if (retainedOwner !== null && retainedOwner !== agentId) {
    return null;
  }
  if (!summary || !summary.available) {
    return retained.space;
  }
  const spaces = summary.spaces;
  if (Array.isArray(spaces)) {
    const listed = spaces.find((space) => space.id === retained.space.id);
    if (listed) {
      if (listed.ownerStatus === "archived" || listed.ownerStatus === "unknown") {
        return null;
      }
      if (listed.ownerStatus === "owned" && listed.ownerAgentId !== agentId) {
        return null;
      }
    }
  }
  const waitingSpaces = summary.waitingSpaces;
  if (!Array.isArray(waitingSpaces)) {
    return retained.space;
  }
  const current = waitingSpaces.find((space) => space.id === retained.space.id);
  if (!current) {
    return retained.space;
  }
  if (current.ownerStatus === "archived" || current.ownerStatus === "unknown") {
    return null;
  }
  const currentOwner = current.ownerAgentId ?? null;
  if (retainedOwner === agentId) {
    return currentOwner === agentId ? retained.space : null;
  }
  if (currentOwner === agentId) {
    return retained.space;
  }
  if (currentOwner !== null) {
    return null;
  }
  if ((current.ownerStatus ?? "unassigned") !== "unassigned") {
    return null;
  }
  return retained.space;
}

export function reconcileAutoFocusedSpaces(
  summary: EgoSummaryEvent | null | undefined,
  autoFocusedSpaceIds: ReadonlySet<number>,
): ReadonlySet<number> {
  if (autoFocusedSpaceIds.size === 0 || !summary || !summary.available) {
    return autoFocusedSpaceIds;
  }
  const waitingSpaces = summary.waitingSpaces;
  if (!Array.isArray(waitingSpaces)) {
    return autoFocusedSpaceIds;
  }
  const waitingIds = new Set(waitingSpaces.map((space) => space.id));
  const next = new Set<number>();
  let changed = false;
  for (const spaceId of autoFocusedSpaceIds) {
    if (waitingIds.has(spaceId)) {
      next.add(spaceId);
    } else {
      changed = true;
    }
  }
  return changed ? next : autoFocusedSpaceIds;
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
