import { cdpSource, targetRoutes } from "./worker-targets";
import { formHelpersSource, formRoutes } from "./worker-form";
import { spaceRoutes } from "./worker-spaces";
import { streamSource } from "./worker-stream";
/**
 * Generates the complete ES module worker script that runs inside
 * `ego-browser nodejs`. The worker owns every ego lite interaction:
 * CDP correlation, screencast streaming with immediate ACK, space mutex,
 * orphan-proof shutdown, and the loopback HTTP/SSE surface for the plugin
 * server. It never logs typed text, URLs, cookies, or page DOM.
 */

export const WORKER_SCRIPT_VERSION = 11;

const inputTypes = ["password", "email", "url", "number", "search", "tel"];

// This expression runs in the page. Only field metadata leaves the execution context.
const focusExpression = String.raw`(() => {
  let el = document.activeElement;
  for (let depth = 0; el && depth < 8; depth += 1) {
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    if (String(el.tagName || "").toUpperCase() === "IFRAME") {
      try {
        const inner = el.contentDocument && el.contentDocument.activeElement;
        if (inner && inner !== el) {
          el = inner;
          continue;
        }
      } catch {}
    }
    break;
  }
  const type = el?.tagName === "INPUT" ? String(el.type || "text").toLowerCase() : "text";
  const excluded = ["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color", "hidden"];
  const editable = el?.tagName === "TEXTAREA" || el?.isContentEditable === true ||
    (el?.tagName === "INPUT" && !excluded.includes(type));
  if (editable && typeof el?.scrollIntoView === "function") {
    try { el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); } catch {}
  }
  const inputType = ${JSON.stringify(inputTypes)}.includes(type) ? type : "text";
  const hint = el?.placeholder;
  const placeholder = typeof hint === "string" && hint.trim() ? hint.slice(0, 60) : null;
  return { editable, inputType, placeholder };
})()`;

