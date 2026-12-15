import type { EgoFormSnapshot } from "./contracts";

export type HybridViewMode = "quickFill" | "liveScreen";

export interface HybridOverride {
  readonly signature: string;
  readonly mode: HybridViewMode;
}

export interface HybridModeState {
  readonly activeSignature: string | null;
  readonly override: HybridOverride | null;
  readonly pendingInitialMode?: HybridViewMode | null;
  readonly preferredMode?: HybridViewMode | null;
}

export type InlineReleaseMode = "hand_to_agent" | "restore";

export interface InlineSubmitResolution {
  readonly completed: boolean;
  readonly releaseMode: InlineReleaseMode;
  readonly shouldUpdateForm: boolean;
  readonly nextForm: EgoFormSnapshot | null;
  readonly nextUrl: string | null;
  readonly updatedNoticeSignature: string | null;
}

export interface HybridReconcileResult {
  readonly state: HybridModeState;
  readonly mode: HybridViewMode;
  readonly resetDrafts: boolean;
}

export interface FormSubmitOutcome {
  readonly ok: boolean;
  readonly submitted: boolean;
  readonly form: EgoFormSnapshot | null;
  readonly url: string;
  readonly completed?: boolean;
  readonly reason?: string;
}

export interface SubmitReconciliation {
  readonly shouldApplyPageUpdate: boolean;
  readonly nextForm: EgoFormSnapshot | null;
  readonly nextUrl: string | null;
  readonly nextHybridState: HybridModeState;
  readonly updatedNoticeSignature: string | null;
}

export interface EmulationSize {
  readonly width: number;
  readonly height: number;
}

export interface KeyboardOverlapInput {
  readonly windowHeight: number;
  readonly containerBottom: number;
  readonly keyboardTop: number;
  readonly keyboardHeight: number;
}

export const INITIAL_HYBRID_STATE: Readonly<HybridModeState> = Object.freeze({
  activeSignature: null,
  override: null,
});

export const DEFAULT_MOBILE_WIDTH_PIXELS = 390;
export const DEFAULT_MOBILE_HEIGHT_PIXELS = 660;
export const MIN_EMULATION_WIDTH_PIXELS = 320;
export const MAX_EMULATION_WIDTH_PIXELS = 1600;
export const MIN_EMULATION_HEIGHT_PIXELS = 320;
export const MAX_EMULATION_HEIGHT_PIXELS = 2400;
export const EMULATION_RESIZE_THRESHOLD_PIXELS = 16;
export const FLOATING_KEYBOARD_BOTTOM_THRESHOLD_PIXELS = 40;

export function parseHybridModeParam(raw: string | undefined): HybridViewMode | null {
  if (raw === "liveScreen" || raw === "quickFill") {
    return raw;
  }
  return null;
}

function stickyPreferredMode(state: HybridModeState): HybridViewMode | null {
  return state.preferredMode ?? state.pendingInitialMode ?? null;
}

export function createInitialHybridState(initialMode?: HybridViewMode | null): HybridModeState {
  if (initialMode === "liveScreen" || initialMode === "quickFill") {
    return {
      activeSignature: null,
      override: null,
      preferredMode: initialMode,
    };
  }
  return INITIAL_HYBRID_STATE;
}

export function isQuickFillAvailable(
  form: EgoFormSnapshot | null | undefined,
): form is EgoFormSnapshot {
  return Boolean(form && form.isAuthForm && form.fields.length > 0 && !form.requiresLiveScreen);
}

export function resolveHybridMode(
  state: HybridModeState,
  form: EgoFormSnapshot | null | undefined,
): HybridViewMode {
  if (!isQuickFillAvailable(form)) {
    return "liveScreen";
  }
  if (state.override && state.override.signature === form.signature) {
    return state.override.mode;
  }
  const preferred = stickyPreferredMode(state);
  if (preferred) {
    return preferred;
  }
  return "quickFill";
}

/**
 * Reconcile hybrid mode state with a new form snapshot from the browser.
 * New auth form signatures clear draft inputs while preserving a sticky liveScreen preference.
 */
