/**
 * Generates the complete ES module worker script that runs inside
 * `ego-browser nodejs`. The worker owns every ego lite interaction:
 * CDP correlation, screencast streaming with immediate ACK, space mutex,
 * orphan-proof shutdown, and the loopback HTTP/SSE surface for the plugin
 * server. It never logs typed text, URLs, cookies, or page DOM.
 */

export const WORKER_SCRIPT_VERSION = 1;

export function buildWorkerScript(): string {
  return String.raw`
"use strict";
/* Ego Mobile worker v${WORKER_SCRIPT_VERSION}. Runs inside "ego-browser nodejs". */

const IDLE_CHECK_MS = 5000;
const CDP_TIMEOUT_MS = 15000;
const SETTLE_FIRST_MS = 180;
const SETTLE_AFTER_FRAME_MS = 280;
const SETTLE_TICK_MS = 100;

async function main() {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const http = await import("node:http");

  const ego = globalThis.ego;
  if (!ego || typeof ego.sendCDPMessage !== "function") {
    process.stderr.write("ego-mobile worker: ego API missing\n");
    process.exit(1);
  }
  const configPath = globalThis.__EGO_MOBILE_CONFIG;
  if (!configPath) {
    process.stderr.write("ego-mobile worker: __EGO_MOBILE_CONFIG missing\n");
    process.exit(1);
  }
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  const token = String(config.token || "");
  const host = String(config.host || "127.0.0.1");
  const readyPath = String(config.readyPath || "");
  const parentPid = Number(config.parentPid || 0);
  const idleTimeoutMs = Number(config.idleTimeoutMs || 90000);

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

  function sendCDP(spaceId, method, params, sessionId) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("CDP timeout: " + method));
      }, CDP_TIMEOUT_MS);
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

  // --- Serialized space mutex (G4/G5/G10) ----------------------------------
  let spaceMutex = Promise.resolve();
  function withSpace(spaceId, fn) {
    const run = spaceMutex.then(fn, fn);
    spaceMutex = run.catch(() => {});
    return run;
  }

  function ownershipCode(result) {
    return result && typeof result === "object" && result.error_code
      ? String(result.error_code) : null;
  }

  function normalizeTabs(result) {
    const list = Array.isArray(result) ? result
      : (result && Array.isArray(result.tabs)) ? result.tabs : [];
    return list.map((tab) => ({
      targetId: String(tab.targetId || ""),
      title: String(tab.title || ""),
      url: String(tab.url || ""),
      active: Boolean(tab.active),
      openedBy: tab.openedBy == null ? null : String(tab.openedBy),
    })).filter((tab) => tab.targetId);
  }

  function parseSpaceId(raw) {
    const n = Number(raw);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }

  function parseTargetId(raw) {
    const s = typeof raw === "string" ? raw.trim() : "";
    return s.length > 0 ? s : null;
  }

  const originalOwnerships = new Map();
  const activeEmulations = new Map();

  async function resolveTargetSessionUnlocked(spaceId, targetId) {
    const stream = streams.get(spaceId + ":" + targetId);
    if (stream && stream.sessionId) return stream.sessionId;
    await ego.useTaskSpace(spaceId);
    const tabs = normalizeTabs(await ego.listTabs());
    if (!tabs.some((tab) => tab.targetId === targetId)) {
      return null;
    }
    const attached = await sendCDP(spaceId, "Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return attached && attached.sessionId ? String(attached.sessionId) : undefined;
  }

  async function clearSpaceEmulationsUnlocked(spaceId) {
    for (const [key, entry] of [...activeEmulations.entries()]) {
      if (entry.spaceId !== spaceId) continue;
      await sendCDP(spaceId, "Emulation.clearDeviceMetricsOverride", {}, entry.sessionId)
        .catch(() => {});
      activeEmulations.delete(key);
    }
  }

  async function findSpace(spaceId) {
    const result = await ego.listTaskSpaces();
    const spaces = (result && result.taskSpaces) || [];
    return spaces.find((space) => Number(space.id) === Number(spaceId)) || null;
  }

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

    const sendState = () => sendCDP(spaceId, "Runtime.evaluate", {
      expression: "JSON.stringify({ href: location.href, title: document.title })",
      returnByValue: true,
    }, stream.sessionId).then((result) => {
      let info = {};
      try {
        const value = result && result.result && result.result.value;
        if (typeof value === "string") info = JSON.parse(value);
      } catch {}
      return sendCDP(spaceId, "Page.getNavigationHistory", {}, stream.sessionId)
        .catch(() => null).then((history) => {
          send({
            type: "state",
            url: String(info.href || ""),
            title: String(info.title || ""),
            canGoBack: Boolean(history && history.currentIndex > 0),
            canGoForward: Boolean(history && history.currentIndex < history.entries.length - 1),
            tabs: [],
            activeTargetId: targetId,
            dialog: stream.dialog || null,
            emulation: stream.emulation || null,
            controlled: true,
            ownership: "agent",
          });
        });
    }).catch(() => {});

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
          kind: String(params.type || "alert"),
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

    try {
      const attached = await sendCDP(spaceId, "Target.attachToTarget", {
        targetId, flatten: true,
      });
      stream.sessionId = attached && attached.sessionId;
      await sendCDP(spaceId, "Page.enable", {}, stream.sessionId);
      stream.attachAt = Date.now();
      await sendCDP(spaceId, "Page.startScreencast", {
        format, quality,
        maxWidth: maxWidth || 100000,
        maxHeight: maxHeight || 100000,
        everyNthFrame: 1,
      }, stream.sessionId);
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

  // --- HTTP surface ---------------------------------------------------------
  function sendJson(res, status, value) {
    const body = JSON.stringify(value);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text ? JSON.parse(text) : {});
        } catch (err) { reject(err); }
      });
      req.on("error", reject);
    });
  }

  let lastActivity = Date.now();

  const server = http.createServer(async (req, res) => {
    try {
      lastActivity = Date.now();
      const url = new URL(req.url || "/", "http://" + host);
      const auth = String(req.headers.authorization || "");
      if (auth !== "Bearer " + token) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const method = req.method || "GET";
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/ping") {
        sendJson(res, 200, { ok: true, nodeVersion: process.version, pid: process.pid });
        return;
      }
      if (method === "POST" && pathname === "/shutdown") {
        sendJson(res, 200, { ok: true });
        for (const key of [...streams.keys()]) await stopStream(key);
        server.close();
        setTimeout(() => process.exit(0), 50).unref();
        return;
      }
      if (method === "POST" && pathname === "/heartbeat") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (method === "GET" && pathname === "/spaces") {
        const result = await ego.listTaskSpaces();
        const spaces = ((result && result.taskSpaces) || []).map((space) => ({
          id: Number(space.id),
          name: String(space.name || ""),
          ownership: String(space.ownership || "agent"),
          profileId: space.profileId == null ? null : String(space.profileId),
          profileName: space.profileName == null ? null : String(space.profileName),
          recentTabTitles: Array.isArray(space.recentTabTitles)
            ? space.recentTabTitles.map(String) : [],
          pinned: Boolean(space.pinned),
        }));
        sendJson(res, 200, { spaces });
        return;
      }
      if (method === "GET" && pathname === "/profiles") {
        const result = await ego.listProfiles();
        const list = Array.isArray(result) ? result
          : (result && Array.isArray(result.profiles)) ? result.profiles : [];
        sendJson(res, 200, {
          profiles: list.map((profile) => ({
            id: String(profile.id), name: String(profile.name || profile.id),
          })),
        });
        return;
      }
      if (method === "GET" && pathname === "/tabs") {
        const spaceId = parseSpaceId(url.searchParams.get("spaceId"));
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const result = await withSpace(spaceId, async () => {
          await ego.useTaskSpace(spaceId);
          return ego.listTabs();
        });
        const tabs = normalizeTabs(result);
        sendJson(res, 200, {
          tabs,
          activeTargetId: (tabs.find((tab) => tab.active) || {}).targetId || null,
        });
        return;
      }
      if (method === "POST" && pathname === "/space/create") {
        const body = await readBody(req);
        const name = String(body.name || ("Ego Mobile " + new Date().toISOString()));
        const profileId = typeof body.profileId === "string" ? body.profileId.trim() : "";
        const result = profileId
          ? await ego.createTaskSpace(name, profileId)
          : await ego.createTaskSpace(name);
        const code = ownershipCode(result);
        if (code) { sendJson(res, 409, { error: code }); return; }
        const id = Number(result && (result.id ?? result.spaceId)) || 0;
        if (!id) { sendJson(res, 502, { error: "createTaskSpace returned no space id" }); return; }
        sendJson(res, 200, { space: {
          id,
          name: (result && result.name) ? String(result.name) : name,
          ownership: "agent",
          recentTabTitles: [],
        } });
        return;
      }
      if (method === "POST" && pathname === "/space/control") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const action = String(body.action || "");
        const releaseMode = String(body.releaseMode || "restore");
        if (action === "take") {
          const outcome = await withSpace(spaceId, async () => {
            const space = await findSpace(spaceId);
            const ownership = space ? String(space.ownership || "agent") : "agent";
            if (!originalOwnerships.has(spaceId)) {
              originalOwnerships.set(spaceId, ownership);
            }
            let result = null;
            if (ownership === "agentDelegatedToUser") {
              result = await ego.takeOverTaskSpace(spaceId);
            } else if (ownership === "user") {
              result = await ego.claimTaskSpace(spaceId);
            }
            const code = ownershipCode(result);
            if (code) return { status: 409, body: { error: code } };
            try { await ego.setAgentTaskState("Ego Mobile"); } catch {}
            return { status: 200, body: { ok: true, ownership: "agent" } };
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }
        if (action === "release") {
          const outcome = await withSpace(spaceId, async () => {
            await clearSpaceEmulationsUnlocked(spaceId);
            const space = await findSpace(spaceId);
            const currentOwnership = space ? String(space.ownership || "agent") : "agent";
            const original = originalOwnerships.get(spaceId) ?? currentOwnership;
            let result = null;
            if (releaseMode === "restore" && original === "agentDelegatedToUser") {
              result = await ego.handOffTaskSpace(spaceId);
            } else if (releaseMode === "keep_user" || original === "user") {
              result = await ego.completeTaskSpace(spaceId);
            } else if (releaseMode === "hand_to_agent" || original === "agent") {
              result = await ego.completeTaskSpace(spaceId);
            } else {
              result = await ego.handOffTaskSpace(spaceId);
            }
            const code = ownershipCode(result);
            if (code && code !== "EGO_TASK_SPACE_NOT_FOUND") {
              return { status: 409, body: { error: code } };
            }
            originalOwnerships.delete(spaceId);
            const updated = await findSpace(spaceId);
            const verifiedOwnership = updated ? String(updated.ownership || "agent") : "agent";
            return { status: 200, body: { ok: true, ownership: verifiedOwnership } };
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }
        sendJson(res, 400, { error: "bad action" });
        return;
      }
      if (method === "POST" && pathname === "/space/close") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        for (const key of [...streams.keys()]) {
          if (key.indexOf(spaceId + ":") === 0) await stopStream(key);
        }
        const result = await withSpace(spaceId, async () => {
          await clearSpaceEmulationsUnlocked(spaceId);
          originalOwnerships.delete(spaceId);
          return ego.closeTaskSpace(spaceId);
        });
        const code = ownershipCode(result);
        // G10: a missing space on close is success, not failure.
        sendJson(res, 200, { ok: !code || code === "EGO_TASK_SPACE_NOT_FOUND" });
        return;
      }
      if (method === "POST" && pathname === "/tab/create") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const urlArg = body.url ? String(body.url) : undefined;
        const result = await withSpace(spaceId, async () => {
          await ego.useTaskSpace(spaceId);
          return urlArg === undefined ? ego.createTab() : ego.createTab(urlArg);
        });
        const targetId = String((result && result.targetId) || "");
        sendJson(res, 200, { targetId: targetId || null });
        return;
      }
      if (method === "POST" && pathname === "/tab/action") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        const targetId = parseTargetId(body.targetId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        if (targetId === null) { sendJson(res, 400, { error: "invalid targetId" }); return; }
        const action = String(body.action || "");
        const tabs = await withSpace(spaceId, async () => {
          await ego.useTaskSpace(spaceId);
          if (action === "activate") {
            await sendCDP(spaceId, "Target.activateTarget", { targetId }).catch(() => {});
          } else if (action === "close") {
            await sendCDP(spaceId, "Target.closeTarget", { targetId }).catch(() => {});
            for (const key of [...streams.keys()]) {
              if (key === spaceId + ":" + targetId) await stopStream(key);
            }
            activeEmulations.delete(spaceId + ":" + targetId);
          }
          return normalizeTabs(await ego.listTabs());
        });
        sendJson(res, 200, {
          tabs,
          activeTargetId: (tabs.find((tab) => tab.active) || {}).targetId || null,
        });
        return;
      }
      if (method === "POST" && pathname === "/cdp") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const methodName = String(body.method || "");
        const targetId = body.targetId !== undefined ? parseTargetId(body.targetId) : null;
        if (body.targetId !== undefined && targetId === null) {
          sendJson(res, 400, { error: "invalid targetId" });
          return;
        }
        const outcome = await withSpace(spaceId, async () => {
          let sessionId = body.sessionId;
          if (targetId !== null) {
            sessionId = await resolveTargetSessionUnlocked(spaceId, targetId);
            if (sessionId === null) {
              return { status: 404, body: { error: "target_not_in_space" } };
            }
          } else {
            await ego.useTaskSpace(spaceId);
          }
          const result = await sendCDP(spaceId, methodName, body.params || {}, sessionId);
          return { status: 200, body: { result: result === undefined ? null : result } };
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
        const key = spaceId + ":" + targetId;
        const outcome = await withSpace(spaceId, async () => {
          const sessionId = await resolveTargetSessionUnlocked(spaceId, targetId);
          if (sessionId === null) {
            return { status: 404, body: { error: "target_not_in_space" } };
          }
          if (preset === "mobile") {
            await sendCDP(spaceId, "Emulation.setDeviceMetricsOverride", {
              width: 390, height: 844, deviceScaleFactor: 2, mobile: true,
            }, sessionId);
            activeEmulations.set(key, { spaceId, targetId, sessionId, preset: "mobile" });
            const stream = streams.get(key);
            if (stream) {
              stream.emulation = "mobile";
              stream.lastWidth = 390;
              stream.lastHeight = 844;
              stream.sendState();
              stream.capture();
            }
          } else {
            await sendCDP(spaceId, "Emulation.clearDeviceMetricsOverride", {}, sessionId)
              .catch(() => {});
            activeEmulations.delete(key);
            const stream = streams.get(key);
            if (stream) {
              stream.emulation = "desktop";
              // Reset so the next capture re-reads real CSS viewport dimensions.
              stream.lastWidth = 0;
              stream.lastHeight = 0;
              stream.sendState();
              stream.capture();
            }
          }
          return { status: 200, body: { ok: true, preset } };
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      if (method === "GET" && pathname === "/events") {
        const spaceId = parseSpaceId(url.searchParams.get("spaceId"));
        const targetId = parseTargetId(url.searchParams.get("targetId"));
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        if (targetId === null) { sendJson(res, 400, { error: "invalid targetId" }); return; }
        const format = url.searchParams.get("format") === "jpeg" ? "jpeg" : "webp";
        const quality = Math.min(100, Math.max(1, Number(url.searchParams.get("quality")) || 60));
        const maxWidth = Number(url.searchParams.get("maxWidth")) || 0;
        const maxHeight = Number(url.searchParams.get("maxHeight")) || 0;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(": connected\n\n");
        const stream = await openStream(spaceId, targetId, format, quality, maxWidth, maxHeight, res);
        req.on("close", () => { stopStream(stream.key); });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      try {
        sendJson(res, 500, { error: String((err && err.message) || err) });
      } catch {}
    }
  });
  server.keepAliveTimeout = 120000;

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;

  // Atomic ready file (0600 handled by the manager via umask-safe write here).
  if (readyPath) {
    const info = await ego.getBrowserVersion();
    const tmp = readyPath + ".tmp";
    await fs.writeFile(tmp, JSON.stringify({
      port,
      pid: process.pid,
      nodeVersion: process.version,
      version: String((info && info.currentVersion) || ""),
    }), { mode: 0o600 });
    await fs.rename(tmp, readyPath);
  }

  // Orphan-proof watchdog (G6): parent liveness plus idle timeout.
  const watchdog = setInterval(() => {
    if (parentPid > 0) {
      try {
        process.kill(parentPid, 0);
      } catch (err) {
        if (err && err.code === "ESRCH") {
          clearInterval(watchdog);
          for (const key of [...streams.keys()]) void stopStream(key);
          server.close();
          process.exit(0);
        }
      }
    }
    if (Date.now() - lastActivity > idleTimeoutMs) {
      clearInterval(watchdog);
      for (const key of [...streams.keys()]) void stopStream(key);
      server.close();
      process.exit(0);
    }
  }, IDLE_CHECK_MS);

  process.on("SIGTERM", () => {
    clearInterval(watchdog);
    for (const key of [...streams.keys()]) void stopStream(key);
    server.close();
    process.exit(0);
  });
}

main().catch((err) => {
  process.stderr.write("ego-mobile worker failed: " + String((err && err.message) || err) + "\n");
  process.exit(1);
});
`;
}