export function buildWorkerScript(): string {
  return String.raw`
"use strict";
/* Ego Mobile worker v${WORKER_SCRIPT_VERSION}. Runs inside "ego-browser nodejs". */

const IDLE_CHECK_MS = 5000;
const CDP_TIMEOUT_MS = 8000;
const CONTROL_CDP_TIMEOUT_MS = 2000;
const CLEANUP_CDP_TIMEOUT_MS = 1500;
const NAVIGATION_CDP_TIMEOUT_MS = 3500;
const INPUT_CDP_TIMEOUT_MS = 4000;
const MAX_PENDING_INPUTS = 8;
const DIALOG_PROBE_TIMEOUT_MS = 2500;
const DIALOG_LIVENESS_TIMEOUT_MS = 400;
const PAGE_ENABLE_TIMEOUT_MS = 2000;
const EMULATION_TIMEOUT_MS = 2500;
const SETTLE_FIRST_MS = 180;
const SETTLE_AFTER_FRAME_MS = 240;
const NUDGE_CAPTURE_MS = 80;
const MAX_BODY_BYTES = 256 * 1024;

const ALLOWED_CDP_METHODS = new Set([
  "Page.navigate",
  "Page.getNavigationHistory",
  "Page.navigateToHistoryEntry",
  "Page.reload",
  "Input.dispatchMouseEvent",
  "Input.insertText",
  "Input.dispatchKeyEvent",
  "Page.handleJavaScriptDialog",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.clearDeviceMetricsOverride",
]);

class BodyTooLargeError extends Error {
  constructor() { super("payload_too_large"); }
}

class InvalidJsonError extends Error {
  constructor() { super("invalid_json"); }
}

async function main() {
  const crypto = await import("node:crypto");
  const fs = await import("node:fs/promises");
  const http = await import("node:http");

  const ego = globalThis.ego;
  if (!ego || typeof ego.sendCDPMessage !== "function") {
    process.stderr.write("ego-mobile worker: ego API missing\n");
    process.exit(1);
  }
  const metaConfig = (() => {
    try {
      return new URL(import.meta.url).searchParams.get("config") || "";
    } catch {
      return "";
    }
  })();
  const configPath = metaConfig || globalThis.__EGO_MOBILE_CONFIG || process.env.EGO_MOBILE_CONFIG;
  if (!configPath) {
    process.stderr.write("ego-mobile worker: EGO_MOBILE_CONFIG missing\n");
    process.exit(1);
  }
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  const token = String(config.token || "");
  if (!token) {
    process.stderr.write("ego-mobile worker: token missing\n");
    process.exit(1);
  }
  const host = String(config.host || "127.0.0.1");
  const readyPath = String(config.readyPath || "");
  const parentPid = Number(config.parentPid || 0);
  const idleTimeoutMs = Number(config.idleTimeoutMs || 90000);

  // --- Process-wide ego cursor mutex ---------------------------------------
  // ego.useTaskSpace selects a process-global cursor used by listTabs/createTab/
  // setAgentTaskState and 1-arg sendCDPMessage. Only those fast cursor-dependent
  // calls hold this lock; CDP work stays per-space.
  let egoCursorTail = Promise.resolve();
  function withEgoCursor(spaceId, fn) {
    void spaceId;
    const run = egoCursorTail.then(fn, fn);
    egoCursorTail = run.then(() => {}, () => {});
    return run;
  }
${cdpSource}
  // --- Per-space control mutex (G4/G5/G10) ---------------------------------
  const spaceLanes = new Map();
  function withSpace(spaceId, fn) {
    const key = String(spaceId);
    const previous = spaceLanes.get(key) || Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    spaceLanes.set(key, tail);
    tail.then(() => {
      if (spaceLanes.get(key) === tail) spaceLanes.delete(key);
    });
    return run;
  }

  // --- Bounded input lanes isolated from control mutex ---------------------
  // Inputs never acquire withSpace. A stalled CDP input can only delay later
  // inputs for the same space, never space control, tab actions, or other spaces.
  // Clearing bumps the lane epoch so multi-step input loops abort promptly while
  // the lane stays in the map until the in-flight CDP call settles (no overlap).
  const inputLanes = new Map();
  function clearInputLane(spaceId) {
    const key = String(spaceId);
    const lane = inputLanes.get(key);
    if (!lane) return;
    lane.epoch += 1;
    const dropped = [];
    if (lane.current) dropped.push(lane.current);
    dropped.push(...lane.queue.splice(0));
    for (const task of dropped) {
      for (const waiter of task.waiters) {
        waiter.resolve({ status: 409, body: { error: "space_control_changed" } });
      }
      task.waiters.length = 0;
    }
    if (!lane.running && inputLanes.get(key) === lane) inputLanes.delete(key);
  }
  function enqueueInput(spaceId, task) {
    const key = String(spaceId);
    let lane = inputLanes.get(key);
    if (!lane) {
      lane = { running: false, current: null, epoch: 0, queue: [] };
      inputLanes.set(key, lane);
    }
    return new Promise((resolve, reject) => {
      const tail = lane.queue[lane.queue.length - 1];
      if (task.continuous && tail && tail.continuous
          && tail.mergeKey === task.mergeKey && task.merge && tail.merge) {
        tail.payload = task.merge(tail.payload, task.payload);
        tail.waiters.push({ resolve, reject });
        return;
      }
      if (lane.queue.length >= MAX_PENDING_INPUTS) {
        resolve({ status: 429, body: { error: "input_overloaded" } });
        return;
      }
      lane.queue.push({
        continuous: Boolean(task.continuous),
        mergeKey: task.mergeKey || "",
        merge: task.merge || null,
        payload: task.payload,
        run: task.run,
        waiters: [{ resolve, reject }],
      });
      pumpInputLane(key, lane);
    });
  }
  function pumpInputLane(key, lane) {
    if (lane.running) return;
    const next = lane.queue.shift();
    if (!next) {
      if (inputLanes.get(key) === lane) inputLanes.delete(key);
      return;
    }
    lane.running = true;
    lane.current = next;
    const taskEpoch = lane.epoch;
    const context = { isAborted: () => lane.epoch !== taskEpoch };
    Promise.resolve()
      .then(() => next.run(next.payload, context))
      .then(
        (outcome) => {
          lane.running = false;
          lane.current = null;
          const resolved = outcome || { status: 200, body: { ok: true } };
          for (const waiter of next.waiters) waiter.resolve(resolved);
          next.waiters.length = 0;
          pumpInputLane(key, lane);
        },
        (error) => {
          lane.running = false;
          lane.current = null;
          for (const waiter of next.waiters) waiter.reject(error);
          next.waiters.length = 0;
          pumpInputLane(key, lane);
        },
      );
  }
  async function bestEffortCdp(promise) {
    try {
      return await promise;
    } catch {
      // Cleanup CDP failures must never wedge or reject the caller.
      return null;
    }
  }
  function isCdpTimeoutError(err) {
    return /CDP timeout/i.test(String((err && err.message) || err || ""));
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
    if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const n = Number(trimmed);
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    return null;
  }

  function parseTargetId(raw) {
    const s = typeof raw === "string" ? raw.trim() : "";
    return s.length > 0 ? s : null;
  }

  const originalOwnerships = new Map();
  const peekingSpaces = new Set();
  const activeEmulations = new Map();
  const openDialogs = new Map();
  const inFlightVerifiedTargets = new Map();
  let knownWaitingSpaces = false;

  function enterVerifiedTarget(key) {
    inFlightVerifiedTargets.set(key, (inFlightVerifiedTargets.get(key) || 0) + 1);
  }

  function leaveVerifiedTarget(key) {
    const next = (inFlightVerifiedTargets.get(key) || 0) - 1;
    if (next > 0) inFlightVerifiedTargets.set(key, next);
    else inFlightVerifiedTargets.delete(key);
  }

  async function probeJsThreadAlive(spaceId, sessionId) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: "1",
      returnByValue: true,
      silent: true,
    }, sessionId, DIALOG_LIVENESS_TIMEOUT_MS).catch(() => null);
    return Boolean(evaluation && !evaluation.exceptionDetails && evaluation.result?.value === 1);
  }

  async function resolveTargetSessionInfoUnlocked(spaceId, targetId) {
    const stream = streams.get(spaceId + ":" + targetId);
    if (stream && stream.sessionId) {
      return { sessionId: stream.sessionId, ephemeral: false };
    }
    const tabs = await withEgoCursor(spaceId, async () => {
      await ego.useTaskSpace(spaceId);
      return normalizeTabs(await ego.listTabs());
    });
    if (!tabs.some((tab) => tab.targetId === targetId)) {
      return null;
    }
    const attached = await sendCDP(spaceId, "Target.attachToTarget", {
      targetId,
      flatten: true,
    }, undefined, CONTROL_CDP_TIMEOUT_MS);
    const sessionId = attached && attached.sessionId ? String(attached.sessionId) : null;
    return sessionId ? { sessionId, ephemeral: true } : null;
  }

  async function clearSpaceEmulationsUnlocked(spaceId) {
    const entries = [...activeEmulations.entries()].filter(([, entry]) => entry.spaceId === spaceId);
    await Promise.all(entries.map(async ([key, entry]) => {
      await bestEffortCdp(sendCDP(
        spaceId, "Emulation.clearDeviceMetricsOverride", {}, entry.sessionId, EMULATION_TIMEOUT_MS,
      ));
      if (entry.ephemeral && entry.sessionId) {
        await bestEffortCdp(sendCDP(
          spaceId, "Target.detachFromTarget", { sessionId: entry.sessionId },
          undefined, CONTROL_CDP_TIMEOUT_MS,
        ));
      }
      activeEmulations.delete(key);
    }));
  }

  async function findSpace(spaceId) {
    const result = await ego.listTaskSpaces();
    const spaces = (result && result.taskSpaces) || [];
    return spaces.find((space) => Number(space.id) === Number(spaceId)) || null;
  }

  // Safe focus metadata probe: only field metadata leaves the page context,
  // never the field value. Navigation may destroy the context after input.
  const FOCUS_EXPRESSION = ${JSON.stringify(focusExpression)};
  const INPUT_TYPES = ${JSON.stringify(inputTypes)};
  async function probeFocusedInput(spaceId, session) {
    const evaluation = await sendCDP(spaceId, "Runtime.evaluate", {
      expression: FOCUS_EXPRESSION, returnByValue: true, silent: true,
    }, session, DIALOG_PROBE_TIMEOUT_MS).catch(() => null);
    const focus = evaluation?.result?.value;
    return {
      editable: focus?.editable === true,
      inputType: INPUT_TYPES.includes(focus?.inputType) ? focus.inputType : "text",
      placeholder: typeof focus?.placeholder === "string" ? focus.placeholder.slice(0, 60) || null : null,
    };
  }

${formHelpersSource}
${streamSource}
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

  function isAuthorized(headerValue) {
    if (!token || typeof headerValue !== "string") return false;
    const expected = "Bearer " + token;
    const actualBuf = Buffer.from(headerValue, "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    if (actualBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(actualBuf, expectedBuf);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let totalBytes = 0;
      let settled = false;
      req.on("data", (chunk) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          settled = true;
          req.pause();
          reject(new BodyTooLargeError());
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (settled) return;
        settled = true;
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve(text ? JSON.parse(text) : {});
        } catch {
          reject(new InvalidJsonError());
        }
      });
      req.on("error", (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
  }

  let lastActivity = Date.now();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://" + host);
      if (!isAuthorized(req.headers.authorization)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      const method = req.method || "GET";
      const pathname = url.pathname;
      const isPassivePoll = method === "GET" && pathname === "/spaces" && url.searchParams.get("passive") === "1";
      const isHeartbeat = method === "POST" && pathname === "/heartbeat";
      if (!isPassivePoll && !isHeartbeat) {
        lastActivity = Date.now();
      }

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
${spaceRoutes}
      if (method === "POST" && pathname === "/input/tap") {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "invalid tap" });
          return;
        }
        const spaceId = parseSpaceId(body.spaceId);
        const { x, y, clickCount } = body;
        const targetId = parseTargetId(body.targetId);
        if (spaceId === null || !targetId ||
            !Number.isFinite(x) || !Number.isFinite(y) || ![1, 2].includes(clickCount)) {
          sendJson(res, 400, { error: "invalid tap" });
          return;
        }
        const key = spaceId + ":" + targetId;
        const emptyFocus = { editable: false, inputType: "text", placeholder: null };
        const liveStream = streams.get(key);
        if (openDialogs.has(key) || liveStream?.dialog) {
          sendJson(res, 200, { ok: true, focusedInput: emptyFocus });
          return;
        }
        const outcome = await enqueueInput(spaceId, {
          continuous: false,
          mergeKey: "",
          merge: null,
          payload: null,
          run: async (payload, context) => {
            if (openDialogs.has(key) || streams.get(key)?.dialog) {
              return { status: 200, body: { ok: true, focusedInput: emptyFocus } };
            }
            try {
              const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
              if (!sessionInfo) return { status: 404, body: { error: "target_not_in_space" } };
              enterVerifiedTarget(key);
              try {
                // The first tap of a double tap already dispatched click 1 on its
                // release, so only this one press/release pair is sent, carrying
                // clickCount (2 for a double tap's second click).
                const mouse = { x, y, button: "left", clickCount };
                if (context.isAborted()) {
                  return { status: 409, body: { error: "space_control_changed" } };
                }
                await sendCDP(spaceId, "Input.dispatchMouseEvent",
                  { ...mouse, type: "mousePressed", buttons: 1 }, sessionInfo.sessionId, INPUT_CDP_TIMEOUT_MS);
                if (context.isAborted()) {
                  return { status: 409, body: { error: "space_control_changed" } };
                }
                await sendCDP(spaceId, "Input.dispatchMouseEvent",
                  { ...mouse, type: "mouseReleased", buttons: 0 }, sessionInfo.sessionId, INPUT_CDP_TIMEOUT_MS);
                if (context.isAborted()) {
                  return { status: 409, body: { error: "space_control_changed" } };
                }
                if (openDialogs.has(key) || streams.get(key)?.dialog) {
                  return { status: 200, body: { ok: true, focusedInput: emptyFocus } };
                }
                const focusedInput = await probeFocusedInput(spaceId, sessionInfo.sessionId);
                const stream = streams.get(key);
                if (stream && typeof stream.nudgeCapture === "function") {
                  stream.nudgeCapture();
                }
                return { status: 200, body: { ok: true, focusedInput } };
              } finally {
                leaveVerifiedTarget(key);
                await detachEphemeralSession(spaceId, sessionInfo);
              }
            } catch (err) {
              if (context.isAborted()) {
                return { status: 409, body: { error: "space_control_changed" } };
              }
              if (isCdpTimeoutError(err)) {
                return { status: 504, body: { error: "input_timeout" } };
              }
              return { status: 500, body: { error: "tap_failed" } };
            }
          },
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      if (method === "POST" && pathname === "/input/focus") {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "invalid focus probe" });
          return;
        }
        const spaceId = parseSpaceId(body.spaceId);
        const targetId = parseTargetId(body.targetId);
        if (spaceId === null || !targetId) {
          sendJson(res, 400, { error: "invalid focus probe" });
          return;
        }
        const key = spaceId + ":" + targetId;
        const emptyFocus = { editable: false, inputType: "text", placeholder: null };
        if (openDialogs.has(key) || streams.get(key)?.dialog) {
          sendJson(res, 200, { ok: true, focusedInput: emptyFocus });
          return;
        }
        const outcome = await enqueueInput(spaceId, {
          continuous: false,
          mergeKey: "",
          merge: null,
          payload: null,
          run: async () => {
            if (openDialogs.has(key) || streams.get(key)?.dialog) {
              return { status: 200, body: { ok: true, focusedInput: emptyFocus } };
            }
            try {
              const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
              if (!sessionInfo) return { status: 404, body: { error: "target_not_in_space" } };
              try {
                return { status: 200, body: { ok: true, focusedInput: await probeFocusedInput(spaceId, sessionInfo.sessionId) } };
              } finally {
                await detachEphemeralSession(spaceId, sessionInfo);
              }
            } catch {
              return { status: 200, body: { ok: true, focusedInput: emptyFocus } };
            }
          },
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
      if (method === "POST" && pathname === "/input/text-delta") {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "invalid text delta" });
          return;
        }
        const spaceId = parseSpaceId(body.spaceId);
        const targetId = parseTargetId(body.targetId);
        const deleteCount = body.deleteCount;
        const insertText = body.insertText;
        if (spaceId === null || !targetId ||
            typeof deleteCount !== "number" || !Number.isInteger(deleteCount) ||
            deleteCount < 0 || deleteCount > 200 ||
            typeof insertText !== "string" || insertText.length > 1000) {
          sendJson(res, 400, { error: "invalid text delta" });
          return;
        }
        const outcome = await enqueueInput(spaceId, {
          continuous: false,
          mergeKey: "",
          merge: null,
          payload: null,
          run: async (payload, context) => {
            try {
              const sessionInfo = await resolveTargetSessionInfoUnlocked(spaceId, targetId);
              if (!sessionInfo) return { status: 404, body: { error: "target_not_in_space" } };
              try {
                const backspaceKey = {
                  key: "Backspace",
                  code: "Backspace",
                  windowsVirtualKeyCode: 8,
                  nativeVirtualKeyCode: 8,
                };
                for (let i = 0; i < deleteCount; i += 1) {
                  if (context.isAborted()) {
                    return { status: 409, body: { error: "space_control_changed" } };
                  }
                  await sendCDP(spaceId, "Input.dispatchKeyEvent",
                    { type: "rawKeyDown", ...backspaceKey }, sessionInfo.sessionId, INPUT_CDP_TIMEOUT_MS);
                  if (context.isAborted()) {
                    return { status: 409, body: { error: "space_control_changed" } };
                  }
                  await sendCDP(spaceId, "Input.dispatchKeyEvent",
                    { type: "keyUp", ...backspaceKey }, sessionInfo.sessionId, INPUT_CDP_TIMEOUT_MS);
                }
                if (insertText.length > 0) {
                  if (context.isAborted()) {
                    return { status: 409, body: { error: "space_control_changed" } };
                  }
                  await sendCDP(spaceId, "Input.insertText",
                    { text: insertText }, sessionInfo.sessionId, INPUT_CDP_TIMEOUT_MS);
                }
                if (context.isAborted()) {
                  return { status: 409, body: { error: "space_control_changed" } };
                }
                if (deleteCount > 0 || insertText.length > 0) {
                  const stream = streams.get(spaceId + ":" + targetId);
                  if (stream && typeof stream.nudgeCapture === "function") {
                    stream.nudgeCapture();
                  }
                }
                return { status: 200, body: { ok: true } };
              } finally {
                await detachEphemeralSession(spaceId, sessionInfo);
              }
            } catch (err) {
              if (context.isAborted()) {
                return { status: 409, body: { error: "space_control_changed" } };
              }
              if (isCdpTimeoutError(err)) {
                return { status: 504, body: { error: "input_timeout" } };
              }
              // Never log or echo raw CDP errors that might contain user input.
              return { status: 500, body: { error: "text_delta_failed" } };
            }
          },
        });
        sendJson(res, outcome.status, outcome.body);
        return;
      }
${formRoutes}
${targetRoutes}
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      try {
        if (err instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: "payload_too_large" });
        } else if (err instanceof InvalidJsonError) {
          sendJson(res, 400, { error: "invalid_json" });
        } else {
          sendJson(res, 500, { error: String((err && err.message) || err) });
        }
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

  // Atomic ready file with randomUUID temp file and owner-only permissions.
  if (readyPath) {
    const info = await ego.getBrowserVersion();
    const tmp = readyPath + "." + crypto.randomUUID() + ".tmp";
    try {
      await fs.writeFile(tmp, JSON.stringify({
        port,
        pid: process.pid,
        nodeVersion: process.version,
        version: String((info && info.currentVersion) || ""),
      }), { flag: "wx", mode: 0o600 });
      await fs.chmod(tmp, 0o600).catch(() => {});
      await fs.rename(tmp, readyPath);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }

  // Orphan-proof watchdog (G6): parent liveness plus idle timeout.
  let watchdogChecking = false;
  const watchdog = setInterval(async () => {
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
    if (watchdogChecking) return;
    if (Date.now() - lastActivity > idleTimeoutMs) {
      if (streams.size > 0 || originalOwnerships.size > 0) {
        return;
      }
      watchdogChecking = true;
      try {
        const listed = await ego.listTaskSpaces().catch(() => null);
        const spaces = Array.isArray(listed?.taskSpaces) ? listed.taskSpaces : null;
        const hasWaiting = spaces
          ? spaces.some((space) => space && space.ownership === "agentDelegatedToUser")
          : knownWaitingSpaces;
        if (hasWaiting || streams.size > 0 || originalOwnerships.size > 0) {
          return;
        }
        if (Date.now() - lastActivity > idleTimeoutMs) {
          clearInterval(watchdog);
          for (const key of [...streams.keys()]) void stopStream(key);
          server.close();
          process.exit(0);
        }
      } finally {
        watchdogChecking = false;
      }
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
