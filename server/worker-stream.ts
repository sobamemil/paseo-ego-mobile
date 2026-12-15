// Embedded in the worker by buildWorkerScript. Runs inside ego-browser nodejs.
export const streamSource = String.raw`
  // --- Screencast streams ---------------------------------------------------
  // key: spaceId + ":" + targetId. One worker stream per key, one SSE client.
  const streams = new Map();

  function stopStream(key) {
    const stream = streams.get(key);
    if (!stream || stream.stopping) return Promise.resolve();
    stream.stopping = true;
    streams.delete(key);
    clearInterval(stream.settleTimer);
    eventHandlers.delete(stream.handler);
    const finish = () => {
      try { stream.res.end(); } catch {}
    };
    if (stream.sessionId) {
      return sendCDP(stream.spaceId, "Page.stopScreencast", {}, stream.sessionId)
        .catch(() => {}).then(finish);
    }
    finish();
    return Promise.resolve();
  }

  async function openStream(spaceId, targetId, format, quality, maxWidth, maxHeight, res) {
    const key = spaceId + ":" + targetId;
    if (streams.has(key)) await stopStream(key);
    const stream = {
      spaceId, targetId, key,
      res, sessionId: null, sequence: 0,
      attachAt: 0, lastFrameAt: 0,
      handler: null, settleTimer: null, stopping: false,
      lastWidth: 0, lastHeight: 0,
      emulation: (activeEmulations.get(key) && activeEmulations.get(key).preset) || null,
      initialCaptured: false, settledSeq: 0, captureInFlight: false,
      sendState: null, capture: null,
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
        stopStream(stream.key);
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
    res.on("close", () => { stopStream(stream.key); });
    res.on("error", () => { stopStream(stream.key); });
    const pushFrame = (data, mimeType, width, height) => {
      if (width > 0 && height > 0) {
        stream.lastWidth = width;
        stream.lastHeight = height;
      }
      stream.sequence += 1;
      stream.lastFrameAt = Date.now();
      send({
        type: "frame",
        sequence: stream.sequence,
        mimeType: mimeType,
        dataBase64: data,
        width: width > 0 ? width : stream.lastWidth,
        height: height > 0 ? height : stream.lastHeight,
        capturedAt: stream.lastFrameAt,
      });
    };
    const ensureViewportSize = async () => {
      if (stream.lastWidth > 0 && stream.lastHeight > 0) return;
      try {
        const metrics = await sendCDP(spaceId, "Page.getLayoutMetrics", {}, stream.sessionId);
        const viewport = (metrics && (metrics.cssLayoutViewport || metrics.layoutViewport)) || null;
        if (viewport) {
          const w = Number(viewport.clientWidth) || 0;
          const h = Number(viewport.clientHeight) || 0;
          if (w > 0) stream.lastWidth = w;
          if (h > 0) stream.lastHeight = h;
        }
      } catch {}
    };
    const capture = async () => {
      if (stream.captureInFlight) return;
      stream.captureInFlight = true;
      try {
        await ensureViewportSize();
        const result = await sendCDP(spaceId, "Page.captureScreenshot", {
          format, quality, fromSurface: true,
        }, stream.sessionId);
        // Mark the sequence about to be pushed as settled so this very
        // capture does not re-trigger another settle capture.
        stream.settledSeq = stream.sequence + 1;
        if (result && typeof result.data === "string") {
          pushFrame(result.data, format === "jpeg" ? "image/jpeg" : "image/webp",
            stream.lastWidth, stream.lastHeight);
        }
      } catch {
      } finally {
        stream.captureInFlight = false;
      }
    };

    // JavaScript dialogs pause the renderer. Show them from cached state without
    // waiting for a Runtime.evaluate that cannot complete until dismissal.
    let page = { url: "", title: "", canGoBack: false, canGoForward: false };
    const publishState = () => send({
      ...page, type: "state", tabs: [], activeTargetId: targetId,
      dialog: stream.dialog || null, emulation: stream.emulation || null,
      controlled: true, ownership: "agent",
    });
    const sendState = async () => {
      if (stream.dialog) return publishState();
      try {
        const [evaluation, history] = await Promise.all([
          sendCDP(spaceId, "Runtime.evaluate", {
            expression: "JSON.stringify({ href: location.href, title: document.title })",
            returnByValue: true,
          }, stream.sessionId),
          sendCDP(spaceId, "Page.getNavigationHistory", {}, stream.sessionId).catch(() => null),
        ]);
        const info = JSON.parse(evaluation?.result?.value || "{}");
        page = {
          url: String(info.href || ""), title: String(info.title || ""),
          canGoBack: Boolean(history && history.currentIndex > 0),
          canGoForward: Boolean(history && history.currentIndex < history.entries.length - 1),
        };
        publishState();
      } catch { /* The target can navigate during evaluation. */ }
    };

    stream.sendState = sendState;
    stream.capture = capture;

    stream.handler = (msg) => {
      if (!msg || msg.sessionId !== stream.sessionId) return;
      if (msg.method === "Page.screencastFrame") {
        const params = msg.params || {};
        // ACK first, always, so the stream never stalls (G3).
        sendCDP(spaceId, "Page.screencastFrameAck", {
          sessionId: params.sessionId,
        }, stream.sessionId).catch(() => {});
        const metadata = params.metadata || {};
        pushFrame(String(params.data || ""),
          String(metadata.mimeType || (format === "jpeg" ? "image/jpeg" : "image/webp")),
          Number(metadata.deviceWidth) || 0, Number(metadata.deviceHeight) || 0);
      } else if (msg.method === "Page.javascriptDialogOpening") {
        const params = msg.params || {};
        stream.dialog = {
          kind: ["confirm", "prompt"].includes(params.type) ? params.type : "alert",
          message: String(params.message || ""),
          defaultValue: params.defaultPrompt == null ? null : String(params.defaultPrompt),
        };
        sendState();
      } else if (msg.method === "Page.javascriptDialogClosed" || msg.method === "Page.loadEventFired"
        || msg.method === "Page.frameNavigated") {
        if (msg.method === "Page.javascriptDialogClosed") stream.dialog = null;
        sendState();
      }
    };
    eventHandlers.add(stream.handler);

    // A disconnect during attach must not leak the screencast, the target
    // session, the event handler, or the settle timer.
    const cancelled = () => stream.stopping || streams.get(key) !== stream;
    const abandon = async (screencast) => {
      stream.stopping = true;
      if (streams.get(key) === stream) streams.delete(key);
      clearInterval(stream.settleTimer);
      eventHandlers.delete(stream.handler);
      if (screencast && stream.sessionId) {
        await sendCDP(spaceId, "Page.stopScreencast", {}, stream.sessionId).catch(() => {});
      }
      if (stream.sessionId) {
        await sendCDP(spaceId, "Target.detachFromTarget",
          { sessionId: stream.sessionId }).catch(() => {});
      }
      try { stream.res.end(); } catch {}
      return stream;
    };

    try {
      const attached = await sendCDP(spaceId, "Target.attachToTarget", {
        targetId, flatten: true,
      });
      stream.sessionId = attached && attached.sessionId;
      if (cancelled()) return await abandon(false);
      await sendCDP(spaceId, "Page.enable", {}, stream.sessionId);
      stream.attachAt = Date.now();
      if (cancelled()) return await abandon(false);
      await sendCDP(spaceId, "Page.startScreencast", {
        format, quality,
        maxWidth: maxWidth || 100000,
        maxHeight: maxHeight || 100000,
        everyNthFrame: 1,
      }, stream.sessionId);
      if (cancelled()) return await abandon(true);
      sendState();
      // Static-page crispness (G3): one capture when frames are absent and
      // one more after screencast activity settles; never spam captures.
      stream.settleTimer = setInterval(() => {
        if (stream.stopping) return;
        const now = Date.now();
        if (stream.lastFrameAt === 0 && !stream.initialCaptured
            && now - stream.attachAt > SETTLE_FIRST_MS) {
          stream.initialCaptured = true;
          capture();
        } else if (stream.lastFrameAt > 0 && stream.settledSeq < stream.sequence
            && now - stream.lastFrameAt > SETTLE_AFTER_FRAME_MS) {
          stream.settledSeq = stream.sequence;
          capture();
        }
      }, SETTLE_TICK_MS);
    } catch (err) {
      send({ type: "error", code: "attach", message: String((err && err.message) || err) });
      await stopStream(key);
    }
    return stream;
  }

`;
