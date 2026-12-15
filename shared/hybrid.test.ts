import assert from "node:assert/strict";
import test from "node:test";
import type { EgoFormSnapshot } from "./contracts";
import {
  clampEmulationSize,
  computeKeyboardOverlap,
  DEFAULT_MOBILE_HEIGHT_PIXELS,
  DEFAULT_MOBILE_WIDTH_PIXELS,
  INITIAL_HYBRID_STATE,
  isQuickFillAvailable,
  reconcileFormSubmit,
  reconcileHybridForm,
  resolveHybridMode,
  selectHybridMode,
  shouldUpdateEmulationSize,
} from "./hybrid";

const LOGIN_FORM: EgoFormSnapshot = {
  signature: "f1:login-step",
  isAuthForm: true,
  fields: [
    { id: "ego-field-0", kind: "username", label: "username", placeholder: null, autocomplete: "username", hasValue: false },
    { id: "ego-field-1", kind: "password", label: "password", placeholder: null, autocomplete: "current-password", hasValue: false },
  ],
  submitLabel: "login",
  hasOAuthOrCaptcha: false,
};

const OTP_FORM: EgoFormSnapshot = {
  signature: "f1:otp-step",
  isAuthForm: true,
  fields: [
    { id: "ego-field-0", kind: "otp", label: "Verification code", placeholder: "123456", autocomplete: "one-time-code", hasValue: false },
  ],
  submitLabel: "Verify",
  hasOAuthOrCaptcha: false,
};

const SEARCH_FORM: EgoFormSnapshot = {
  signature: "f1:search",
  isAuthForm: false,
  fields: [
    { id: "ego-field-0", kind: "text", label: "Search", placeholder: "Search", autocomplete: null, hasValue: false },
  ],
  submitLabel: "Search",
  hasOAuthOrCaptcha: false,
};

const EMPTY_AUTH_FORM: EgoFormSnapshot = {
  signature: "f1:empty-auth",
  isAuthForm: true,
  fields: [],
  submitLabel: "Sign in",
  hasOAuthOrCaptcha: true,
};

test("quickFill is available only for auth forms with at least one field", () => {
  assert.equal(isQuickFillAvailable(null), false);
  assert.equal(isQuickFillAvailable(undefined), false);
  assert.equal(isQuickFillAvailable(SEARCH_FORM), false);
  assert.equal(isQuickFillAvailable(EMPTY_AUTH_FORM), false);
  assert.equal(isQuickFillAvailable(LOGIN_FORM), true);
  assert.equal(resolveHybridMode(INITIAL_HYBRID_STATE, null), "liveScreen");
  assert.equal(resolveHybridMode(INITIAL_HYBRID_STATE, SEARCH_FORM), "liveScreen");
  assert.equal(resolveHybridMode(INITIAL_HYBRID_STATE, LOGIN_FORM), "quickFill");
});

test("manual liveScreen override persists on the same signature and resets on a new auth step", () => {
  const entered = reconcileHybridForm(INITIAL_HYBRID_STATE, LOGIN_FORM);
  assert.equal(entered.mode, "quickFill");
  assert.equal(entered.resetDrafts, true);
  assert.equal(entered.state.activeSignature, LOGIN_FORM.signature);

  const manualLive = selectHybridMode(LOGIN_FORM, "liveScreen");
  assert.equal(resolveHybridMode(manualLive, LOGIN_FORM), "liveScreen");

  // Same signature update (for example a reload or pre-filled value change) respects manual override.
  const sameStep = reconcileHybridForm(manualLive, {
    ...LOGIN_FORM,
    fields: LOGIN_FORM.fields.map((field) => ({ ...field, hasValue: true })),
  });
  assert.equal(sameStep.mode, "liveScreen");
  assert.equal(sameStep.resetDrafts, false);

  // Advancing to a new auth step (2FA / OTP) resets drafts and returns to quickFill automatically.
  const nextStep = reconcileHybridForm(sameStep.state, OTP_FORM);
  assert.equal(nextStep.mode, "quickFill");
  assert.equal(nextStep.resetDrafts, true);
  assert.equal(nextStep.state.activeSignature, OTP_FORM.signature);
  assert.equal(nextStep.state.override, null);
});

test("navigating away from an auth form returns to liveScreen and resets drafts", () => {
  const entered = reconcileHybridForm(INITIAL_HYBRID_STATE, LOGIN_FORM);
  const loggedIn = reconcileHybridForm(entered.state, null);
  assert.equal(loggedIn.mode, "liveScreen");
  assert.equal(loggedIn.resetDrafts, true);
  assert.deepEqual(loggedIn.state, INITIAL_HYBRID_STATE);

  // Staying on non-auth pages does not repeatedly request draft resets.
  const stillLoggedIn = reconcileHybridForm(loggedIn.state, SEARCH_FORM);
  assert.equal(stillLoggedIn.mode, "liveScreen");
  assert.equal(stillLoggedIn.resetDrafts, false);

  // Manual quickFill selection on a non-auth form is ignored cleanly.
  assert.deepEqual(selectHybridMode(SEARCH_FORM, "quickFill"), INITIAL_HYBRID_STATE);
});

