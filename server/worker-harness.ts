import { z } from "zod";
import { EgoStreamEventSchema } from "../shared/contracts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerScript } from "./worker-source";

const script = buildWorkerScript();

// --- Behavioral harness -----------------------------------------------------
//
// The generated worker runs inside "ego-browser nodejs" with a globalThis.ego
// API. These tests spawn the real script under plain node with a fake ego and
// drive its loopback HTTP/SSE surface, so frame dimensions, settle timing and
// emulation state are verified end to end rather than by regex alone.

export interface WorkerEvent {
  type: string;
  sequence?: number;
  width?: number;
  height?: number;
  dataBase64?: string;
  emulation?: string | null;
  [key: string]: unknown;
}

interface CdpCall {
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string | null;
}

interface FakeWorker {
  child: ChildProcess;
  dir: string;
  token: string;
  base: string;
  calls(): CdpCall[];
  count(method: string): number;
  emitFrame(data: string, metadata?: Record<string, unknown>): void;
  hold(method: string): Promise<void>;
  release(method: string): Promise<void>;
  request(method: "GET" | "POST", path: string, data?: unknown): Promise<{ status: number; body: unknown }>;
  openSse(query: string, events: WorkerEvent[]): { close(): void };
  dispose(): void;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  message = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + message);
    await sleep(25);
  }
}

function fakeEgoPreamble(configPath: string, workerPath: string, callsPath: string): string {
  return `
import { appendFileSync } from "node:fs";
const callsPath = ${JSON.stringify(callsPath)};
let shot = 0;
let focused = null;
let blocked = null;
const heldMethods = new Set();
const heldResponses = new Map();
function field(x) {
  const element = [
    { tagName: "INPUT", type: "PASSWORD", placeholder: "PIN" },
    { tagName: "INPUT", type: "email", placeholder: "a".repeat(80) },
    { tagName: "TEXTAREA", placeholder: "" },
    { tagName: "INPUT", type: "checkbox" },
    { tagName: "DIV", isContentEditable: true },
    { tagName: "INPUT", type: "text" },
    { tagName: "BUTTON" },
  ][x];
  if (!element) return null;
  Object.defineProperty(element, "value", { get() { throw Error("Forbidden field read"); } });
  return { shadowRoot: { activeElement: { shadowRoot: { activeElement: element } } } };
}
globalThis.ego = {
  async useTaskSpace() {},
  async listTabs() {
    return { tabs: [{ targetId: "t1", title: "Tab", url: "https://example.test/", active: true }] };
  },
  async listTaskSpaces() {
    return { taskSpaces: [{ id: 1, name: "space", ownership: "agent" }] };
  },
  async getBrowserVersion() { return { currentVersion: "0.6.5" }; },
  async createTaskSpace(name) { return { id: 2, name: String(name) }; },
  async createTab(url) { return { targetId: "t2", url: url || "" }; },
  async closeTaskSpace() { return {}; },
  async setAgentTaskState() {},
  sendCDPMessage(spaceId, json) {
    const msg = JSON.parse(json);
    appendFileSync(callsPath, JSON.stringify({
      method: msg.method, params: msg.params || {}, sessionId: msg.sessionId ?? null,
    }) + "\\n");
    queueMicrotask(() => {
      let result = {};
      if (msg.method === "Target.attachToTarget") result = { sessionId: "sess-1" };
      else if (msg.method === "Page.getLayoutMetrics") {
        result = {
          cssLayoutViewport: { clientWidth: 800, clientHeight: 600 },
          layoutViewport: { clientWidth: 800, clientHeight: 600 },
        };
      } else if (msg.method === "Page.captureScreenshot") {
        // Deliberately NO metadata: this is the root-cause payload shape.
        result = { data: "SHOT" + (++shot) };
      } else if (msg.method === "Input.dispatchMouseEvent" && msg.params.type === "mouseReleased") {
        focused = field(msg.params.x);
        if (msg.params.x === 99) {
          blocked = msg.id;
          globalThis.ego.onCDPMessage({
            method: "Page.javascriptDialogOpening", sessionId: msg.sessionId,
            params: { type: "confirm", message: "Continue?" },
          });
          return;
        }
      } else if (msg.method === "Page.handleJavaScriptDialog" && blocked !== null) {
        globalThis.ego.onCDPMessage({ method: "Page.javascriptDialogClosed", sessionId: msg.sessionId });
        globalThis.ego.onCDPMessage({ id: blocked, result: {} });
        blocked = null;
      } else if (msg.method === "Runtime.evaluate" && msg.params.expression.includes("activeElement")) {
        const inspect = Function("document", "return " + msg.params.expression);
        result = { result: { value: inspect({ activeElement: focused }) } };
      } else if (msg.method === "Runtime.evaluate") {
        result = { result: { value: JSON.stringify({ href: "https://example.test/", title: "Tab" }) } };
      } else if (msg.method === "Page.getNavigationHistory") {
        result = { currentIndex: 0, entries: [{}, {}] };
      }
      const deliver = () => globalThis.ego.onCDPMessage({ id: msg.id, result });
      if (heldMethods.has(msg.method)) {
        const list = heldResponses.get(msg.method) || [];
        list.push(deliver);
        heldResponses.set(msg.method, list);
        return;
      }
      deliver();
    });
  },
};
globalThis.__EGO_MOBILE_CONFIG = ${JSON.stringify(configPath)};
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (chunk) => {
  buf += String(chunk);
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.cmd === "frame") {
      globalThis.ego.onCDPMessage({
        sessionId: "sess-1",
        method: "Page.screencastFrame",
        params: {
          data: cmd.data,
          sessionId: "sess-1",
          metadata: cmd.metadata || { mimeType: "image/webp", deviceWidth: 0, deviceHeight: 0 },
        },
      });
    } else if (cmd.cmd === "hold") {
      heldMethods.add(cmd.method);
      process.stdout.write("HOLD_ACK:" + cmd.method + "\\n");
    } else if (cmd.cmd === "release") {
      heldMethods.delete(cmd.method);
      const list = heldResponses.get(cmd.method) || [];
      heldResponses.delete(cmd.method);
      for (const deliver of list) deliver();
      process.stdout.write("RELEASE_ACK:" + cmd.method + "\\n");
    }
  }
});
await import(${JSON.stringify("file://" + workerPath)});
`;
}

