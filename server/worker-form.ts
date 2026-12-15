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
  const FORM_FILL_BATCH_FUNCTION = "function(payload) {" + FORM_PAGE_CORE + ${JSON.stringify(formFillBatchBody)} + "}";
  const FORM_FALLBACK_FOCUS_FUNCTION = "function(payload) {" + FORM_PAGE_CORE + ${JSON.stringify(formFallbackFocusBody)} + "}";
  const FORM_SUBMIT_FUNCTION = "function(payload) {" + FORM_PAGE_CORE + ${JSON.stringify(formSubmitBody)} + "}";
  const FORM_FIELD_KINDS = ["username", "email", "password", "otp", "text"];
  const FORM_SETTLE_POLL_MS = 150;
  const FORM_SETTLE_MAX_MS = 1800;
  const PEEK_CDP_TIMEOUT_MS = 4000;

  async function resolveGlobalObjectId(spaceId, session) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: "globalThis",
      returnByValue: false,
      silent: true,
    }, session).catch(() => null);
    const objectId = evaluation?.result?.objectId;
    return typeof objectId === "string" && objectId ? objectId : null;
  }

  async function releaseGlobalObjectId(spaceId, session, objectId) {
    if (!objectId) return;
    await sendCDP(spaceId, "Runtime.releaseObject", { objectId }, session, PEEK_CDP_TIMEOUT_MS).catch(() => {});
  }

  async function callFormFunction(spaceId, session, objectId, functionDeclaration, payload) {
    return sendCDP(spaceId, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration,
      arguments: [{ value: payload }],
      returnByValue: true,
      silent: true,
    }, session);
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
    return {
      signature: clipCodePoints(raw.signature, 128),
      isAuthForm,
      fields,
      submitLabel: typeof raw.submitLabel === "string" && raw.submitLabel ? clipCodePoints(raw.submitLabel, 32) : null,
      hasOAuthOrCaptcha,
    };
  }

  function isInlineSubmitCompleted(form) {
    return !form || (!form.isAuthForm && !form.hasOAuthOrCaptcha);
  }

  async function restoreWaitingOwnershipUnlocked(spaceId) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const restored = await ego.handOffTaskSpace(spaceId);
        if (!ownershipCode(restored)) return true;
      } catch {}
    }
    return false;
  }

  async function detachEphemeralSession(spaceId, sessionInfo) {
    if (!sessionInfo || !sessionInfo.ephemeral || !sessionInfo.sessionId) return;
    await sendCDP(
      spaceId,
      "Target.detachFromTarget",
      { sessionId: sessionInfo.sessionId },
      undefined,
      PEEK_CDP_TIMEOUT_MS,
    ).catch(() => {});
  }

  async function inspectForm(spaceId, session, timeoutMs) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: FORM_INSPECT_EXPRESSION,
      returnByValue: true,
      silent: true,
    }, session, timeoutMs).catch(() => null);
    return normalizeFormSnapshot(evaluation?.result?.value);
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

  async function executeFormSubmitUnlocked(spaceId, targetId, session, signature, values, submit) {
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
    if (!currentForm.isAuthForm || currentForm.fields.length === 0) {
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
    const needsFunctionCall = nonEmptyValues.length > 0 || submit;
    const globalObjectId = needsFunctionCall ? await resolveGlobalObjectId(spaceId, session) : null;
    if (needsFunctionCall && !globalObjectId) {
      return {
        status: 200,
        body: { ok: false, submitted: false, reason: "form_submit_failed", form: currentForm, url: initialUrl },
      };
    }

    let lastFilledId = null;
    let didSubmit = false;
    try {
      if (nonEmptyValues.length > 0) {
        const fillEval = await callFormFunction(
          spaceId,
          session,
          globalObjectId,
          FORM_FILL_BATCH_FUNCTION,
          { signature, values: nonEmptyValues },
        );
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
          const focusEval = await callFormFunction(
            spaceId,
            session,
            globalObjectId,
            FORM_FALLBACK_FOCUS_FUNCTION,
            { signature, id: fallbackId },
          );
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

      if (submit) {
        let submitNavigated = false;
        const submitEval = await callFormFunction(
          spaceId,
          session,
          globalObjectId,
          FORM_SUBMIT_FUNCTION,
          { signature, lastFieldId: lastFilledId },
        ).catch(() => {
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
    } finally {
      await releaseGlobalObjectId(spaceId, session, globalObjectId);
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
            const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
            if (!sessionInfo) return { status: 404, body: { error: "target_not_in_space" } };
            try {
              const [form, meta] = await Promise.all([
                inspectForm(spaceId, sessionInfo.sessionId),
                readPageMeta(spaceId, sessionInfo.sessionId),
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
          const timeoutMs = isWaitingPeek ? PEEK_CDP_TIMEOUT_MS : undefined;
          let tookOver = false;
          let sessionInfo = null;
          let activeTab = null;
          if (isWaitingPeek) {
            peekingSpaces.add(spaceId);
          }
          try {
            if (isWaitingPeek) {
              const takeResult = await ego.takeOverTaskSpace(spaceId);
              if (ownershipCode(takeResult)) {
                return { status: 200, body: { form: null, targetId: null } };
              }
              tookOver = true;
            }
            await ego.useTaskSpace(spaceId);
            const tabs = normalizeTabs(await ego.listTabs());
            activeTab = tabs.find((tab) => tab.active) || tabs[0] || null;
            if (!activeTab) {
              return { status: 200, body: { form: null, targetId: null, url: "", title: "" } };
            }
            const existingStream = streams.get(spaceId + ":" + activeTab.targetId);
            if (existingStream && existingStream.sessionId) {
              sessionInfo = { sessionId: existingStream.sessionId, ephemeral: false };
            } else {
              const attached = await sendCDP(spaceId, "Target.attachToTarget", {
                targetId: activeTab.targetId,
                flatten: true,
              }, undefined, timeoutMs);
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
            peekingSpaces.add(spaceId);
            try {
              const takeResult = await ego.takeOverTaskSpace(spaceId);
              if (ownershipCode(takeResult)) {
                return {
                  status: 200,
                  body: { ok: false, submitted: false, completed: false, reason: "takeover_failed", form: null, url: "" },
                };
              }
              tookOver = true;
              sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
              if (!sessionInfo) {
                return { status: 404, body: { error: "target_not_in_space" } };
              }
              const result = await executeFormSubmitUnlocked(
                spaceId, targetId, sessionInfo.sessionId, signature, values, submit,
              );
              if (result.status === 200 && result.body.ok) {
                completed = isInlineSubmitCompleted(result.body.form);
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
              await detachEphemeralSession(spaceId, sessionInfo);
              if (tookOver && !completed) {
                await restoreWaitingOwnershipUnlocked(spaceId);
              }
              peekingSpaces.delete(spaceId);
            }
          }

          const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
          if (!sessionInfo) return { status: 404, body: { error: "target_not_in_space" } };
          try {
            return await executeFormSubmitUnlocked(
              spaceId, targetId, sessionInfo.sessionId, signature, values, submit,
            );
          } catch {
            // Never surface raw errors that might carry sensitive context.
            return {
              status: 200,
              body: { ok: false, submitted: false, reason: "form_submit_failed", form: null, url: "" },
            };
          } finally {
            await detachEphemeralSession(spaceId, sessionInfo);
          }
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
`;
