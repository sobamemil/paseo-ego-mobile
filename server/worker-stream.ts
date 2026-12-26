// Embedded in the worker by buildWorkerScript. Runs inside ego-browser nodejs.
export const streamSource = String.raw`
  // --- Screencast streams ---------------------------------------------------
  // key: spaceId + ":" + targetId. One worker stream per key, one SSE client.
  const STATE_SETTLE_MS = 600;
  const streams = new Map();

  function stopStream(key, expectedStream) {
    const stream = streams.get(key);
    if (!stream || stream.stopping) return Promise.resolve();
    if (expectedStream && stream !== expectedStream) return Promise.resolve();
    stream.stopping = true;
    streams.delete(key);
    if (stream.settleTimer) {
      clearTimeout(stream.settleTimer);
      stream.settleTimer = null;
    }
    if (stream.nudgeTimer) {
      clearTimeout(stream.nudgeTimer);
      stream.nudgeTimer = null;
    }
    if (stream.stateSettleTimer) {
      clearTimeout(stream.stateSettleTimer);
      stream.stateSettleTimer = null;
    }
    stream.lastFrameData = "";
    eventHandlers.delete(stream.handler);
    const finish = () => {
      try { stream.res.end(); } catch {}
    };
    // If openStream is still awaiting attach/startScreencast, let abandon()
    // perform the single ordered stop + emulation clear + detach cleanly.
    if (stream.attaching) {
      finish();
      lastActivity = Date.now();
      return Promise.resolve();
    }
    const sessionId = stream.sessionId;
    stream.sessionId = null;
    if (sessionId) {
      const spaceId = stream.spaceId;
      return (async () => {
        await bestEffortCdp(sendCDP(
          spaceId, "Page.stopScreencast", {}, sessionId, CLEANUP_CDP_TIMEOUT_MS,
        ));
        const emu = activeEmulations.get(key);
        if (emu && emu.sessionId === sessionId) {
          await bestEffortCdp(sendCDP(
            spaceId, "Emulation.clearDeviceMetricsOverride", {}, sessionId, EMULATION_TIMEOUT_MS,
          ));
          activeEmulations.delete(key);
        }
        await bestEffortCdp(sendCDP(
          spaceId, "Target.detachFromTarget", { sessionId }, undefined, CLEANUP_CDP_TIMEOUT_MS,
        ));
      })().then(() => {
        lastActivity = Date.now();
        finish();
      });
    }
    lastActivity = Date.now();
    finish();
    return Promise.resolve();
  }

  async function openStream(spaceId, targetId, format, quality, maxWidth, maxHeight, settleMs, res) {
    const key = spaceId + ":" + targetId;
    const activeSettleMs = typeof settleMs === "number" && settleMs > 0
      ? settleMs : SETTLE_AFTER_FRAME_MS;
    if (streams.has(key)) await stopStream(key);
    const stream = {
      spaceId, targetId, key,
      res, sessionId: null, sequence: 0,
      attachAt: 0, lastFrameAt: 0,
      handler: null, settleTimer: null, nudgeTimer: null, stateSettleTimer: null,
      attaching: true, stopping: false,
      lastWidth: 0, lastHeight: 0, viewportEpoch: 0,
      lastFrameData: "",
      emulation: (activeEmulations.get(key) && activeEmulations.get(key).preset) || null,
      dialog: openDialogs.get(key) || null,
      pageEnabled: false,
      onDialogDismissed: null,
      initialCaptured: false, settledSeq: 0, captureInFlight: false, capturePending: false,
      sendState: null, capture: null, nudgeCapture: null, clearDedup: null, resetViewport: null,
    };
    streams.set(key, stream);

    let congested = false;
    let pendingFrame = null;
    const writeEvent = (event) => {
      if (stream.stopping || !stream.res || stream.res.writableEnded || stream.res.destroyed) {
        return true;
      }
      try {
        const ok = stream.res.write("data: " + JSON.stringify(event) + "\n\n");
        if (!ok) congested = true;
        return ok;
      } catch {
        void stopStream(stream.key, stream);
        return false;
      }
    };
    const send = (event) => {
      if (stream.stopping || !stream.res || stream.res.writableEnded || stream.res.destroyed) return;
      if (event && event.type === "frame" && congested) {
        pendingFrame = event;
        return;
      }
      writeEvent(event);
    };
    res.on("drain", () => {
      congested = false;
      if (pendingFrame && !stream.stopping) {
        const next = pendingFrame;
        pendingFrame = null;
        writeEvent(next);
      }
    });
    res.on("close", () => { void stopStream(stream.key, stream); });
    res.on("error", () => { void stopStream(stream.key, stream); });
    const clearFrameDedup = () => {
      stream.lastFrameData = "";
    };
    const clearSettleTimer = () => {
      if (stream.settleTimer) {
        clearTimeout(stream.settleTimer);
        stream.settleTimer = null;
      }
    };
    const clearNudgeTimer = () => {
      if (stream.nudgeTimer) {
        clearTimeout(stream.nudgeTimer);
        stream.nudgeTimer = null;
      }
    };
    const pushFrame = (data, mimeType, width, height) => {
      const resolvedWidth = width > 0 ? width : stream.lastWidth;
      const resolvedHeight = height > 0 ? height : stream.lastHeight;
      if (
        data.length > 0 &&
        resolvedWidth === stream.lastWidth &&
        resolvedHeight === stream.lastHeight &&
        data === stream.lastFrameData
      ) {
        return false;
      }
      if (width > 0 && height > 0) {
        stream.lastWidth = width;
        stream.lastHeight = height;
      }
      stream.lastFrameData = data;
      stream.sequence += 1;
      stream.lastFrameAt = Date.now();
      lastActivity = stream.lastFrameAt;
      send({
        type: "frame",
        sequence: stream.sequence,
        mimeType: mimeType,
        dataBase64: data,
        width: resolvedWidth,
        height: resolvedHeight,
        capturedAt: stream.lastFrameAt,
      });
      return true;
    };
    const resetViewport = () => {
      stream.viewportEpoch += 1;
      stream.lastWidth = 0;
      stream.lastHeight = 0;
    };
    const isValidDim = (value) => Number.isFinite(value) && value > 0 && value <= 32768;
    const ensureViewportSize = async (epoch) => {
      if (isValidDim(stream.lastWidth) && isValidDim(stream.lastHeight)) return;
      try {
        const metrics = await sendCDP(spaceId, "Page.getLayoutMetrics", {}, stream.sessionId);
        if (stream.stopping || stream.viewportEpoch !== epoch) return;
        // cssVisualViewport reports the true CSS coordinate space expected by
        // Input.dispatchMouseEvent even when mobile emulation scales down a
        // wide desktop page (pageScaleFactor < 1).
        const viewport = (metrics && (metrics.cssVisualViewport || metrics.cssLayoutViewport || metrics.layoutViewport)) || null;
        if (viewport) {
          const w = Number(viewport.clientWidth);
          const h = Number(viewport.clientHeight);
          if (isValidDim(w)) stream.lastWidth = w;
          if (isValidDim(h)) stream.lastHeight = h;
        }
      } catch {}
    };
    const capture = async () => {
      if (stream.stopping || stream.dialog) return;
      clearNudgeTimer();
      if (stream.captureInFlight) {
        stream.capturePending = true;
        return;
      }
      stream.captureInFlight = true;
      stream.capturePending = false;
      try {
        const epoch = stream.viewportEpoch;
        await ensureViewportSize(epoch);
        if (stream.stopping || stream.dialog) return;
        if (stream.viewportEpoch !== epoch) {
          stream.capturePending = true;
          return;
        }
        const captureWidth = stream.lastWidth;
        const captureHeight = stream.lastHeight;
        const settleQuality = Math.min(94, quality + 20);
        const result = await sendCDP(spaceId, "Page.captureScreenshot", {
          format, quality: settleQuality, fromSurface: true,
        }, stream.sessionId);
        if (stream.stopping) return;
        if (stream.viewportEpoch !== epoch) {
          stream.capturePending = true;
          return;
        }
        if (result && typeof result.data === "string") {
          clearFrameDedup();
          pushFrame(result.data, format === "jpeg" ? "image/jpeg" : "image/webp",
            captureWidth, captureHeight);
          stream.settledSeq = stream.sequence;
        }
      } catch {
      } finally {
        stream.captureInFlight = false;
        if (stream.capturePending && !stream.stopping && !stream.dialog) {
          stream.capturePending = false;
          void capture();
        }
      }
    };
    const scheduleSettle = (ms) => {
      if (stream.stopping) return;
      clearSettleTimer();
      stream.settleTimer = setTimeout(() => {
        stream.settleTimer = null;
        if (stream.stopping) return;
        if (stream.lastFrameAt === 0 && !stream.initialCaptured) {
          stream.initialCaptured = true;
          void capture();
        } else if (stream.lastFrameAt > 0 && stream.settledSeq < stream.sequence) {
          stream.settledSeq = stream.sequence;
          void capture();
        }
      }, ms);
    };
    const nudgeCapture = () => {
      if (stream.stopping) return;
      clearNudgeTimer();
      stream.nudgeTimer = setTimeout(() => {
        stream.nudgeTimer = null;
        if (!stream.stopping) void capture();
      }, NUDGE_CAPTURE_MS);
    };

    // JavaScript dialogs pause the renderer. Show them from cached state without
    // waiting for a Runtime.evaluate that cannot complete until dismissal.
    let page = { url: "", title: "", canGoBack: false, canGoForward: false, form: null };
    let stateSeq = 0;
    const publishState = () => send({
      ...page, type: "state", tabs: [], activeTargetId: targetId,
      dialog: stream.dialog || null, emulation: stream.emulation || null,
      controlled: true, ownership: "agent",
    });
    const sendState = async () => {
      if (stream.stopping) return;
      const seq = ++stateSeq;
      if (stream.dialog) {
        if (!page.url && stream.sessionId) {
          const history = await sendCDP(
            spaceId, "Page.getNavigationHistory", {}, stream.sessionId, DIALOG_PROBE_TIMEOUT_MS,
          ).catch(() => null);
          if (stream.stopping || seq !== stateSeq || !stream.dialog) return;
          const entries = Array.isArray(history?.entries) ? history.entries : [];
          const idx = typeof history?.currentIndex === "number" ? history.currentIndex : -1;
          const current = idx >= 0 && idx < entries.length ? entries[idx] : null;
          if (current) {
            page = {
              ...page,
              url: String(current.url || page.url || ""),
              title: String(current.title || page.title || ""),
              canGoBack: idx > 0,
              canGoForward: idx < entries.length - 1,
            };
          }
        }
        return publishState();
      }
      try {
        const [evaluation, history, form] = await Promise.all([
          sendCDP(spaceId, "Runtime.evaluate", {
            expression: "JSON.stringify({ href: location.href, title: document.title })",
            returnByValue: true,
          }, stream.sessionId),
          sendCDP(spaceId, "Page.getNavigationHistory", {}, stream.sessionId, NAVIGATION_CDP_TIMEOUT_MS)
            .catch(() => null),
          inspectForm(spaceId, stream.sessionId).catch(() => null),
        ]);
        if (stream.stopping || seq !== stateSeq || stream.dialog) return;
        const info = JSON.parse(evaluation?.result?.value || "{}");
        page = {
          url: String(info.href || ""), title: String(info.title || ""),
          canGoBack: Boolean(history && history.currentIndex > 0),
          canGoForward: Boolean(history && history.currentIndex < history.entries.length - 1),
          form: form || null,
        };
        publishState();
      } catch { /* The target can navigate during evaluation. */ }
    };
    let synthesizedDialog = false;
    const onDialogDismissed = async (opts) => {
      const noDialog = Boolean(opts && opts.noDialog);
      const hadDialog = Boolean(stream.dialog || openDialogs.has(key));
      synthesizedDialog = false;
      stream.dialog = null;
      openDialogs.delete(key);
      if (!stream.stopping && stream.sessionId && !stream.pageEnabled) {
        sendCDP(spaceId, "Page.enable", {}, stream.sessionId, PAGE_ENABLE_TIMEOUT_MS)
          .then(() => { stream.pageEnabled = true; })
          .catch((err) => {
            if (noDialog || stream.stopping || stream.pageEnabled) return;
            if (/CDP timeout/i.test(String((err && err.message) || err || ""))) {
              stream.dialog = stream.dialog || openDialogs.get(key) || {
                kind: "alert",
                message: "",
                defaultValue: null,
              };
              openDialogs.set(key, stream.dialog);
              void sendState();
            }
          });
      }
      if (hadDialog && !stream.stopping) {
        publishState();
      }
      void sendState();
      void capture();
    };
    const scheduleDelayedState = () => {
      if (stream.stopping) return;
      if (stream.stateSettleTimer) clearTimeout(stream.stateSettleTimer);
      stream.stateSettleTimer = setTimeout(() => {
        stream.stateSettleTimer = null;
        if (!stream.stopping) void sendState();
      }, STATE_SETTLE_MS);
    };

    stream.sendState = sendState;
    stream.capture = capture;
    stream.nudgeCapture = nudgeCapture;
    stream.clearDedup = clearFrameDedup;
    stream.resetViewport = resetViewport;
    stream.onDialogDismissed = onDialogDismissed;

    stream.handler = (msg) => {
      if (stream.stopping || !msg || msg.sessionId !== stream.sessionId) return;
      if (msg.method === "Page.screencastFrame") {
        const params = msg.params || {};
        // ACK first, always, so the stream never stalls (G3).
        sendCDP(spaceId, "Page.screencastFrameAck", {
          sessionId: params.sessionId,
        }, stream.sessionId).catch(() => {});
        const metadata = params.metadata || {};
        const rawScale = Number(metadata.pageScaleFactor);
        const pageScale = Number.isFinite(rawScale) && rawScale >= 0.05 && rawScale <= 10 ? rawScale : 1;
        const rawWidth = Number(metadata.deviceWidth);
        const rawHeight = Number(metadata.deviceHeight);
        const scaledWidth = isValidDim(rawWidth) ? rawWidth / pageScale : 0;
        const scaledHeight = isValidDim(rawHeight) ? rawHeight / pageScale : 0;
        const pushed = pushFrame(String(params.data || ""),
          String(metadata.mimeType || (format === "jpeg" ? "image/jpeg" : "image/webp")),
          isValidDim(scaledWidth) ? scaledWidth : 0,
          isValidDim(scaledHeight) ? scaledHeight : 0);
        if (pushed) {
          clearNudgeTimer();
          scheduleSettle(activeSettleMs);
        }
      } else if (msg.method === "Page.javascriptDialogOpening") {
        const params = msg.params || {};
        stream.dialog = {
          kind: ["confirm", "prompt"].includes(params.type) ? params.type : "alert",
          message: String(params.message || ""),
          defaultValue: params.defaultPrompt == null ? null : String(params.defaultPrompt),
        };
        openDialogs.set(key, stream.dialog);
        void sendState();
      } else if (msg.method === "Page.javascriptDialogClosed") {
        synthesizedDialog = false;
        stream.dialog = null;
        openDialogs.delete(key);
        publishState();
        void sendState();
        void capture();
      } else if (msg.method === "Page.frameNavigated") {
        // Ignore subframe navigations (ads, OAuth iframes, CAPTCHA frames).
        if (msg.params && msg.params.frame && msg.params.frame.parentId) return;
        // Top-level navigation can change pageScaleFactor (responsive vs desktop).
        resetViewport();
        void sendState();
      } else if (msg.method === "Page.loadEventFired" || msg.method === "Page.navigatedWithinDocument") {
        if (msg.method === "Page.loadEventFired") {
          resetViewport();
        }
        void sendState();
        scheduleDelayedState();
      }
    };
    eventHandlers.add(stream.handler);

    // A disconnect during attach must not leak the screencast, the target
    // session, the event handler, or the settle timers.
    const cancelled = () => stream.stopping || streams.get(key) !== stream;
    const abandon = async (screencast) => {
      if (synthesizedDialog) {
        openDialogs.delete(key);
        synthesizedDialog = false;
      }
      stream.attaching = false;
      stream.stopping = true;
      if (streams.get(key) === stream) streams.delete(key);
      clearSettleTimer();
      clearNudgeTimer();
      if (stream.stateSettleTimer) {
        clearTimeout(stream.stateSettleTimer);
        stream.stateSettleTimer = null;
      }
      stream.lastFrameData = "";
      eventHandlers.delete(stream.handler);
      const sessionId = stream.sessionId;
      stream.sessionId = null;
      if (screencast && sessionId) {
        await bestEffortCdp(sendCDP(
          spaceId, "Page.stopScreencast", {}, sessionId, CLEANUP_CDP_TIMEOUT_MS,
        ));
      }
      if (sessionId) {
        const emu = activeEmulations.get(key);
        if (emu && emu.sessionId === sessionId) {
          await bestEffortCdp(sendCDP(
            spaceId, "Emulation.clearDeviceMetricsOverride", {}, sessionId, EMULATION_TIMEOUT_MS,
          ));
          activeEmulations.delete(key);
        }
        await bestEffortCdp(sendCDP(
          spaceId, "Target.detachFromTarget", { sessionId },
          undefined, CLEANUP_CDP_TIMEOUT_MS,
        ));
      }
      try { stream.res.end(); } catch {}
      return stream;
    };

    try {
      const targetOwned = await withSpace(spaceId, () => withEgoCursor(spaceId, async () => {
        await ego.useTaskSpace(spaceId);
        const tabs = normalizeTabs(await ego.listTabs());
        return tabs.some((tab) => tab.targetId === targetId);
      }));
      if (cancelled()) return await abandon(false);
      if (!targetOwned) {
        stream.attaching = false;
        send({ type: "error", code: "target_not_in_space", message: "target not in space" });
        await stopStream(key, stream);
        return stream;
      }
      const attached = await sendCDP(spaceId, "Target.attachToTarget", {
        targetId, flatten: true,
      }, undefined, CONTROL_CDP_TIMEOUT_MS);
      stream.sessionId = attached && attached.sessionId;
      if (cancelled()) return await abandon(false);
      try {
        await sendCDP(spaceId, "Page.enable", {}, stream.sessionId, PAGE_ENABLE_TIMEOUT_MS);
        stream.pageEnabled = true;
        if (stream.dialog) {
          const alive = await probeJsThreadAlive(spaceId, stream.sessionId);
          if (cancelled()) return await abandon(false);
          if (alive) {
            stream.dialog = null;
            openDialogs.delete(key);
          }
        }
      } catch (enableErr) {
        if (cancelled()) return await abandon(false);
        if (!/CDP timeout/i.test(String((enableErr && enableErr.message) || enableErr || ""))) {
          throw enableErr;
        }
        // Pre-existing JS dialogs block Page.enable until dismissal, while
        // startScreencast, getNavigationHistory, and handleJavaScriptDialog still succeed.
        stream.pageEnabled = false;
        if (!stream.dialog && !openDialogs.get(key)) {
          synthesizedDialog = true;
        }
        stream.dialog = stream.dialog || openDialogs.get(key) || {
          kind: "alert",
          message: "",
          defaultValue: null,
        };
        openDialogs.set(key, stream.dialog);
      }
      stream.attachAt = Date.now();
      if (cancelled()) return await abandon(false);
      await sendCDP(spaceId, "Page.startScreencast", {
        format, quality,
        maxWidth: maxWidth || 100000,
        maxHeight: maxHeight || 100000,
        everyNthFrame: 1,
      }, stream.sessionId);
      if (cancelled()) return await abandon(true);
      stream.attaching = false;
      void sendState();
      // Event-driven one-shot settle capture: fires once when initial frames are
      // absent, and only re-arms when new screencast frames arrive (0% idle CPU).
      scheduleSettle(SETTLE_FIRST_MS);
    } catch (err) {
      if (synthesizedDialog) {
        openDialogs.delete(key);
      }
      stream.attaching = false;
      send({ type: "error", code: "attach", message: String((err && err.message) || err) });
      await stopStream(key, stream);
    }
    return stream;
  }

`;