export async function spawnFakeWorker(): Promise<FakeWorker> {
  const dir = mkdtempSync(join(tmpdir(), "ego-worker-behavior-"));
  const workerPath = join(dir, "worker.mjs");
  const configPath = join(dir, "config.json");
  const readyPath = join(dir, "ready.json");
  const callsPath = join(dir, "calls.log");
  const token = "test-token";
  writeFileSync(workerPath, script);
  writeFileSync(configPath, JSON.stringify({
    token, host: "127.0.0.1", readyPath, parentPid: 0, idleTimeoutMs: 90_000,
  }));
  const preamble = fakeEgoPreamble(configPath, workerPath, callsPath);
  const child = spawn(process.execPath, ["--input-type=module", "-e", preamble], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  const exit = new Promise<never>((_, reject) => {
    child.on("exit", (code) => reject(new Error("worker exited early (" + code + "): " + stderr)));
  });
  exit.catch(() => {}); // handled here if it fires after the race below
  await Promise.race([
    (async () => {
      const deadline = Date.now() + 10_000;
      while (!existsSync(readyPath)) {
        if (Date.now() > deadline) throw new Error("worker ready timeout: " + stderr);
        await sleep(25);
      }
    })(),
    exit,
  ]);
  const info = z.object({ port: z.number() }).parse(JSON.parse(readFileSync(readyPath, "utf8")));
  const base = "http://127.0.0.1:" + info.port;

  const calls = (): CdpCall[] => (existsSync(callsPath) ? readFileSync(callsPath, "utf8") : "")
    .split("\n").filter(Boolean).map((line) => z.object({ method: z.string(), params: z.record(z.string(), z.unknown()), sessionId: z.string().nullable() }).parse(JSON.parse(line)));

  return {
    child, dir, token, base, calls,
    count(method: string) {
      return calls().filter((call) => call.method === method).length;
    },
    emitFrame(data: string, metadata?: Record<string, unknown>) {
      child.stdin!.write(JSON.stringify({ cmd: "frame", data, metadata }) + "\n");
    },
    async hold(method: string) {
      const marker = `HOLD_ACK:${method}\n`;
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "hold", method }) + "\n");
      await waitFor(() => stdout.slice(before).includes(marker), 5000, "hold ack " + method);
    },
    async release(method: string) {
      const marker = `RELEASE_ACK:${method}\n`;
      const before = stdout.length;
      child.stdin!.write(JSON.stringify({ cmd: "release", method }) + "\n");
      await waitFor(() => stdout.slice(before).includes(marker), 5000, "release ack " + method);
    },
    async request(method, path, data) {
      const response = await fetch(base + path, {
        method, body: JSON.stringify(data),
        headers: { Authorization: "Bearer " + token },
      });
      const text = await response.text();
      let body: unknown = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = text; }
      return { status: response.status, body };
    },
    openSse(query: string, events: WorkerEvent[]) {
      const controller = new AbortController();
      void (async () => {
        try {
          const response = await fetch(base + "/events?" + query, {
            headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" },
            signal: controller.signal,
          });
          if (!response.body) return;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
              const part = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              for (const line of part.split("\n")) {
                if (line.startsWith("data: ")) {
                  try { events.push(EgoStreamEventSchema.parse(JSON.parse(line.slice(6)))); } catch { /* partial */ }
                }
              }
              boundary = buffer.indexOf("\n\n");
            }
          }
        } catch { /* aborted */ }
      })();
      return { close: () => controller.abort() };
    },
    dispose() {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
