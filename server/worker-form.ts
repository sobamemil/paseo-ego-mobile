// Embedded in the worker by buildWorkerScript. Runs inside ego-browser nodejs.
// Security invariant: inspectForm never returns field values, cookies, tokens,
// or raw HTML. Submit paths never log values, URLs, or payloads.

import {
  formCaptchaReadyBody,
  formFallbackFocusBody,
  formFillBatchBody,
  formInspectBody,
  formRefreshCaptchaBody,
  formSubmitBody,
  pageFormCore,
} from "./worker-form-page";

export const formHelpersSource = String.raw`
  const FORM_PAGE_CORE = ${JSON.stringify(pageFormCore)};
  const FORM_INSPECT_EXPRESSION = "(() => {" + FORM_PAGE_CORE + ${JSON.stringify(formInspectBody)} + "})()";
  const FORM_CAPTCHA_READY_EXPRESSION = "(() => {" + FORM_PAGE_CORE + ${JSON.stringify(formCaptchaReadyBody)} + "})()";
  const FORM_FILL_BATCH_FUNCTION = "function(payload) {" + FORM_PAGE_CORE + ${JSON.stringify(formFillBatchBody)} + "}";
  const FORM_FALLBACK_FOCUS_FUNCTION = "function(payload) {" + FORM_PAGE_CORE + ${JSON.stringify(formFallbackFocusBody)} + "}";
  const FORM_SUBMIT_FUNCTION = "function(payload) {" + FORM_PAGE_CORE + ${JSON.stringify(formSubmitBody)} + "}";
  const FORM_REFRESH_CAPTCHA_FUNCTION = "function(payload) {" + FORM_PAGE_CORE + ${JSON.stringify(formRefreshCaptchaBody)} + "}";
  const FORM_FIELD_KINDS = ["username", "email", "password", "otp", "captcha", "text"];
  const MAX_CAPTCHA_IMAGE_BASE64 = 96 * 1024;
  const CAPTCHA_REFRESH_SETTLE_INITIAL_MS = 180;
  const CAPTCHA_REFRESH_SETTLE_POLL_MS = 120;
  const CAPTCHA_REFRESH_SETTLE_MAX_MS = 900;
  const FORM_POST_FILL_SETTLE_MS = 60;
  const FORM_SETTLE_POLL_MS = 150;
  const FORM_SETTLE_MAX_MS = 3000;
  const PEEK_CDP_TIMEOUT_MS = 4000;
  const DIALOG_ENABLE_TIMEOUT_MS = 1500;

  function hasOpenDialog(key) {
    return openDialogs.has(key) || Boolean(streams.get(key)?.dialog);
  }

  function normalizeDialogParams(params) {
    const p = params || {};
    return {
      kind: ["confirm", "prompt"].includes(p.type) ? p.type : "alert",
      message: String(p.message || ""),
      defaultValue: p.defaultPrompt == null ? null : String(p.defaultPrompt),
    };
  }

  async function resolveGlobalObjectId(spaceId, session, timeoutMs) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: "globalThis",
      returnByValue: false,
      silent: true,
    }, session, timeoutMs).catch(() => null);
    const objectId = evaluation?.result?.objectId;
    return typeof objectId === "string" && objectId ? objectId : null;
  }

  async function releaseGlobalObjectId(spaceId, session, objectId) {
    if (!objectId) return;
    await sendCDP(spaceId, "Runtime.releaseObject", { objectId }, session, PEEK_CDP_TIMEOUT_MS).catch(() => {});
  }

  async function callFormFunction(spaceId, session, objectId, functionDeclaration, payload, timeoutMs) {
    return sendCDP(spaceId, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: [{ value: payload }],
      returnByValue: true,
      silent: true,
    }, session, timeoutMs);
  }

  function clipCodePoints(text, limit) {
    let out = "";
    let count = 0;
    for (const ch of text) {
      if (count >= limit) break;
      out += ch;
      count += 1;
    }
    return out;
  }

  function normalizeFormSnapshot(raw) {
    if (!raw || typeof raw !== "object" || typeof raw.signature !== "string" || !Array.isArray(raw.fields)) {
      return null;
    }
    const fields = [];
    for (const item of raw.fields) {
      if (!item || typeof item !== "object" || fields.length >= 6) continue;
      const id = typeof item.id === "string" ? clipCodePoints(item.id, 32) : "";
      const kind = FORM_FIELD_KINDS.includes(item.kind) ? item.kind : "text";
      const label = typeof item.label === "string" ? clipCodePoints(item.label, 48) : "";
      const fallbackKind = FORM_FIELD_KINDS.includes(item.fallbackKind) ? item.fallbackKind : null;
      if (!id || (!label && !fallbackKind)) continue;
      const normalized = {
        id,
        kind,
        label,
        placeholder: typeof item.placeholder === "string" && item.placeholder ? clipCodePoints(item.placeholder, 60) : null,
        autocomplete: typeof item.autocomplete === "string" && item.autocomplete ? clipCodePoints(item.autocomplete, 48) : null,
        hasValue: item.hasValue === true,
      };
      if (fallbackKind) {
        normalized.fallbackKind = fallbackKind;
      }
      if (item.inputMode === "numeric" || item.inputMode === "text") {
        normalized.inputMode = item.inputMode;
      }
      fields.push(normalized);
    }
    const isAuthForm = raw.isAuthForm === true;
    const hasOAuthOrCaptcha = raw.hasOAuthOrCaptcha === true;
    if (fields.length === 0 && !(isAuthForm && hasOAuthOrCaptcha)) return null;
    const snapshot = {
      signature: clipCodePoints(raw.signature, 128),
      isAuthForm,
      fields,
      submitLabel: typeof raw.submitLabel === "string" && raw.submitLabel ? clipCodePoints(raw.submitLabel, 32) : null,
      hasOAuthOrCaptcha,
    };
    if (raw.requiresLiveScreen === true) {
      snapshot.requiresLiveScreen = true;
    }
    return snapshot;
  }

  function isInlineSubmitCompleted(form) {
    return !form || (!form.isAuthForm && !form.hasOAuthOrCaptcha && !form.requiresLiveScreen);
  }

  async function restoreWaitingOwnershipUnlocked(spaceId) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const restored = await withEgoCursor(spaceId, () => ego.handOffTaskSpace(spaceId));
        if (!ownershipCode(restored)) return true;
      } catch (err) {
        void err;
      }
    }
    return false;
  }

  async function detachEphemeralSession(spaceId, sessionInfo) {
    if (!sessionInfo || !sessionInfo.ephemeral || !sessionInfo.sessionId) return;
    await bestEffortCdp(sendCDP(
      spaceId,
      "Target.detachFromTarget",
      { sessionId: sessionInfo.sessionId },
      undefined,
      CONTROL_CDP_TIMEOUT_MS,
    ));
  }

  function normalizeCaptchaBox(raw) {
    if (!raw || typeof raw !== "object") return null;
    const x = Number(raw.x);
    const y = Number(raw.y);
    const width = Math.round(Number(raw.width));
    const height = Math.round(Number(raw.height));
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 16384 || y > 32768) return null;
    if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
    if (width < 32 || width > 600 || height < 16 || height > 240) return null;
    const fieldId = typeof raw.fieldId === "string" && raw.fieldId ? clipCodePoints(raw.fieldId, 32) : null;
    return { x, y, width, height, fieldId, canRefresh: raw.canRefresh === true };
  }

  async function captureCaptchaImage(spaceId, session, box, timeoutMs) {
    const scale = box.width <= 300 && box.height <= 120 ? 2 : 1;
    const pngShot = await sendCDP(spaceId, "Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale },
    }, session, timeoutMs).catch(() => null);
    if (pngShot && typeof pngShot.data === "string" && pngShot.data.length > 0 && pngShot.data.length <= MAX_CAPTCHA_IMAGE_BASE64) {
      return {
        mimeType: "image/png",
        dataBase64: pngShot.data,
        width: box.width,
        height: box.height,
        fieldId: box.fieldId,
        canRefresh: box.canRefresh,
      };
    }
    const jpegShot = await sendCDP(spaceId, "Page.captureScreenshot", {
      format: "jpeg",
      quality: 82,
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 },
    }, session, timeoutMs).catch(() => null);
    if (jpegShot && typeof jpegShot.data === "string" && jpegShot.data.length > 0 && jpegShot.data.length <= MAX_CAPTCHA_IMAGE_BASE64) {
      return {
        mimeType: "image/jpeg",
        dataBase64: jpegShot.data,
        width: box.width,
        height: box.height,
        fieldId: box.fieldId,
        canRefresh: box.canRefresh,
      };
    }
    return null;
  }

  async function inspectFormDetailed(spaceId, session, timeoutMs, includeCaptchaImage = true) {
    let evaluation;
    try {
      evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
        expression: FORM_INSPECT_EXPRESSION,
        returnByValue: true,
        silent: true,
      }, session, timeoutMs);
    } catch {
      return { ok: false, form: null, reason: "eval_failed" };
    }
    if (!evaluation || evaluation.exceptionDetails) {
      return { ok: false, form: null, reason: "eval_failed" };
    }
    const payload = evaluation?.result?.value;
    const rawSnapshot = payload && typeof payload === "object" && "snapshot" in payload ? payload.snapshot : payload;
    const normalized = normalizeFormSnapshot(rawSnapshot);
    if (!normalized) return { ok: true, form: null };
    const captchaBox = payload && typeof payload === "object" && "captchaBox" in payload
      ? normalizeCaptchaBox(payload.captchaBox)
      : null;
    if (includeCaptchaImage && captchaBox && normalized.isAuthForm) {
      const captured = await captureCaptchaImage(spaceId, session, captchaBox, timeoutMs);
      if (captured) {
        normalized.captchaImage = captured;
      } else {
        normalized.hasOAuthOrCaptcha = true;
        normalized.requiresLiveScreen = true;
      }
    }
    return { ok: true, form: normalized };
  }

  async function inspectForm(spaceId, session, timeoutMs, includeCaptchaImage = true) {
    const res = await inspectFormDetailed(spaceId, session, timeoutMs, includeCaptchaImage);
    return res.ok ? res.form : null;
  }

  async function waitForCaptchaReady(spaceId, session, timeoutMs) {
    const deadline = Date.now() + CAPTCHA_REFRESH_SETTLE_MAX_MS;
    await new Promise((resolve) => setTimeout(resolve, CAPTCHA_REFRESH_SETTLE_INITIAL_MS));
    while (Date.now() < deadline) {
      const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
        expression: FORM_CAPTCHA_READY_EXPRESSION,
        returnByValue: true,
        silent: true,
      }, session, timeoutMs).catch(() => null);
      if (evaluation?.result?.value === true) return;
      await new Promise((resolve) => setTimeout(resolve, CAPTCHA_REFRESH_SETTLE_POLL_MS));
    }
  }

  async function executeRefreshCaptchaUnlocked(spaceId, targetId, session, signature, timeoutMs) {
    const globalObjectId = await resolveGlobalObjectId(spaceId, session, timeoutMs);
    if (!globalObjectId) {
      return { status: 200, body: { ok: false, form: null, reason: "refresh_captcha_failed" } };
    }
    let refreshResult = null;
    try {
      const refreshEval = await callFormFunction(
        spaceId,
        session,
        globalObjectId,
        FORM_REFRESH_CAPTCHA_FUNCTION,
        { signature },
        timeoutMs,
      );
      refreshResult = refreshEval?.result?.value;
    } finally {
      await releaseGlobalObjectId(spaceId, session, globalObjectId);
    }
    if (!refreshResult || !refreshResult.ok) {
      const [latestForm, latestUrl] = await Promise.all([
        inspectForm(spaceId, session, timeoutMs),
        readPageUrl(spaceId, session, timeoutMs),
      ]);
      const reason = refreshResult?.reason === "form_changed" ? "form_changed" : "refresh_unavailable";
      return {
        status: 200,
        body: {
          ok: false,
          form: latestForm,
          url: latestUrl,
          reason,
        },
      };
    }
    await waitForCaptchaReady(spaceId, session, timeoutMs);
    const [updatedForm, updatedUrl] = await Promise.all([
      inspectForm(spaceId, session, timeoutMs),
      readPageUrl(spaceId, session, timeoutMs),
    ]);
    const stream = streams.get(spaceId + ":" + targetId);
    if (stream) {
      void stream.sendState();
      void stream.capture();
    }
    const formChanged = !updatedForm || !updatedForm.isAuthForm || updatedForm.signature !== signature;
    if (formChanged) {
      return {
        status: 200,
        body: {
          ok: false,
          form: updatedForm,
          url: updatedUrl,
          reason: "form_changed",
        },
      };
    }
    return {
      status: 200,
      body: {
        ok: Boolean(updatedForm.captchaImage),
        form: updatedForm,
        url: updatedUrl,
        reason: updatedForm.captchaImage ? undefined : "refresh_captcha_failed",
      },
    };
  }

  async function readPageUrl(spaceId, session, timeoutMs) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: "String(location.href || '')",
      returnByValue: true,
      silent: true,
    }, session, timeoutMs).catch(() => null);
    return typeof evaluation?.result?.value === "string" ? evaluation.result.value : "";
  }

  async function readPageMeta(spaceId, session, timeoutMs) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: "JSON.stringify({ href: String(location.href || ''), title: String(document.title || '') })",
      returnByValue: true,
      silent: true,
    }, session, timeoutMs).catch(() => null);
    try {
      const parsed = JSON.parse(typeof evaluation?.result?.value === "string" ? evaluation.result.value : "{}");
      return {
        url: typeof parsed.href === "string" ? parsed.href : "",
        title: typeof parsed.title === "string" ? clipCodePoints(parsed.title, 120) : "",
      };
    } catch {
      return { url: "", title: "" };
    }
  }

  async function settleAfterFormSubmit(
    spaceId, targetId, session, initialUrl, signature, isDialogOpened, dialogOpenedPromise,
  ) {
    const key = spaceId + ":" + targetId;
    const deadline = Date.now() + FORM_SETTLE_MAX_MS;
    let updatedForm = null;
    let updatedUrl = "";
    for (;;) {
      if (isDialogOpened() || hasOpenDialog(key)) {
        return { dialogOpened: true, evalFailed: false, updatedForm: null, updatedUrl: updatedUrl || initialUrl };
      }
      let tickTimer = null;
      const tickResult = await Promise.race([
        new Promise((resolve) => {
          tickTimer = setTimeout(() => resolve("tick"), FORM_SETTLE_POLL_MS);
        }),
        dialogOpenedPromise.then(() => "dialog"),
      ]);
      if (tickTimer) clearTimeout(tickTimer);
      if (tickResult === "dialog" || isDialogOpened() || hasOpenDialog(key)) {
        return { dialogOpened: true, evalFailed: false, updatedForm: null, updatedUrl: updatedUrl || initialUrl };
      }
      const pollTimeout = Math.min(PEEK_CDP_TIMEOUT_MS, Math.max(800, deadline - Date.now()));
      const pollRace = await Promise.race([
        Promise.all([
          inspectFormDetailed(spaceId, session, pollTimeout, false),
          readPageUrl(spaceId, session, pollTimeout),
        ]).then(([formRes, currentUrl]) => ({ kind: "eval", formRes, currentUrl })),
        dialogOpenedPromise.then(() => ({ kind: "dialog", formRes: null, currentUrl: "" })),
      ]);
      if (pollRace.kind === "dialog" || isDialogOpened() || hasOpenDialog(key)) {
        return { dialogOpened: true, evalFailed: false, updatedForm: null, updatedUrl: updatedUrl || initialUrl };
      }
      const { formRes, currentUrl } = pollRace;
      if (!formRes.ok) {
        if (currentUrl) updatedUrl = currentUrl;
        // Never treat a failed/timed-out Runtime.evaluate as formTransitioned.
        if (Date.now() >= deadline) {
          return { dialogOpened: false, evalFailed: true, updatedForm: null, updatedUrl: updatedUrl || initialUrl };
        }
        continue;
      }
      updatedForm = formRes.form;
      updatedUrl = currentUrl;
      const urlChanged = Boolean(updatedUrl && initialUrl && updatedUrl !== initialUrl);
      const formTransitioned = !updatedForm || !updatedForm.isAuthForm || updatedForm.signature !== signature;
      if (urlChanged || formTransitioned || Date.now() >= deadline) {
        if (updatedForm && updatedForm.isAuthForm) {
          const withImageRes = await inspectFormDetailed(spaceId, session, PEEK_CDP_TIMEOUT_MS, true);
          if (isDialogOpened() || hasOpenDialog(key)) {
            return { dialogOpened: true, evalFailed: false, updatedForm: null, updatedUrl: updatedUrl || initialUrl };
          }
          if (withImageRes.ok && withImageRes.form) updatedForm = withImageRes.form;
        }
        return { dialogOpened: false, evalFailed: false, updatedForm, updatedUrl };
      }
    }
  }

  async function executeFormSubmitUnlocked(spaceId, targetId, session, signature, values, submit, timeoutMs) {
    const key = spaceId + ":" + targetId;
    if (hasOpenDialog(key)) {
      return {
        status: 200,
        body: { ok: false, submitted: false, form: null, url: "", reason: "dialog_open" },
      };
    }
    const [currentFormRes, initialUrl] = await Promise.all([
      inspectFormDetailed(spaceId, session, timeoutMs, false),
      readPageUrl(spaceId, session, timeoutMs),
    ]);
    if (hasOpenDialog(key)) {
      return {
        status: 200,
        body: { ok: false, submitted: false, form: null, url: initialUrl, reason: "dialog_open" },
      };
    }
    if (!currentFormRes.ok) {
      return {
        status: 200,
        body: { ok: false, submitted: false, form: null, url: initialUrl, reason: "page_busy" },
      };
    }
    const currentForm = currentFormRes.form;
    if (!currentForm) {
      return {
        status: 200,
        body: { ok: false, submitted: false, reason: "form_changed", form: null, url: initialUrl },
      };
    }
    if (!currentForm.isAuthForm || currentForm.fields.length === 0) {
      const reason = currentForm.signature === signature ? "not_auth_form" : "form_changed";
      const fullForm = currentForm.isAuthForm
        ? (await inspectForm(spaceId, session, timeoutMs, true)) ?? currentForm
        : currentForm;
      return {
        status: 200,
        body: { ok: false, submitted: false, reason, form: fullForm, url: initialUrl },
      };
    }
    if (currentForm.requiresLiveScreen === true) {
      return {
        status: 200,
        body: {
          ok: false,
          submitted: false,
          form: currentForm,
          url: initialUrl,
          reason: "requires_live_screen",
        },
      };
    }
    if (currentForm.signature !== signature) {
      const fullForm = (await inspectForm(spaceId, session, timeoutMs, true)) ?? currentForm;
      return {
        status: 200,
        body: { ok: false, submitted: false, reason: "form_changed", form: fullForm, url: initialUrl },
      };
    }

    const nonEmptyValues = values.filter((entry) => entry.value.length > 0);
    const needsFunctionCall = nonEmptyValues.length > 0 || submit;
    const globalObjectId = needsFunctionCall ? await resolveGlobalObjectId(spaceId, session, timeoutMs) : null;
    if (needsFunctionCall && !globalObjectId) {
      return {
        status: 200,
        body: { ok: false, submitted: false, reason: "form_submit_failed", form: currentForm, url: initialUrl },
      };
    }

    let lastFilledId = null;
    let didSubmit = false;
    let dialogOpened = false;
    let resolveDialogOpened = null;
    const dialogOpenedPromise = new Promise((resolve) => {
      resolveDialogOpened = resolve;
    });
    let dialogHandler = null;
    let globalReleased = false;
    const releaseGlobal = async () => {
      if (globalReleased || !globalObjectId) return;
      globalReleased = true;
      if (dialogOpened || hasOpenDialog(key)) {
        // Avoid blocking on Runtime.releaseObject while a JS dialog pauses the renderer.
        void releaseGlobalObjectId(spaceId, session, globalObjectId);
      } else {
        await releaseGlobalObjectId(spaceId, session, globalObjectId);
      }
    };

    try {
      if (submit) {
        if (hasOpenDialog(key)) {
          return {
            status: 200,
            body: { ok: false, submitted: false, form: null, url: initialUrl, reason: "dialog_open" },
          };
        }
        dialogHandler = (msg) => {
          if (!msg || msg.sessionId !== session) return;
          if (msg.method === "Page.javascriptDialogOpening") {
            const dialog = normalizeDialogParams(msg.params);
            openDialogs.set(key, dialog);
            const liveStream = streams.get(key);
            if (liveStream) {
              liveStream.dialog = dialog;
              void liveStream.sendState?.();
            }
            dialogOpened = true;
            if (resolveDialogOpened) {
              const done = resolveDialogOpened;
              resolveDialogOpened = null;
              done("dialog_open");
            }
          } else if (msg.method === "Page.javascriptDialogClosed") {
            openDialogs.delete(key);
            const liveStream = streams.get(key);
            if (liveStream && liveStream.dialog) {
              liveStream.dialog = null;
              void liveStream.sendState?.();
            }
          }
        };
        eventHandlers.add(dialogHandler);
        const existingStream = streams.get(key);
        const streamAlreadyEnabled = Boolean(
          existingStream && existingStream.sessionId === session && !existingStream.stopping,
        );
        if (!streamAlreadyEnabled) {
          await sendCDP(spaceId, "Page.enable", {}, session, DIALOG_ENABLE_TIMEOUT_MS).catch(() => {});
        }
        if (dialogOpened || hasOpenDialog(key)) {
          return {
            status: 200,
            body: { ok: false, submitted: false, form: null, url: initialUrl, reason: "dialog_open" },
          };
        }
      }

      if (nonEmptyValues.length > 0) {
        const fillCallPromise = callFormFunction(
          spaceId,
          session,
          globalObjectId,
          FORM_FILL_BATCH_FUNCTION,
          { signature, values: nonEmptyValues, blurAfterFill: submit },
          timeoutMs,
        ).then(
          (value) => ({ kind: "eval", value }),
          (err) => ({ kind: "error", err }),
        );
        const fillRace = submit
          ? await Promise.race([
              fillCallPromise,
              dialogOpenedPromise.then(() => ({ kind: "dialog", value: null })),
            ])
          : await fillCallPromise;
        if (fillRace.kind === "dialog" || dialogOpened || hasOpenDialog(key)) {
          return {
            status: 200,
            body: { ok: false, submitted: false, form: null, url: initialUrl, reason: "dialog_open" },
          };
        }
        if (fillRace.kind === "error") {
          throw fillRace.err;
        }
        const fillResult = fillRace.value?.result?.value;
        if (!fillResult || !fillResult.ok) {
          const [latestForm, latestUrl] = await Promise.all([
            inspectForm(spaceId, session, timeoutMs, true),
            readPageUrl(spaceId, session, timeoutMs),
          ]);
          return {
            status: 200,
            body: { ok: false, submitted: false, reason: "form_changed", form: latestForm, url: latestUrl },
          };
        }
        lastFilledId = typeof fillResult.lastFilledId === "string" ? fillResult.lastFilledId : null;
        const fallbackIds = Array.isArray(fillResult.fallbackIds) ? fillResult.fallbackIds : [];
        for (const fallbackId of fallbackIds) {
          const entry = nonEmptyValues.find((candidate) => candidate.id === fallbackId);
          if (!entry) continue;
          const focusEval = await callFormFunction(
            spaceId,
            session,
            globalObjectId,
            FORM_FALLBACK_FOCUS_FUNCTION,
            { signature, id: fallbackId },
            timeoutMs,
          );
          if (dialogOpened || hasOpenDialog(key)) {
            return {
              status: 200,
              body: { ok: false, submitted: false, form: null, url: initialUrl, reason: "dialog_open" },
            };
          }
          const focusResult = focusEval?.result?.value;
          if (!focusResult || !focusResult.ok) {
            const [latestForm, latestUrl] = await Promise.all([
              inspectForm(spaceId, session, timeoutMs, true),
              readPageUrl(spaceId, session, timeoutMs),
            ]);
            return {
              status: 200,
              body: { ok: false, submitted: false, reason: "form_changed", form: latestForm, url: latestUrl },
            };
          }
          if (focusResult.ready === true) {
            await sendCDP(spaceId, "Input.insertText", { text: entry.value }, session, timeoutMs);
          }
        }
      }

      if (submit) {
        if (dialogOpened || hasOpenDialog(key)) {
          return {
            status: 200,
            body: { ok: false, submitted: false, form: null, url: initialUrl, reason: "dialog_open" },
          };
        }
        if (nonEmptyValues.length > 0) {
          // Give reactive frameworks a short tick to flush validation and enable submit controls.
          let postFillTimer = null;
          await Promise.race([
            new Promise((resolve) => {
              postFillTimer = setTimeout(resolve, FORM_POST_FILL_SETTLE_MS);
            }),
            dialogOpenedPromise,
          ]);
          if (postFillTimer) clearTimeout(postFillTimer);
          if (dialogOpened || hasOpenDialog(key)) {
            return {
              status: 200,
              body: { ok: false, submitted: false, form: null, url: initialUrl, reason: "dialog_open" },
            };
          }
        }
        let submitNavigated = false;
        const submitCallPromise = callFormFunction(
          spaceId,
          session,
          globalObjectId,
          FORM_SUBMIT_FUNCTION,
          { signature, lastFieldId: lastFilledId },
          timeoutMs,
        ).then(
          (value) => ({ kind: "eval", value }),
          () => ({ kind: "error", value: null }),
        );
        const submitRace = await Promise.race([
          submitCallPromise,
          dialogOpenedPromise.then(() => ({ kind: "dialog", value: null })),
        ]);
        if (submitRace.kind === "dialog" || dialogOpened || hasOpenDialog(key)) {
          return {
            status: 200,
            body: { ok: false, submitted: true, form: null, url: initialUrl, reason: "dialog_open" },
          };
        }
        if (submitRace.kind === "error") {
          submitNavigated = true;
        }
        const submitResult = submitRace.value?.result?.value;
        if (!submitNavigated && submitResult && submitResult.reason === "form_changed") {
          const [latestForm, latestUrl] = await Promise.all([
            inspectForm(spaceId, session, timeoutMs, true),
            readPageUrl(spaceId, session, timeoutMs),
          ]);
          return {
            status: 200,
            body: { ok: false, submitted: false, reason: "form_changed", form: latestForm, url: latestUrl },
          };
        }
        if (submitNavigated || (submitResult && submitResult.submitted)) {
          didSubmit = true;
        } else if (submitResult && submitResult.method === "enter") {
          const enterKey = {
            key: "Enter", code: "Enter", text: "\r",
            windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
          };
          const enterPromise = (async () => {
            await sendCDP(spaceId, "Input.dispatchKeyEvent", { type: "keyDown", ...enterKey }, session, timeoutMs);
            await sendCDP(spaceId, "Input.dispatchKeyEvent", { type: "keyUp", ...enterKey }, session, timeoutMs);
            return { kind: "done" };
          })().catch((err) => ({ kind: "error", err }));
          const enterRace = await Promise.race([
            enterPromise,
            dialogOpenedPromise.then(() => ({ kind: "dialog" })),
          ]);
          if (enterRace.kind === "dialog" || dialogOpened || hasOpenDialog(key)) {
            return {
              status: 200,
              body: { ok: false, submitted: true, form: null, url: initialUrl, reason: "dialog_open" },
            };
          }
          if (enterRace.kind === "error") {
            throw enterRace.err;
          }
          didSubmit = true;
        }
      }

      await releaseGlobal();

      let settled;
      if (submit) {
        settled = await settleAfterFormSubmit(
          spaceId, targetId, session, initialUrl, signature, () => dialogOpened, dialogOpenedPromise,
        );
      } else {
        const [formRes, currentUrl] = await Promise.all([
          inspectFormDetailed(spaceId, session, timeoutMs, true),
          readPageUrl(spaceId, session, timeoutMs),
        ]);
        settled = {
          dialogOpened: hasOpenDialog(key),
          evalFailed: !formRes.ok,
          updatedForm: formRes.ok ? formRes.form : null,
          updatedUrl: currentUrl,
        };
      }
      if (settled.dialogOpened) {
        return {
          status: 200,
          body: {
            ok: false,
            submitted: didSubmit,
            form: null,
            url: settled.updatedUrl || initialUrl,
            reason: "dialog_open",
          },
        };
      }
      if (settled.evalFailed) {
        return {
          status: 200,
          body: {
            ok: false,
            submitted: didSubmit,
            form: null,
            url: settled.updatedUrl || initialUrl,
            reason: "page_busy",
          },
        };
      }
      const stream = streams.get(key);
      if (stream) {
        void stream.sendState();
        void stream.capture();
      }
      return {
        status: 200,
        body: { ok: true, submitted: didSubmit, form: settled.updatedForm, url: settled.updatedUrl },
      };
    } finally {
      if (dialogHandler) {
        eventHandlers.delete(dialogHandler);
      }
      await releaseGlobal();
    }
  }
`;