test("clampEmulationSize and shouldUpdateEmulationSize enforce bounds and resize threshold", () => {
  assert.deepEqual(clampEmulationSize(393.4, 610.6), { width: 393, height: 611 });
  assert.deepEqual(clampEmulationSize(120, 5000), { width: 320, height: 2400 });
  assert.deepEqual(clampEmulationSize(2500, 100), { width: 1600, height: 320 });
  assert.deepEqual(clampEmulationSize(Number.NaN, 0), {
    width: DEFAULT_MOBILE_WIDTH_PIXELS,
    height: DEFAULT_MOBILE_HEIGHT_PIXELS,
  });

  const base = { width: 393, height: 610 };
  assert.equal(shouldUpdateEmulationSize(null, base), true);
  assert.equal(shouldUpdateEmulationSize(base, { width: 400, height: 620 }), false);
  assert.equal(shouldUpdateEmulationSize(base, { width: 393, height: 625 }), false);
  assert.equal(shouldUpdateEmulationSize(base, { width: 393, height: 626 }), true);
  assert.equal(shouldUpdateEmulationSize(base, { width: 409, height: 610 }), true);
});

test("computeKeyboardOverlap handles docked, safe-area, clamped, dismissing, and floating iPad keyboards", () => {
  // Docked iPhone with 34pt bottom safe area already outside container.
  assert.equal(
    computeKeyboardOverlap({ windowHeight: 852, containerBottom: 818, keyboardTop: 516, keyboardHeight: 336 }),
    302,
  );
  // Docked iPhone where container spans to window bottom.
  assert.equal(
    computeKeyboardOverlap({ windowHeight: 852, containerBottom: 852, keyboardTop: 516, keyboardHeight: 336 }),
    336,
  );
  // Oversized containerBottom is clamped cleanly to keyboardHeight.
  assert.equal(
    computeKeyboardOverlap({ windowHeight: 852, containerBottom: 920, keyboardTop: 516, keyboardHeight: 336 }),
    336,
  );
  // Floating / undocked iPad keyboard (gap >= 40pt below keyboard) yields 0.
  assert.equal(
    computeKeyboardOverlap({ windowHeight: 1024, containerBottom: 1000, keyboardTop: 520, keyboardHeight: 260 }),
    0,
  );
  // Android adjustResize already shrunk containerBottom to keyboardTop.
  assert.equal(
    computeKeyboardOverlap({ windowHeight: 840, containerBottom: 520, keyboardTop: 520, keyboardHeight: 320 }),
    0,
  );
  // Dismissing iOS frame change where keyboardTop reaches windowHeight yields 0.
  assert.equal(
    computeKeyboardOverlap({ windowHeight: 852, containerBottom: 852, keyboardTop: 852, keyboardHeight: 336 }),
    0,
  );
  assert.equal(
    computeKeyboardOverlap({ windowHeight: 852, containerBottom: 852, keyboardTop: 516, keyboardHeight: 0 }),
    0,
  );
});

test("reconcileFormSubmit preserves active form on transient failures and lifts form_changed notice", () => {
  const active = reconcileHybridForm(INITIAL_HYBRID_STATE, LOGIN_FORM).state;

  // Transient error must NOT wipe currentForm or unmount QuickFillCard.
  const transient = reconcileFormSubmit(active, LOGIN_FORM, {
    ok: false, submitted: false, form: null, url: "", reason: "form_submit_failed",
  });
  assert.equal(transient.shouldApplyPageUpdate, false);
  assert.equal(transient.nextForm, LOGIN_FORM);
  assert.deepEqual(transient.nextHybridState, active);
  assert.equal(transient.updatedNoticeSignature, null);

  // form_changed with a new auth form replaces form and scopes notice to the new signature.
  const changed = reconcileFormSubmit(active, LOGIN_FORM, {
    ok: false, submitted: false, form: OTP_FORM, url: "https://a.test/2fa", reason: "form_changed",
  });
  assert.equal(changed.shouldApplyPageUpdate, true);
  assert.equal(changed.nextForm, OTP_FORM);
  assert.equal(changed.nextUrl, "https://a.test/2fa");
  assert.equal(changed.nextHybridState.activeSignature, OTP_FORM.signature);
  assert.equal(changed.updatedNoticeSignature, OTP_FORM.signature);

  // Successful login with form: null transitions back to liveScreen and clears notice.
  const loggedIn = reconcileFormSubmit(active, LOGIN_FORM, {
    ok: true, submitted: true, form: null, url: "https://a.test/home",
  });
  assert.equal(loggedIn.shouldApplyPageUpdate, true);
  assert.equal(loggedIn.nextForm, null);
  assert.equal(loggedIn.nextUrl, "https://a.test/home");
  assert.deepEqual(loggedIn.nextHybridState, INITIAL_HYBRID_STATE);
  assert.equal(loggedIn.updatedNoticeSignature, null);
});