export function reconcileHybridForm(
  state: HybridModeState,
  form: EgoFormSnapshot | null | undefined,
): HybridReconcileResult {
  const preferred = stickyPreferredMode(state);
  if (!isQuickFillAvailable(form)) {
    if (preferred === "liveScreen") {
      const nextState: HybridModeState =
        state.activeSignature === null && state.override === null && state.preferredMode === "liveScreen"
          ? state
          : { activeSignature: null, override: null, preferredMode: "liveScreen" };
      return {
        state: nextState,
        mode: "liveScreen",
        resetDrafts: state.activeSignature !== null,
      };
    }
    if (state.activeSignature === null && preferred === "quickFill") {
      return {
        state,
        mode: "liveScreen",
        resetDrafts: false,
      };
    }
    return {
      state: INITIAL_HYBRID_STATE,
      mode: "liveScreen",
      resetDrafts: state.activeSignature !== null,
    };
  }
  if (state.activeSignature !== form.signature) {
    const nextState: HybridModeState = preferred === "liveScreen"
      ? {
        activeSignature: form.signature,
        override: { signature: form.signature, mode: "liveScreen" },
        preferredMode: "liveScreen",
      }
      : preferred === "quickFill"
        ? {
          activeSignature: form.signature,
          override: null,
          preferredMode: "quickFill",
        }
        : {
          activeSignature: form.signature,
          override: null,
        };
    return {
      state: nextState,
      mode: preferred === "liveScreen" ? "liveScreen" : "quickFill",
      resetDrafts: true,
    };
  }
  return {
    state,
    mode: resolveHybridMode(state, form),
    resetDrafts: false,
  };
}

/** Apply an explicit user mode switch and update the sticky mode preference. */
export function selectHybridMode(
  form: EgoFormSnapshot | null | undefined,
  mode: HybridViewMode,
): HybridModeState {
  if (!isQuickFillAvailable(form)) {
    return mode === "liveScreen"
      ? createInitialHybridState("liveScreen")
      : INITIAL_HYBRID_STATE;
  }
  return {
    activeSignature: form.signature,
    override: { signature: form.signature, mode },
    preferredMode: mode,
  };
}

/** Lock sticky liveScreen after direct viewport interaction so follow-up auth steps stay in liveScreen. */
export function markLiveScreenInteracted(state: HybridModeState): HybridModeState {
  if (state.preferredMode === "liveScreen" && (!state.override || state.override.mode === "liveScreen")) {
    return state;
  }
  return {
    activeSignature: state.activeSignature,
    override: state.activeSignature
      ? { signature: state.activeSignature, mode: "liveScreen" }
      : null,
    preferredMode: "liveScreen",
  };
}

/**
 * Reconcile a form submit response without wiping page.form on transient errors.
 * Only successful submits and form_changed responses replace the active form.
 */
export function reconcileFormSubmit(
  currentHybridState: HybridModeState,
  currentForm: EgoFormSnapshot | null,
  result: FormSubmitOutcome,
): SubmitReconciliation {
  if (result.ok) {
    const reconciled = reconcileHybridForm(currentHybridState, result.form);
    return {
      shouldApplyPageUpdate: true,
      nextForm: result.form,
      nextUrl: result.url || null,
      nextHybridState: reconciled.state,
      updatedNoticeSignature: null,
    };
  }
  if (result.reason === "form_changed") {
    const reconciled = reconcileHybridForm(currentHybridState, result.form);
    const updatedNoticeSignature = isQuickFillAvailable(result.form)
      ? result.form.signature
      : null;
    return {
      shouldApplyPageUpdate: true,
      nextForm: result.form,
      nextUrl: result.url || null,
      nextHybridState: reconciled.state,
      updatedNoticeSignature,
    };
  }
  return {
    shouldApplyPageUpdate: false,
    nextForm: currentForm,
    nextUrl: null,
    nextHybridState: currentHybridState,
    updatedNoticeSignature: null,
  };
}

/**
 * Resolve ownership release mode and local card state after an in-chat Quick Fill submit.
 * Hands control back to the agent only when submit succeeded, left the auth form,
 * and no OAuth or CAPTCHA challenge wall remains.
 */