export const formRoutes = String.raw`
      if (method === "POST" && pathname === "/form/inspect") {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "invalid form inspect" });
          return;
        }
        const spaceId = parseSpaceId(body.spaceId);
        const hasTargetId = body.targetId !== undefined;
        const targetId = hasTargetId ? parseTargetId(body.targetId) : null;
        if (spaceId === null || (hasTargetId && !targetId)) {
          sendJson(res, 400, { error: "invalid form inspect" });
          return;
        }
        const outcome = await withSpace(spaceId, async () => {
          if (hasTargetId) {
            const key = spaceId + ":" + targetId;
            if (streams.get(key)?.dialog) {
              return { status: 200, body: { form: null, targetId, url: "", title: "" } };
            }
            const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId, PEEK_CDP_TIMEOUT_MS);
            if (!sessionInfo) return { status: 404, body: { error: "target_not_in_space" } };
            try {
              if (openDialogs.has(key)) {
                const alive = await probeJsThreadAlive(spaceId, sessionInfo.sessionId);
                if (!alive) {
                  return { status: 200, body: { form: null, targetId, url: "", title: "" } };
                }
                openDialogs.delete(key);
              }
              const [form, meta] = await Promise.all([
                inspectForm(spaceId, sessionInfo.sessionId, PEEK_CDP_TIMEOUT_MS),
                readPageMeta(spaceId, sessionInfo.sessionId, PEEK_CDP_TIMEOUT_MS),
              ]);
              return { status: 200, body: { form, targetId, url: meta.url, title: meta.title } };
            } finally {
              await detachEphemeralSession(spaceId, sessionInfo);
            }
          }
          const space = await findSpace(spaceId);
          if (!space) return { status: 404, body: { error: "space_not_found" } };
          const ownership = typeof space.ownership === "string" ? space.ownership : "";
          if (ownership !== "agentDelegatedToUser" && ownership !== "agent") {
            return { status: 200, body: { form: null, targetId: null } };
          }
          const isWaitingPeek = ownership === "agentDelegatedToUser";
          const timeoutMs = PEEK_CDP_TIMEOUT_MS;
          let tookOver = false;
          let sessionInfo = null;
          let activeTab = null;
          if (isWaitingPeek) {
            peekingSpaces.add(spaceId);
          }
          try {
            if (isWaitingPeek) {
              const takeResult = await withEgoCursor(spaceId, () => ego.takeOverTaskSpace(spaceId));
              if (ownershipCode(takeResult)) {
                return { status: 200, body: { form: null, targetId: null } };
              }
              tookOver = true;
            }
            const tabs = await withEgoCursor(spaceId, async () => {
              await ego.useTaskSpace(spaceId);
              return normalizeTabs(await ego.listTabs());
            });
            activeTab = tabs.find((tab) => tab.active) || tabs[0] || null;
            if (!activeTab) {
              return { status: 200, body: { form: null, targetId: null, url: "", title: "" } };
            }
            const key = spaceId + ":" + activeTab.targetId;
            const existingStream = streams.get(key);
            if (existingStream?.dialog) {
              return {
                status: 200,
                body: { form: null, targetId: activeTab.targetId, url: "", title: "" },
              };
            }
            if (existingStream && existingStream.sessionId) {
              sessionInfo = { sessionId: existingStream.sessionId, ephemeral: false };
            } else {
              const attached = await sendCDP(spaceId, "Target.attachToTarget", {
                targetId: activeTab.targetId,
                flatten: true,
              }, undefined, CONTROL_CDP_TIMEOUT_MS);
              const attachedId = attached && attached.sessionId ? String(attached.sessionId) : null;
              sessionInfo = attachedId ? { sessionId: attachedId, ephemeral: true } : null;
            }
            if (!sessionInfo) {
              return {
                status: 200,
                body: {
                  form: null,
                  targetId: activeTab.targetId,
                  url: activeTab.url,
                  title: clipCodePoints(activeTab.title || "", 120),
                },
              };
            }
            if (openDialogs.has(key)) {
              const alive = await probeJsThreadAlive(spaceId, sessionInfo.sessionId);
              if (!alive) {
                return {
                  status: 200,
                  body: { form: null, targetId: activeTab.targetId, url: "", title: "" },
                };
              }
              openDialogs.delete(key);
            }
            const [form, meta] = await Promise.all([
              inspectForm(spaceId, sessionInfo.sessionId, timeoutMs),
              readPageMeta(spaceId, sessionInfo.sessionId, timeoutMs),
            ]);
            return {
              status: 200,
              body: {
                form,
                targetId: activeTab.targetId,
                url: meta.url || activeTab.url,
                title: clipCodePoints(meta.title || activeTab.title || "", 120),
              },
            };
          } catch {
            return {
              status: 200,
              body: { form: null, targetId: activeTab ? activeTab.targetId : null },
            };
          } finally {
            await detachEphemeralSession(spaceId, sessionInfo);
            if (tookOver) {
              await restoreWaitingOwnershipUnlocked(spaceId);
            }
            peekingSpaces.delete(spaceId);
          }
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      if (method === "POST" && pathname === "/form/submit") {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "invalid form submit" });
          return;
        }
        const spaceId = parseSpaceId(body.spaceId);
        const targetId = parseTargetId(body.targetId);
        const signature = typeof body.signature === "string" ? body.signature.trim() : "";
        const submit = body.submit !== false;
        const mode = body.mode === undefined ? "controlled" : String(body.mode);
        const rawValues = Array.isArray(body.values) ? body.values : null;
        if (spaceId === null || !targetId || !signature || !rawValues || rawValues.length > 6
            || (mode !== "controlled" && mode !== "inline")) {
          sendJson(res, 400, { error: "invalid form submit" });
          return;
        }
        const values = [];
        for (const item of rawValues) {
          if (!item || typeof item !== "object" || typeof item.id !== "string"
              || typeof item.value !== "string" || item.value.length > 1000) {
            sendJson(res, 400, { error: "invalid form values" });
            return;
          }
          values.push({ id: item.id, value: item.value });
        }
        const outcome = await withSpace(spaceId, async () => {
          if (mode === "inline") {
            const space = await findSpace(spaceId);
            if (!space) {
              return {
                status: 200,
                body: { ok: false, submitted: false, completed: false, reason: "space_not_found", form: null, url: "" },
              };
            }
            const ownership = typeof space.ownership === "string" ? space.ownership : "";
            if (ownership !== "agentDelegatedToUser") {
              return {
                status: 200,
                body: { ok: false, submitted: false, completed: false, reason: "space_not_waiting", form: null, url: "" },
              };
            }
            let tookOver = false;
            let completed = false;
            let sessionInfo = null;
            let enteredVerifiedTarget = false;
            const targetKey = spaceId + ":" + targetId;
            peekingSpaces.add(spaceId);
            try {
              const takeResult = await withEgoCursor(spaceId, () => ego.takeOverTaskSpace(spaceId));
              if (ownershipCode(takeResult)) {
                return {
                  status: 200,
                  body: { ok: false, submitted: false, completed: false, reason: "takeover_failed", form: null, url: "" },
                };
              }
              tookOver = true;
              sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId, PEEK_CDP_TIMEOUT_MS);
              if (!sessionInfo) {
                return { status: 404, body: { error: "target_not_in_space" } };
              }
              enterVerifiedTarget(targetKey);
              enteredVerifiedTarget = true;
              const result = await executeFormSubmitUnlocked(
                spaceId, targetId, sessionInfo.sessionId, signature, values, submit, PEEK_CDP_TIMEOUT_MS,
              );
              const blockedReason = result.status === 200 && (
                result.body.reason === "dialog_open"
                || result.body.reason === "page_busy"
                || result.body.reason === "requires_live_screen"
              );
              if (result.status === 200 && result.body.ok && !blockedReason) {
                completed = Boolean(result.body.submitted) && isInlineSubmitCompleted(result.body.form);
                return { status: 200, body: { ...result.body, completed } };
              }
              return {
                status: result.status,
                body: result.status === 200 ? { ...result.body, completed: false } : result.body,
              };
            } catch {
              // Never surface raw errors that might carry sensitive context.
              return {
                status: 200,
                body: { ok: false, submitted: false, completed: false, reason: "form_submit_failed", form: null, url: "" },
              };
            } finally {
              if (enteredVerifiedTarget) leaveVerifiedTarget(targetKey);
              await detachEphemeralSession(spaceId, sessionInfo);
              if (tookOver && !completed) {
                await restoreWaitingOwnershipUnlocked(spaceId);
              }
              peekingSpaces.delete(spaceId);
            }
          }

          const targetKey = spaceId + ":" + targetId;
          const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId, PEEK_CDP_TIMEOUT_MS);
          if (!sessionInfo) return { status: 404, body: { error: "target_not_in_space" } };
          enterVerifiedTarget(targetKey);
          try {
            return await executeFormSubmitUnlocked(
              spaceId, targetId, sessionInfo.sessionId, signature, values, submit, PEEK_CDP_TIMEOUT_MS,
            );
          } catch {
            // Never surface raw errors that might carry sensitive context.
            return {
              status: 200,
              body: { ok: false, submitted: false, reason: "form_submit_failed", form: null, url: "" },
            };
          } finally {
            leaveVerifiedTarget(targetKey);
            await detachEphemeralSession(spaceId, sessionInfo);
          }
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      if (method === "POST" && pathname === "/form/refresh-captcha") {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "invalid captcha refresh" });
          return;
        }
        const spaceId = parseSpaceId(body.spaceId);
        const targetId = parseTargetId(body.targetId);
        const signature = typeof body.signature === "string" ? body.signature.trim() : "";
        const mode = body.mode === undefined ? "controlled" : String(body.mode);
        if (spaceId === null || !targetId || !signature || (mode !== "controlled" && mode !== "inline")) {
          sendJson(res, 400, { error: "invalid captcha refresh" });
          return;
        }
        const outcome = await withSpace(spaceId, async () => {
          if (mode === "inline") {
            const space = await findSpace(spaceId);
            if (!space) {
              return { status: 200, body: { ok: false, form: null, reason: "space_not_found" } };
            }
            const ownership = typeof space.ownership === "string" ? space.ownership : "";
            if (ownership !== "agentDelegatedToUser") {
              return { status: 200, body: { ok: false, form: null, reason: "space_not_waiting" } };
            }
            let tookOver = false;
            let sessionInfo = null;
            peekingSpaces.add(spaceId);
            try {
              const takeResult = await withEgoCursor(spaceId, () => ego.takeOverTaskSpace(spaceId));
              if (ownershipCode(takeResult)) {
                return { status: 200, body: { ok: false, form: null, reason: "takeover_failed" } };
              }
              tookOver = true;
              sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId, PEEK_CDP_TIMEOUT_MS);
              if (!sessionInfo) {
                return { status: 404, body: { error: "target_not_in_space" } };
              }
              return await executeRefreshCaptchaUnlocked(
                spaceId, targetId, sessionInfo.sessionId, signature, PEEK_CDP_TIMEOUT_MS,
              );
            } catch {
              return { status: 200, body: { ok: false, form: null, reason: "refresh_captcha_failed" } };
            } finally {
              await detachEphemeralSession(spaceId, sessionInfo);
              if (tookOver) {
                await restoreWaitingOwnershipUnlocked(spaceId);
              }
              peekingSpaces.delete(spaceId);
            }
          }
          const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
          if (!sessionInfo) return { status: 404, body: { error: "target_not_in_space" } };
          try {
            return await executeRefreshCaptchaUnlocked(spaceId, targetId, sessionInfo.sessionId, signature);
          } catch {
            return { status: 200, body: { ok: false, form: null, reason: "refresh_captcha_failed" } };
          } finally {
            await detachEphemeralSession(spaceId, sessionInfo);
          }
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
`;
