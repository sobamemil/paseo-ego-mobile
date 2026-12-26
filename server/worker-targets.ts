// Embedded in the worker by buildWorkerScript. Runs inside ego-browser nodejs.
export const targetRoutes = String.raw`
      if (method === "POST" && pathname === "/cdp") {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "invalid cdp payload" });
          return;
        }
        const spaceId = parseSpaceId(body.spaceId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const methodName = typeof body.method === "string" ? body.method : "";
        if (!ALLOWED_CDP_METHODS.has(methodName)) {
          sendJson(res, 403, { error: "cdp_method_forbidden" });
          return;
        }
        const targetId = body.targetId !== undefined ? parseTargetId(body.targetId) : null;
        if (body.targetId !== undefined && targetId === null) {
          sendJson(res, 400, { error: "invalid targetId" });
          return;
        }
        const isNoDialogError = (err) => /no dialog is showing/i.test(String((err && err.message) || err || ""));
        const isInputMethod = methodName === "Input.dispatchMouseEvent"
          || methodName === "Input.dispatchKeyEvent"
          || methodName === "Input.insertText";
        const executeCdp = async (payload) => {
          let sessionId = payload.sessionId;
          let sessionInfo = null;
          let verifiedKey = null;
          if (targetId !== null) {
            sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
            if (!sessionInfo) {
              return { status: 404, body: { error: "target_not_in_space" } };
            }
            sessionId = sessionInfo.sessionId;
            verifiedKey = spaceId + ":" + targetId;
            enterVerifiedTarget(verifiedKey);
          } else {
            await withEgoCursor(spaceId, () => ego.useTaskSpace(spaceId));
          }
          try {
            const cdpTimeout = methodName === "Page.handleJavaScriptDialog"
              ? DIALOG_PROBE_TIMEOUT_MS
              : isInputMethod
                ? INPUT_CDP_TIMEOUT_MS
                : (methodName === "Page.navigate"
                  || methodName === "Page.reload"
                  || methodName === "Page.getNavigationHistory"
                  || methodName === "Page.navigateToHistoryEntry")
                  ? NAVIGATION_CDP_TIMEOUT_MS
                  : methodName.startsWith("Emulation.")
                    ? EMULATION_TIMEOUT_MS
                    : CONTROL_CDP_TIMEOUT_MS;
            const result = await sendCDP(spaceId, methodName, payload.params || {}, sessionId, cdpTimeout);
            const liveStream = targetId !== null ? streams.get(spaceId + ":" + targetId) : null;
            if (methodName === "Page.handleJavaScriptDialog" && targetId !== null) {
              openDialogs.delete(spaceId + ":" + targetId);
              void liveStream?.onDialogDismissed?.();
            }
            if (liveStream && typeof liveStream.nudgeCapture === "function") {
              const shouldNudge = methodName === "Input.insertText"
                || (methodName === "Input.dispatchKeyEvent" && payload.params && payload.params.type === "keyUp")
                || (methodName === "Input.dispatchMouseEvent" && payload.params && payload.params.type === "mouseReleased");
              if (shouldNudge) {
                liveStream.nudgeCapture();
              }
            }
            return { status: 200, body: { result: result === undefined ? null : result } };
          } catch (err) {
            if (methodName === "Page.handleJavaScriptDialog" && targetId !== null && isNoDialogError(err)) {
              const key = spaceId + ":" + targetId;
              openDialogs.delete(key);
              void streams.get(key)?.onDialogDismissed?.({ noDialog: true });
              return { status: 200, body: { result: null } };
            }
            if (isInputMethod) {
              if (isCdpTimeoutError(err)) {
                return { status: 504, body: { error: "input_timeout" } };
              }
              return { status: 500, body: { error: "input_failed" } };
            }
            throw err;
          } finally {
            if (verifiedKey) leaveVerifiedTarget(verifiedKey);
            await detachEphemeralSession(spaceId, sessionInfo);
          }
        };
        // A click or emulation blocked by a synchronous dialog may still hold
        // the space mutex. Bypass withSpace only when (spaceId, targetId) ownership is already proven.
        if (methodName === "Page.handleJavaScriptDialog" && targetId !== null) {
          const key = spaceId + ":" + targetId;
          const stream = streams.get(key);
          const ownershipProven = Boolean(stream?.sessionId)
            || openDialogs.has(key)
            || (inFlightVerifiedTargets.get(key) || 0) > 0;
          if (ownershipProven) {
            let ephemeralSessionId = null;
            try {
              let sessionId = stream?.sessionId || null;
              if (!sessionId) {
                const attached = await sendCDP(spaceId, "Target.attachToTarget", {
                  targetId, flatten: true,
                }, undefined, DIALOG_PROBE_TIMEOUT_MS);
                sessionId = attached && attached.sessionId ? String(attached.sessionId) : null;
                ephemeralSessionId = sessionId;
              }
              if (!sessionId) {
                sendJson(res, 404, { error: "target_not_in_space" });
                return;
              }
              const result = await sendCDP(
                spaceId, methodName, body.params || {}, sessionId, DIALOG_PROBE_TIMEOUT_MS,
              );
              openDialogs.delete(key);
              void (streams.get(key) || stream)?.onDialogDismissed?.();
              sendJson(res, 200, { result: result ?? null });
              return;
            } catch (err) {
              if (isNoDialogError(err)) {
                openDialogs.delete(key);
                void (streams.get(key) || stream)?.onDialogDismissed?.({ noDialog: true });
                sendJson(res, 200, { result: null });
                return;
              }
              throw err;
            } finally {
              if (ephemeralSessionId) {
                await sendCDP(
                  spaceId, "Target.detachFromTarget", { sessionId: ephemeralSessionId },
                  undefined, DIALOG_PROBE_TIMEOUT_MS,
                ).catch(() => {});
              }
            }
          }
        }
        if (isInputMethod) {
          const isWheel = methodName === "Input.dispatchMouseEvent"
            && body.params && body.params.type === "mouseWheel";
          const outcome = await enqueueInput(spaceId, {
            continuous: Boolean(isWheel),
            mergeKey: (targetId || "") + ":mouseWheel",
            payload: body,
            merge: (previous, next) => {
              if (!previous || !next) return next;
              const prevParams = previous.params || {};
              const nextParams = next.params || {};
              const mergedParams = { ...nextParams };
              mergedParams.deltaX = (Number(prevParams.deltaX) || 0) + (Number(nextParams.deltaX) || 0);
              mergedParams.deltaY = (Number(prevParams.deltaY) || 0) + (Number(nextParams.deltaY) || 0);
              if (typeof nextParams.x !== "number" || typeof nextParams.y !== "number") {
                if (typeof prevParams.x === "number" && typeof prevParams.y === "number") {
                  mergedParams.x = prevParams.x;
                  mergedParams.y = prevParams.y;
                }
              }
              return { ...next, params: mergedParams };
            },
            run: (payload) => executeCdp(payload),
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }
        const outcome = await withSpace(spaceId, () => executeCdp(body));
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      if (method === "GET" && pathname === "/emulation") {
        const spaceId = parseSpaceId(url.searchParams.get("spaceId"));
        const preset = url.searchParams.get("preset") || "desktop";
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const targetId = parseTargetId(url.searchParams.get("targetId"));
        // Space-wide desktop clear without targetId mirrors controller clearEmulation.
        if (targetId === null) {
          if (preset !== "desktop") { sendJson(res, 400, { error: "invalid targetId" }); return; }
          clearInputLane(spaceId);
          await withSpace(spaceId, async () => {
            await clearSpaceEmulationsUnlocked(spaceId);
            return { status: 200, body: { ok: true, preset: "desktop" } };
          });
          sendJson(res, 200, { ok: true, preset: "desktop" });
          return;
        }
        const rawWidth = Number(url.searchParams.get("width"));
        const rawHeight = Number(url.searchParams.get("height"));
        const mobileWidth = Number.isFinite(rawWidth) && rawWidth > 0
          ? Math.min(1600, Math.max(320, Math.round(rawWidth))) : 390;
        const mobileHeight = Number.isFinite(rawHeight) && rawHeight > 0
          ? Math.min(2400, Math.max(320, Math.round(rawHeight))) : 660;
        const key = spaceId + ":" + targetId;
        if (preset === "mobile" && (openDialogs.has(key) || streams.get(key)?.dialog)) {
          sendJson(res, 200, { ok: true, preset });
          return;
        }
        const outcome = await withSpace(spaceId, async () => {
          if (preset === "mobile") {
            if (openDialogs.has(key) || streams.get(key)?.dialog) {
              return { status: 200, body: { ok: true, preset } };
            }
            const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
            if (!sessionInfo) {
              return { status: 404, body: { error: "target_not_in_space" } };
            }
            const mobileDpr = (mobileWidth > 600 || mobileWidth * mobileHeight > 500000) ? 2 : 3;
            enterVerifiedTarget(key);
            try {
              await sendCDP(spaceId, "Emulation.setDeviceMetricsOverride", {
                width: mobileWidth, height: mobileHeight, deviceScaleFactor: mobileDpr, mobile: true,
              }, sessionInfo.sessionId, EMULATION_TIMEOUT_MS);
            } catch (err) {
              await detachEphemeralSession(spaceId, sessionInfo);
              throw err;
            } finally {
              leaveVerifiedTarget(key);
            }
            const prevEmu = activeEmulations.get(key);
            if (prevEmu && prevEmu.ephemeral && prevEmu.sessionId && prevEmu.sessionId !== sessionInfo.sessionId) {
              await bestEffortCdp(sendCDP(
                spaceId, "Target.detachFromTarget", { sessionId: prevEmu.sessionId },
                undefined, CONTROL_CDP_TIMEOUT_MS,
              ));
            }
            activeEmulations.set(key, {
              spaceId, targetId, sessionId: sessionInfo.sessionId, preset: "mobile", ephemeral: sessionInfo.ephemeral,
            });
            const stream = streams.get(key);
            if (stream) {
              stream.emulation = "mobile";
              // Invalidate cached viewport so capture() re-reads cssVisualViewport
              // and discards any stale in-flight screenshot from the previous mode.
              stream.resetViewport?.();
              stream.clearDedup?.();
              stream.sendState();
              stream.capture();
            }
            return { status: 200, body: { ok: true, preset } };
          }

          // Clear on the exact session that owns activeEmulations if present;
          // otherwise resolve and detach any ephemeral session cleanly.
          const existingEmu = activeEmulations.get(key);
          const sessionInfo = existingEmu && existingEmu.sessionId
            ? { sessionId: existingEmu.sessionId, ephemeral: Boolean(existingEmu.ephemeral) }
            : await resolveTargetSessionInfoUnlocked(spaceId, targetId);
          if (!sessionInfo) {
            return { status: 404, body: { error: "target_not_in_space" } };
          }
          enterVerifiedTarget(key);
          try {
            await bestEffortCdp(sendCDP(
              spaceId, "Emulation.clearDeviceMetricsOverride", {}, sessionInfo.sessionId, EMULATION_TIMEOUT_MS,
            ));
            activeEmulations.delete(key);
            const stream = streams.get(key);
            if (stream) {
              stream.emulation = "desktop";
              // Invalidate cached viewport so the next capture re-reads real CSS dimensions.
              stream.resetViewport?.();
              stream.clearDedup?.();
              stream.sendState();
              stream.capture();
            }
            return { status: 200, body: { ok: true, preset } };
          } finally {
            leaveVerifiedTarget(key);
            await detachEphemeralSession(spaceId, sessionInfo);
          }
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      if (method === "GET" && pathname === "/events") {
        const spaceId = parseSpaceId(url.searchParams.get("spaceId"));
        const targetId = parseTargetId(url.searchParams.get("targetId"));
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        if (targetId === null) { sendJson(res, 400, { error: "invalid targetId" }); return; }
        const format = url.searchParams.get("format") === "webp" ? "webp" : "jpeg";
        const quality = Math.min(100, Math.max(1, Number(url.searchParams.get("quality")) || 68));
        const rawSettleMs = Number(url.searchParams.get("settleMs"));
        const settleMs = Number.isFinite(rawSettleMs) && rawSettleMs >= 50
          ? Math.min(2000, Math.round(rawSettleMs)) : SETTLE_AFTER_FRAME_MS;
        const maxWidth = Number(url.searchParams.get("maxWidth")) || 0;
        const maxHeight = Number(url.searchParams.get("maxHeight")) || 0;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(": connected\n\n");
        const stream = await openStream(spaceId, targetId, format, quality, maxWidth, maxHeight, settleMs, res);
        if (!stream.stopping) {
          req.on("close", () => { void stopStream(stream.key, stream); });
        }
        return;
      }
`;