export function resolveInlineFormSubmit(
  currentForm: EgoFormSnapshot | null,
  result: FormSubmitOutcome,
): InlineSubmitResolution {
  const leftAuthWithoutChallenge = !result.form
    || (!result.form.isAuthForm && !result.form.hasOAuthOrCaptcha && !result.form.requiresLiveScreen);
  const blockedByReason = result.reason === "dialog_open"
    || result.reason === "page_busy"
    || result.reason === "requires_live_screen";
  if (result.ok && result.submitted && leftAuthWithoutChallenge && result.completed !== false && !blockedByReason) {
    return {
      completed: true,
      releaseMode: "hand_to_agent",
      shouldUpdateForm: true,
      nextForm: null,
      nextUrl: result.url || null,
      updatedNoticeSignature: null,
    };
  }
  if (result.ok) {
    return {
      completed: false,
      releaseMode: "restore",
      shouldUpdateForm: true,
      nextForm: result.form,
      nextUrl: result.url || null,
      updatedNoticeSignature: null,
    };
  }
  if (result.reason === "form_changed") {
    return {
      completed: false,
      releaseMode: "restore",
      shouldUpdateForm: true,
      nextForm: result.form,
      nextUrl: result.url || null,
      updatedNoticeSignature: isQuickFillAvailable(result.form) ? result.form.signature : null,
    };
  }
  return {
    completed: false,
    releaseMode: "restore",
    shouldUpdateForm: false,
    nextForm: currentForm,
    nextUrl: null,
    updatedNoticeSignature: null,
  };
}

export function clampEmulationSize(width: number, height: number): EmulationSize {
  const safeWidth = Number.isFinite(width) && width > 0
    ? Math.round(width)
    : DEFAULT_MOBILE_WIDTH_PIXELS;
  const safeHeight = Number.isFinite(height) && height > 0
    ? Math.round(height)
    : DEFAULT_MOBILE_HEIGHT_PIXELS;
  return {
    width: Math.min(MAX_EMULATION_WIDTH_PIXELS, Math.max(MIN_EMULATION_WIDTH_PIXELS, safeWidth)),
    height: Math.min(MAX_EMULATION_HEIGHT_PIXELS, Math.max(MIN_EMULATION_HEIGHT_PIXELS, safeHeight)),
  };
}

export function shouldUpdateEmulationSize(
  previous: EmulationSize | null,
  next: EmulationSize,
): boolean {
  if (!previous) {
    return true;
  }
  return Math.abs(previous.width - next.width) >= EMULATION_RESIZE_THRESHOLD_PIXELS
    || Math.abs(previous.height - next.height) >= EMULATION_RESIZE_THRESHOLD_PIXELS;
}

/**
 * Compute exact overlap between container bottom and a docked soft keyboard.
 * Treats floating or undocked iPad keyboards as zero overlap.
 */
export function computeKeyboardOverlap(input: KeyboardOverlapInput): number {
  const { windowHeight, containerBottom, keyboardTop, keyboardHeight } = input;
  if (!Number.isFinite(keyboardHeight) || keyboardHeight <= 0) {
    return 0;
  }
  const safeWindowHeight = Number.isFinite(windowHeight) && windowHeight > 0 ? windowHeight : 0;
  const resolvedKeyboardTop = Number.isFinite(keyboardTop) && keyboardTop > 0
    ? keyboardTop
    : safeWindowHeight - keyboardHeight;
  if (safeWindowHeight > 0 && resolvedKeyboardTop >= safeWindowHeight) {
    return 0;
  }
  if (safeWindowHeight > 0
      && resolvedKeyboardTop + keyboardHeight < safeWindowHeight - FLOATING_KEYBOARD_BOTTOM_THRESHOLD_PIXELS) {
    return 0;
  }
  const resolvedBottom = Number.isFinite(containerBottom) && containerBottom > 0
    ? containerBottom
    : safeWindowHeight;
  const rawOverlap = resolvedBottom - resolvedKeyboardTop;
  return Math.max(0, Math.min(Math.round(keyboardHeight), Math.round(rawOverlap)));
}
