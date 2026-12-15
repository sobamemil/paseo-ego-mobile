// Embedded in the worker by buildWorkerScript. Runs inside ego-browser nodejs.
// Security invariant: inspectForm never returns field values, cookies, tokens,
// or raw HTML. Submit paths never log values, URLs, or payloads.

import {
  formFallbackFocusBody,
  formFillBatchBody,
  formInspectBody,
  formSubmitBody,
  pageFormCore,
} from "./worker-form-page";

export const formHelpersSource = String.raw`
  const FORM_PAGE_CORE = ${JSON.stringify(pageFormCore)};
  const FORM_INSPECT_EXPRESSION = "(() => {" + FORM_PAGE_CORE + ${JSON.stringify(formInspectBody)} + "})()";
  const FORM_FILL_BATCH_PREFIX = "((payload) => {" + FORM_PAGE_CORE + ${JSON.stringify(formFillBatchBody)} + "})";
  const FORM_FALLBACK_FOCUS_PREFIX = "((payload) => {" + FORM_PAGE_CORE + ${JSON.stringify(formFallbackFocusBody)} + "})";
  const FORM_SUBMIT_PREFIX = "((payload) => {" + FORM_PAGE_CORE + ${JSON.stringify(formSubmitBody)} + "})";
  const FORM_FIELD_KINDS = ["username", "email", "password", "otp", "text"];
  const FORM_SETTLE_POLL_MS = 150;
  const FORM_SETTLE_MAX_MS = 1800;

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
      if (!id || !label) continue;
      const normalized = {
        id,
        kind,
        label,
        placeholder: typeof item.placeholder === "string" && item.placeholder ? clipCodePoints(item.placeholder, 60) : null,
        autocomplete: typeof item.autocomplete === "string" && item.autocomplete ? clipCodePoints(item.autocomplete, 48) : null,
        hasValue: item.hasValue === true,
      };
      if (item.inputMode === "numeric" || item.inputMode === "text") {
        normalized.inputMode = item.inputMode;
      }
      fields.push(normalized);
    }
    if (fields.length === 0) return null;
    return {
      signature: clipCodePoints(raw.signature, 128),
      isAuthForm: raw.isAuthForm === true,
      fields,
      submitLabel: typeof raw.submitLabel === "string" && raw.submitLabel ? clipCodePoints(raw.submitLabel, 32) : null,
      hasOAuthOrCaptcha: raw.hasOAuthOrCaptcha === true,
    };
  }

  async function inspectForm(spaceId, session) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: FORM_INSPECT_EXPRESSION,
      returnByValue: true,
      silent: true,
    }, session).catch(() => null);
    return normalizeFormSnapshot(evaluation?.result?.value);
  }

  async function readPageUrl(spaceId, session) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: "String(location.href || '')",
      returnByValue: true,
      silent: true,
    }, session).catch(() => null);
    return typeof evaluation?.result?.value === "string" ? evaluation.result.value : "";
  }

  async function settleAfterFormSubmit(spaceId, session, initialUrl, signature) {
    const deadline = Date.now() + FORM_SETTLE_MAX_MS;
    let updatedForm = null;
    let updatedUrl = "";
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, FORM_SETTLE_POLL_MS));
      const [form, currentUrl] = await Promise.all([
        inspectForm(spaceId, session),
        readPageUrl(spaceId, session),
      ]);
      updatedForm = form;
      updatedUrl = currentUrl;
      const urlChanged = Boolean(updatedUrl && initialUrl && updatedUrl !== initialUrl);
      const formTransitioned = !updatedForm || !updatedForm.isAuthForm || updatedForm.signature !== signature;
      if (urlChanged || formTransitioned || Date.now() >= deadline) {
        return { updatedForm, updatedUrl };
      }
    }
  }
`;