export const cdpSource = String.raw`
  // --- CDP correlation -----------------------------------------------------
  let nextId = 1;
  const pending = new Map();
  const eventHandlers = new Set();

  ego.onCDPMessage = (raw) => {
    let msg;
    try {
      msg = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(String((msg.error && msg.error.message) || "CDP error")));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }
    for (const handler of [...eventHandlers]) {
      try { handler(msg); } catch {}
    }
  };
  ego.onSendCDPMessageError = (err) => {
    // Fire-and-forget send failures carry no id; keep the message out of logs.
    void err;
  };

  function sendCDP(spaceId, method, params, sessionId, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const effectiveTimeout = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : CDP_TIMEOUT_MS;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("CDP timeout: " + method));
      }, effectiveTimeout);
      pending.set(id, { resolve, reject, timer });
      const obj = { id, method, params: params || {} };
      if (sessionId !== undefined && sessionId !== null) obj.sessionId = sessionId;
      const json = JSON.stringify(obj);
      const dispatch = () => {
        if (ego.sendCDPMessage.length === 1) ego.sendCDPMessage(json);
        else ego.sendCDPMessage(spaceId, json);
      };
      if (ego.sendCDPMessage.length === 1) {
        // 1-arg API uses the process-global ego cursor selected by useTaskSpace.
        withEgoCursor(spaceId, async () => {
          await ego.useTaskSpace(spaceId);
          dispatch();
        }).catch((err) => {
          if (!pending.has(id)) return;
          pending.delete(id);
          clearTimeout(timer);
          reject(err);
        });
      } else {
        try {
          dispatch();
        } catch (err) {
          pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      }
    });
  }

`;
