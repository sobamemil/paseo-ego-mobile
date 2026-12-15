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
        // A click blocked by a synchronous dialog may still hold the space mutex.
        // The live session already identifies the tab, so dismissal can unblock it.
        const stream = streams.get(spaceId + ":" + targetId);
        if (methodName === "Page.handleJavaScriptDialog" && stream?.dialog && stream.sessionId) {
          const result = await sendCDP(spaceId, methodName, body.params || {}, stream.sessionId);
          sendJson(res, 200, { result: result ?? null });
          return;
        }
        const outcome = await withSpace(spaceId, async () => {
          let sessionId = body.sessionId;
          let sessionInfo = null;
          if (targetId !== null) {
            sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
            if (!sessionInfo) {
              return { status: 404, body: { error: "target_not_in_space" } };
            }
            sessionId = sessionInfo.sessionId;
          } else {
            await ego.useTaskSpace(spaceId);
          }
          try {
            const result = await sendCDP(spaceId, methodName, body.params || {}, sessionId);
            if (methodName === "Input.insertText" && stream) {
              stream.nudgeCapture?.();
            }
            return { status: 200, body: { result: result === undefined ? null : result } };
          } finally {
            await detachEphemeralSession(spaceId, sessionInfo);
          }
        });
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
        const outcome = await withSpace(spaceId, async () => {
          if (preset === "mobile") {
            const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
            if (!sessionInfo) {
              return { status: 404, body: { error: "target_not_in_space" } };
            }
            await sendCDP(spaceId, "Emulation.setDeviceMetricsOverride", {
              width: mobileWidth, height: mobileHeight, deviceScaleFactor: 1.5, mobile: true,
            }, sessionInfo.sessionId);
            const prevEmu = activeEmulations.get(key);
            if (prevEmu && prevEmu.ephemeral && prevEmu.sessionId && prevEmu.sessionId !== sessionInfo.sessionId) {
              await sendCDP(spaceId, "Target.detachFromTarget", { sessionId: prevEmu.sessionId }).catch(() => {});
            }
            activeEmulations.set(key, {
              spaceId, targetId, sessionId: sessionInfo.sessionId, preset: "mobile", ephemeral: sessionInfo.ephemeral,
            });
            const stream = streams.get(key);
            if (stream) {
              stream.emulation = "mobile";
              stream.lastWidth = mobileWidth;
              stream.lastHeight = mobileHeight;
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
          try {
            await sendCDP(spaceId, "Emulation.clearDeviceMetricsOverride", {}, sessionInfo.sessionId)
              .catch(() => {});
            activeEmulations.delete(key);
            const stream = streams.get(key);
            if (stream) {
              stream.emulation = "desktop";
              // Reset so the next capture re-reads real CSS viewport dimensions.
              stream.lastWidth = 0;
              stream.lastHeight = 0;
              stream.clearDedup?.();
              stream.sendState();
              stream.capture();
            }
            return { status: 200, body: { ok: true, preset } };
          } finally {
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
      try {
        if (ego.sendCDPMessage.length === 1) ego.sendCDPMessage(json);
        else ego.sendCDPMessage(spaceId, json);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

`;
