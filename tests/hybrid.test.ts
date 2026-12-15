import assert from "node:assert/strict";
import test from "node:test";
import type { EgoFormSnapshot } from "../shared/contracts";
import {
  clampEmulationSize,
  computeKeyboardOverlap,
  createInitialHybridState,
  DEFAULT_MOBILE_HEIGHT_PIXELS,
  DEFAULT_MOBILE_WIDTH_PIXELS,
  INITIAL_HYBRID_STATE,
  isQuickFillAvailable,
  markLiveScreenInteracted,
  parseHybridModeParam,
  reconcileFormSubmit,
  reconcileHybridForm,
  resolveHybridMode,
  resolveInlineFormSubmit,
  selectHybridMode,
  shouldUpdateEmulationSize,
} from "../shared/hybrid";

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

test("default auth entry uses quickFill and stays quickFill across multi-step auth transitions", () => {
  const entered = reconcileHybridForm(INITIAL_HYBRID_STATE, LOGIN_FORM);
  assert.equal(entered.mode, "quickFill");
  assert.equal(entered.resetDrafts, true);
  assert.equal(entered.state.activeSignature, LOGIN_FORM.signature);

  const nextStep = reconcileHybridForm(entered.state, OTP_FORM);
  assert.equal(nextStep.mode, "quickFill");
  assert.equal(nextStep.resetDrafts, true);
  assert.equal(nextStep.state.activeSignature, OTP_FORM.signature);
  assert.equal(nextStep.state.override, null);
});