export const formRoutes = String.raw`
      if (method === "POST" && pathname === "/form/inspect") {
        let body;
        try { body = await readBody(req); } catch { sendJson(res, 400, { error: "invalid_json" }); return; }
        const spaceId = parseSpaceId(body.spaceId);
        const targetId = parseTargetId(body.targetId);
        if (spaceId === null || !targetId) {
          sendJson(res, 400, { error: "invalid form inspect" });
          return;
        }
        const outcome = await withSpace(spaceId, async () => {
          const session = await resolveTargetSessionUnlocked(spaceId, targetId);
          if (!session) return { status: 404, body: { error: "target_not_in_space" } };
          const form = await inspectForm(spaceId, session);
          return { status: 200, body: { form } };
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      if (method === "POST" && pathname === "/form/submit") {
        let body;
        try { body = await readBody(req); } catch { sendJson(res, 400, { error: "invalid_json" }); return; }
        const spaceId = parseSpaceId(body.spaceId);
        const targetId = parseTargetId(body.targetId);
        const signature = typeof body.signature === "string" ? body.signature.trim() : "";
        const submit = body.submit !== false;
        const rawValues = Array.isArray(body.values) ? body.values : null;
        if (spaceId === null || !targetId || !signature || !rawValues || rawValues.length > 6) {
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
          const session = await resolveTargetSessionUnlocked(spaceId, targetId);
          if (!session) return { status: 404, body: { error: "target_not_in_space" } };
          try {
            const [currentForm, initialUrl] = await Promise.all([
              inspectForm(spaceId, session),
              readPageUrl(spaceId, session),
            ]);
            if (!currentForm) {
              return {
                status: 200,
                body: { ok: false, submitted: false, reason: "form_changed", form: null, url: initialUrl },
              };
            }
            if (!currentForm.isAuthForm) {
              const reason = currentForm.signature === signature ? "not_auth_form" : "form_changed";
              return {
                status: 200,
                body: { ok: false, submitted: false, reason, form: currentForm, url: initialUrl },
              };
            }
            if (currentForm.signature !== signature) {
              return {
                status: 200,
                body: { ok: false, submitted: false, reason: "form_changed", form: currentForm, url: initialUrl },
              };
            }

            const nonEmptyValues = values.filter((entry) => entry.value.length > 0);
            let lastFilledId = null;
            if (nonEmptyValues.length > 0) {
              const fillEval = await sendCDP(spaceId, "Runtime.evaluate", {
                expression: FORM_FILL_BATCH_PREFIX + "(" + JSON.stringify({ signature, values: nonEmptyValues }) + ")",
                returnByValue: true,
                silent: true,
              }, session);
              const fillResult = fillEval?.result?.value;
              if (!fillResult || !fillResult.ok) {
                const [latestForm, latestUrl] = await Promise.all([
                  inspectForm(spaceId, session),
                  readPageUrl(spaceId, session),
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
                const focusEval = await sendCDP(spaceId, "Runtime.evaluate", {
                  expression: FORM_FALLBACK_FOCUS_PREFIX + "(" + JSON.stringify({ signature, id: fallbackId }) + ")",
                  returnByValue: true,
                  silent: true,
                }, session);
                const focusResult = focusEval?.result?.value;
                if (!focusResult || !focusResult.ok) {
                  const [latestForm, latestUrl] = await Promise.all([
                    inspectForm(spaceId, session),
                    readPageUrl(spaceId, session),
                  ]);
                  return {
                    status: 200,
                    body: { ok: false, submitted: false, reason: "form_changed", form: latestForm, url: latestUrl },
                  };
                }
                if (focusResult.ready === true) {
                  await sendCDP(spaceId, "Input.insertText", { text: entry.value }, session);
                }
              }
            }

            let didSubmit = false;
            if (submit) {
              let submitNavigated = false;
              const submitEval = await sendCDP(spaceId, "Runtime.evaluate", {
                expression: FORM_SUBMIT_PREFIX + "(" + JSON.stringify({ signature, lastFieldId: lastFilledId }) + ")",
                returnByValue: true,
                silent: true,
              }, session).catch(() => {
                submitNavigated = true;
                return null;
              });
              const submitResult = submitEval?.result?.value;
              if (!submitNavigated && submitResult && submitResult.reason === "form_changed") {
                const [latestForm, latestUrl] = await Promise.all([
                  inspectForm(spaceId, session),
                  readPageUrl(spaceId, session),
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
                await sendCDP(spaceId, "Input.dispatchKeyEvent", { type: "keyDown", ...enterKey }, session);
                await sendCDP(spaceId, "Input.dispatchKeyEvent", { type: "keyUp", ...enterKey }, session);
                didSubmit = true;
              }
            }

            const settled = submit
              ? await settleAfterFormSubmit(spaceId, session, initialUrl, signature)
              : {
                updatedForm: await inspectForm(spaceId, session),
                updatedUrl: await readPageUrl(spaceId, session),
              };
            const stream = streams.get(spaceId + ":" + targetId);
            if (stream) {
              void stream.sendState();
              void stream.capture();
            }
            return {
              status: 200,
              body: { ok: true, submitted: didSubmit, form: settled.updatedForm, url: settled.updatedUrl },
            };
          } catch {
            // Never surface raw errors that might carry sensitive context.
            return {
              status: 200,
              body: { ok: false, submitted: false, reason: "form_submit_failed", form: null, url: "" },
            };
          }
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
`;