test("explicit liveScreen selection sticks across multi-step auth transitions and loading gaps until quickFill is chosen", () => {
  const entered = reconcileHybridForm(INITIAL_HYBRID_STATE, LOGIN_FORM);
  assert.equal(entered.mode, "quickFill");

  const manualLive = selectHybridMode(LOGIN_FORM, "liveScreen");
  assert.equal(manualLive.preferredMode, "liveScreen");
  assert.equal(resolveHybridMode(manualLive, LOGIN_FORM), "liveScreen");

  // Same signature update (for example a reload or pre-filled value change) respects manual override.
  const sameStep = reconcileHybridForm(manualLive, {
    ...LOGIN_FORM,
    fields: LOGIN_FORM.fields.map((field) => ({ ...field, hasValue: true })),
  });
  assert.equal(sameStep.mode, "liveScreen");
  assert.equal(sameStep.resetDrafts, false);

  // Direct transition LOGIN_FORM -> OTP_FORM stays in liveScreen while resetting drafts.
  const nextStep = reconcileHybridForm(sameStep.state, OTP_FORM);
  assert.equal(nextStep.mode, "liveScreen");
  assert.equal(nextStep.resetDrafts, true);
  assert.equal(nextStep.state.activeSignature, OTP_FORM.signature);
  assert.equal(nextStep.state.preferredMode, "liveScreen");

  // Loading gap LOGIN_FORM -> null -> OTP_FORM also stays in liveScreen and resets drafts on change.
  const loadingGap = reconcileHybridForm(manualLive, null);
  assert.equal(loadingGap.mode, "liveScreen");
  assert.equal(loadingGap.resetDrafts, true);
  assert.equal(loadingGap.state.activeSignature, null);
  assert.equal(loadingGap.state.preferredMode, "liveScreen");

  const afterGap = reconcileHybridForm(loadingGap.state, OTP_FORM);
  assert.equal(afterGap.mode, "liveScreen");
  assert.equal(afterGap.resetDrafts, true);
  assert.equal(afterGap.state.activeSignature, OTP_FORM.signature);
  assert.equal(afterGap.state.preferredMode, "liveScreen");

  // Explicitly choosing quickFill switches back and clears sticky liveScreen for subsequent steps.
  const backToQuickFill = selectHybridMode(OTP_FORM, "quickFill");
  assert.equal(backToQuickFill.preferredMode, "quickFill");
  assert.equal(resolveHybridMode(backToQuickFill, OTP_FORM), "quickFill");

  const laterAuthStep = reconcileHybridForm(backToQuickFill, LOGIN_FORM);
  assert.equal(laterAuthStep.mode, "quickFill");
  assert.equal(laterAuthStep.resetDrafts, true);
  assert.equal(laterAuthStep.state.activeSignature, LOGIN_FORM.signature);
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

  // Explicit liveScreen selection works even when no auth form is active yet.
  const stickyLive = selectHybridMode(null, "liveScreen");
  assert.equal(stickyLive.preferredMode, "liveScreen");
  const arrivedAuth = reconcileHybridForm(stickyLive, LOGIN_FORM);
  assert.equal(arrivedAuth.mode, "liveScreen");
  assert.equal(arrivedAuth.resetDrafts, true);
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

test("params.mode === liveScreen stays in liveScreen across multi-step transitions until quickFill is chosen", () => {
  assert.equal(parseHybridModeParam("liveScreen"), "liveScreen");
  assert.equal(parseHybridModeParam("quickFill"), "quickFill");
  assert.equal(parseHybridModeParam("other"), null);
  assert.equal(parseHybridModeParam(undefined), null);

  const initialQuickFill = createInitialHybridState(parseHybridModeParam("quickFill"));
  assert.equal(initialQuickFill.preferredMode, "quickFill");
  assert.equal(resolveHybridMode(initialQuickFill, LOGIN_FORM), "quickFill");

  const initial = createInitialHybridState(parseHybridModeParam("liveScreen"));
  assert.equal(initial.preferredMode, "liveScreen");
  assert.equal(resolveHybridMode(initial, LOGIN_FORM), "liveScreen");
  assert.equal(isQuickFillAvailable(LOGIN_FORM), true);

  // An initial state event before the form loads does not lose sticky liveScreen.
  const beforeForm = reconcileHybridForm(initial, null);
  assert.equal(beforeForm.mode, "liveScreen");
  assert.equal(beforeForm.resetDrafts, false);

  // When the first auth form arrives, liveScreen is preserved.
  const onForm = reconcileHybridForm(beforeForm.state, LOGIN_FORM);
  assert.equal(onForm.mode, "liveScreen");
  assert.equal(onForm.resetDrafts, true);
  assert.equal(onForm.state.activeSignature, LOGIN_FORM.signature);
  assert.deepEqual(onForm.state.override, { signature: LOGIN_FORM.signature, mode: "liveScreen" });
  assert.equal(onForm.state.preferredMode, "liveScreen");

  // Same-signature updates keep liveScreen without resetting drafts.
  const updatedSame = reconcileHybridForm(onForm.state, {
    ...LOGIN_FORM,
    fields: LOGIN_FORM.fields.map((field) => ({ ...field, hasValue: true })),
  });
  assert.equal(updatedSame.mode, "liveScreen");
  assert.equal(updatedSame.resetDrafts, false);

  // Submitting step 1 through a loading null gap to step 2 (OTP) keeps liveScreen.
  const betweenSteps = reconcileHybridForm(updatedSame.state, null);
  assert.equal(betweenSteps.mode, "liveScreen");
  assert.equal(betweenSteps.resetDrafts, true);
  assert.equal(betweenSteps.state.preferredMode, "liveScreen");

  const otpStep = reconcileHybridForm(betweenSteps.state, OTP_FORM);
  assert.equal(otpStep.mode, "liveScreen");
  assert.equal(otpStep.resetDrafts, true);
  assert.equal(otpStep.state.activeSignature, OTP_FORM.signature);
  assert.equal(otpStep.state.preferredMode, "liveScreen");

  // User can still switch explicitly to quickFill via the header chip, which persists to future steps.
  const switched = selectHybridMode(OTP_FORM, "quickFill");
  assert.equal(resolveHybridMode(switched, OTP_FORM), "quickFill");
  assert.equal(switched.preferredMode, "quickFill");

  const nextAfterQuickFill = reconcileHybridForm(switched, LOGIN_FORM);
  assert.equal(nextAfterQuickFill.mode, "quickFill");
  assert.equal(nextAfterQuickFill.resetDrafts, true);
});

test("markLiveScreenInteracted locks liveScreen for subsequent auth forms until quickFill is chosen", () => {
  const locked = markLiveScreenInteracted(INITIAL_HYBRID_STATE);
  assert.equal(locked.preferredMode, "liveScreen");
  // No-op when already locked to liveScreen.
  assert.equal(markLiveScreenInteracted(locked), locked);

  const authAppeared = reconcileHybridForm(locked, LOGIN_FORM);
  assert.equal(authAppeared.mode, "liveScreen");
  assert.equal(authAppeared.resetDrafts, true);
  assert.equal(authAppeared.state.preferredMode, "liveScreen");

  const otpAppeared = reconcileHybridForm(authAppeared.state, OTP_FORM);
  assert.equal(otpAppeared.mode, "liveScreen");
  assert.equal(otpAppeared.resetDrafts, true);

  const switchedToQuickFill = selectHybridMode(OTP_FORM, "quickFill");
  assert.equal(resolveHybridMode(switchedToQuickFill, OTP_FORM), "quickFill");
  assert.equal(reconcileHybridForm(switchedToQuickFill, LOGIN_FORM).mode, "quickFill");
});

test("resolveInlineFormSubmit hands back to agent only on completed login and restores otherwise", () => {
  // Leaving the auth form (null or non-auth page) completes handoff.
  const doneNull = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: true, submitted: true, form: null, url: "https://a.test/home",
  });
  assert.equal(doneNull.completed, true);
  assert.equal(doneNull.releaseMode, "hand_to_agent");
  assert.equal(doneNull.shouldUpdateForm, true);
  assert.equal(doneNull.nextForm, null);

  const doneSearch = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: true, submitted: true, form: SEARCH_FORM, url: "https://a.test/search",
  });
  assert.equal(doneSearch.completed, true);
  assert.equal(doneSearch.releaseMode, "hand_to_agent");
  assert.equal(doneSearch.nextForm, null);

  // Advancing to a 2FA / OTP step keeps space in waiting and switches card to the OTP form.
  const otp = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: true, submitted: true, form: OTP_FORM, url: "https://a.test/2fa",
  });
  assert.equal(otp.completed, false);
  assert.equal(otp.releaseMode, "restore");
  assert.equal(otp.shouldUpdateForm, true);
  assert.equal(otp.nextForm, OTP_FORM);
  assert.equal(otp.nextUrl, "https://a.test/2fa");
  assert.equal(otp.updatedNoticeSignature, null);

  // Staying on the same login form (for example wrong password) restores waiting state.
  const stayed = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: true, submitted: true, form: LOGIN_FORM, url: "https://a.test/login",
  });
  assert.equal(stayed.completed, false);
  assert.equal(stayed.releaseMode, "restore");
  assert.equal(stayed.nextForm, LOGIN_FORM);

  // Landing on an OAuth/CAPTCHA-only auth form never hands back to the agent prematurely.
  const captchaWall = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: true, submitted: true, form: EMPTY_AUTH_FORM, url: "https://a.test/challenge",
  });
  assert.equal(captchaWall.completed, false);
  assert.equal(captchaWall.releaseMode, "restore");
  assert.equal(captchaWall.shouldUpdateForm, true);
  assert.equal(captchaWall.nextForm, EMPTY_AUTH_FORM);

  // Even a non-auth search form paired with a CAPTCHA challenge never completes prematurely.
  const searchWithCaptcha = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: true,
    submitted: true,
    form: { ...SEARCH_FORM, hasOAuthOrCaptcha: true },
    url: "https://a.test/challenge",
  });
  assert.equal(searchWithCaptcha.completed, false);
  assert.equal(searchWithCaptcha.releaseMode, "restore");

  // form_changed updates the form with a signature-scoped notice and restores waiting state.
  const changed = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: false, submitted: false, form: OTP_FORM, url: "https://a.test/2fa", reason: "form_changed",
  });
  assert.equal(changed.completed, false);
  assert.equal(changed.releaseMode, "restore");
  assert.equal(changed.shouldUpdateForm, true);
  assert.equal(changed.nextForm, OTP_FORM);
  assert.equal(changed.updatedNoticeSignature, OTP_FORM.signature);

  // Transient failures preserve the current form and restore waiting state.
  const failed = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: false, submitted: false, form: null, url: "", reason: "form_submit_failed",
  });
  assert.equal(failed.completed, false);
  assert.equal(failed.releaseMode, "restore");
  assert.equal(failed.shouldUpdateForm, false);
  assert.equal(failed.nextForm, LOGIN_FORM);

  // dialog_open, page_busy, and requires_live_screen NEVER return completed: true.
  for (const reason of ["dialog_open", "page_busy", "requires_live_screen"] as const) {
    const blockedFailure = resolveInlineFormSubmit(LOGIN_FORM, {
      ok: false,
      submitted: reason !== "requires_live_screen",
      completed: false,
      form: null,
      url: "https://a.test/login",
      reason,
    });
    assert.equal(blockedFailure.completed, false, `${reason} failure must not complete`);
    assert.equal(blockedFailure.releaseMode, "restore");
    assert.equal(blockedFailure.shouldUpdateForm, false);
    assert.equal(blockedFailure.nextForm, LOGIN_FORM);

    // Defense-in-depth: even if ok/submitted were true with form: null, blocked reasons stay incomplete.
    const blockedDefense = resolveInlineFormSubmit(LOGIN_FORM, {
      ok: true,
      submitted: true,
      form: null,
      url: "https://a.test/login",
      reason,
    });
    assert.equal(blockedDefense.completed, false, `${reason} must never complete even when ok is true`);
    assert.equal(blockedDefense.releaseMode, "restore");
  }

  // Explicit completed: false from server also blocks premature handoff.
  const serverIncomplete = resolveInlineFormSubmit(LOGIN_FORM, {
    ok: true,
    submitted: true,
    completed: false,
    form: null,
    url: "https://a.test/login",
  });
  assert.equal(serverIncomplete.completed, false);
  assert.equal(serverIncomplete.releaseMode, "restore");
});

test("requiresLiveScreen keeps interactive CAPTCHA forms on Live Screen while optional OAuth keeps Quick Fill", () => {
  const oauthOptional: EgoFormSnapshot = { ...LOGIN_FORM, hasOAuthOrCaptcha: true };
  assert.equal(isQuickFillAvailable(oauthOptional), true);
  assert.equal(resolveHybridMode(INITIAL_HYBRID_STATE, oauthOptional), "quickFill");

  const interactiveCaptcha: EgoFormSnapshot = {
    ...LOGIN_FORM,
    hasOAuthOrCaptcha: true,
    requiresLiveScreen: true,
  };
  assert.equal(isQuickFillAvailable(interactiveCaptcha), false);
  assert.equal(resolveHybridMode(INITIAL_HYBRID_STATE, interactiveCaptcha), "liveScreen");
});
