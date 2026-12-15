import { z } from "zod";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod, mkdir, readFile, rm, writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { buildWorkerScript, WORKER_SCRIPT_VERSION } from "./worker-source";

const WorkerInfoSchema = z.object({
  port: z.number().int().positive(), pid: z.number(), nodeVersion: z.string(), version: z.string(),
});
export type WorkerInfo = z.infer<typeof WorkerInfoSchema>;

export interface StreamHandle {
  close(): void;
  readonly done: Promise<void>;
}

/** Injectable surface the controller and watcher talk to; tests supply fakes. */
export interface WorkerBridge {
  ensure(): Promise<WorkerInfo>;
  request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown>;
  openStream(
    query: Record<string, string | number>,
    onEvent: (event: unknown) => void,
    onError: (error: Error) => void,
    onClose?: () => void,
  ): StreamHandle;
  heartbeat(): Promise<void>;
  dispose(): Promise<void>;
}

export interface WorkerBridgeOptions {
  /** Absolute ego-browser path; empty resolves from PATH. Read lazily when a function. */
  egoBrowserPath?: string | (() => string);
  /** Runtime directory for config/ready/worker files. Defaults under PASEO_HOME. */
  runtimeDir?: string;
  idleTimeoutMs?: number;
  /** Poll interval for the ready file, ms. */
  readyPollMs?: number;
  readyTimeoutMs?: number;
  spawnImpl?: (command: string, args: string[], options: {
    detached: boolean; stdio: "ignore"; env: NodeJS.ProcessEnv;
  }) => ChildProcess;
  fetchImpl?: typeof fetch;
}

const IDLE_TIMEOUT_MS = 90_000;
const READY_TIMEOUT_MS = 20_000;
const READY_POLL_MS = 100;
const HEARTBEAT_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 3_000;

function defaultRuntimeDir(): string {
  const home = process.env.PASEO_HOME || join(process.env.HOME || ".", ".paseo");
  return join(home, "plugin-data", "ego-mobile", "runtime");
}

function isRetryableNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ECONNRESET|fetch failed|ECONNREFUSED|socket hang up/i.test(message);
}

/** AbortSignal.timeout is not in every type environment; build one manually. */
function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer === "object" && timer && "unref" in timer) timer.unref();
  return controller.signal;
}

export function createWorkerBridge(options: WorkerBridgeOptions = {}): WorkerBridge {
  const runtimeDir = options.runtimeDir || defaultRuntimeDir();
  const configPath = join(runtimeDir, "worker-config.json");
  const readyPath = join(runtimeDir, "worker-ready.json");
  const workerPath = join(runtimeDir, "worker.mjs");
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const spawnImpl = options.spawnImpl ?? ((command, args, opts) => spawn(command, args, opts));
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));

  let token = "";
  let info: WorkerInfo | null = null;
  let child: ChildProcess | null = null;
  let starting: Promise<WorkerInfo> | null = null;
  let disposed = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const activeStreams = new Set<AbortController>();

  async function ensureRuntime(): Promise<void> {
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    await chmod(runtimeDir, 0o700).catch(() => {});
  }

  async function writeWorkerFiles(): Promise<void> {
    await ensureRuntime();
    token = randomBytes(24).toString("hex");
    await writeFile(workerPath, buildWorkerScript(), { mode: 0o600 });
    await rm(readyPath, { force: true });
    await writeFile(configPath, JSON.stringify({
      host: "127.0.0.1",
      token,
      readyPath,
      parentPid: process.pid,
      idleTimeoutMs,
      scriptVersion: WORKER_SCRIPT_VERSION,
    }), { mode: 0o600 });
    await chmod(configPath, 0o600).catch(() => {});
  }

  async function waitForReady(): Promise<WorkerInfo> {
    const deadline = Date.now() + (options.readyTimeoutMs ?? READY_TIMEOUT_MS);
    for (;;) {
      if (disposed) throw new Error("ego-mobile worker disposed while starting");
      if (child && child.exitCode !== null && child.exitCode !== undefined) {
        throw new Error("ego-browser exited before ready (code " + child.exitCode + ")");
      }
      if (existsSync(readyPath)) {
        try {
          return WorkerInfoSchema.parse(JSON.parse(await readFile(readyPath, "utf8")));
        } catch { /* partial write, retry */ }
      }
      if (Date.now() > deadline) throw new Error("ego-mobile worker ready timeout");
      await new Promise((resolve) => setTimeout(resolve, options.readyPollMs ?? READY_POLL_MS));
    }
  }

  async function start(): Promise<WorkerInfo> {
    if (info) return info;
    if (starting) return starting;
    starting = (async () => {
      const configured = typeof options.egoBrowserPath === "function"
        ? options.egoBrowserPath() : options.egoBrowserPath;
      const bin = configured && configured.trim() ? configured.trim() : "ego-browser";
      await writeWorkerFiles();
      const script = 'globalThis.__EGO_MOBILE_CONFIG=' + JSON.stringify(configPath)
        + '; await import("file://' + workerPath + '");';
      child = spawnImpl(bin, ["nodejs", "-e", script], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.on("exit", () => {
        info = null;
        child = null;
      });
      info = await waitForReady();
      await chmod(readyPath, 0o600).catch(() => {});
      if (!heartbeatTimer) {
        heartbeatTimer = setInterval(() => {
          void request("POST", "/heartbeat").catch(() => {});
        }, HEARTBEAT_MS);
      }
      return info;
    })();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  function baseUrl(current: WorkerInfo): string {
    return "http://127.0.0.1:" + current.port;
  }

  async function once(method: "GET" | "POST", path: string, body: unknown): Promise<unknown> {
    const current = await start();
    const headers: Record<string, string> = {
      Authorization: "Bearer " + token,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetchImpl(baseUrl(current) + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: timeoutSignal(15_000),
    });
    const text = await response.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { error: text }; }
    if (!response.ok) {
      const error = z.object({ error: z.string() }).safeParse(parsed);
      throw new Error(error.success ? error.data.error : "HTTP " + response.status);
    }
    return parsed;
  }

  async function request(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    try {
      return await once(method, path, body);
    } catch (error) {
      // G9: one retry for idempotent reads after a keep-alive race.
      if (method === "GET" && isRetryableNetworkError(error)) {
        info = null;
        return await once(method, path, body);
      }
      throw error;
    }
  }

  function openStream(
    query: Record<string, string | number>,
    onEvent: (event: unknown) => void,
    onError: (error: Error) => void,
    onClose?: () => void,
  ): StreamHandle {
    const controller = new AbortController();
    activeStreams.add(controller);
    const done = (async () => {
      try {
        const current = await start();
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) {
          params.set(key, String(value));
        }
        const response = await fetchImpl(baseUrl(current) + "/events?" + params.toString(), {
          headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error("stream HTTP " + response.status);
        }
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
                try { onEvent(JSON.parse(line.slice(6))); } catch { /* ignore partial */ }
              }
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) onError(error instanceof Error ? error : new Error(String(error)));
      } finally {
        activeStreams.delete(controller);
        if (onClose) onClose();
      }
    })();
    return {
      close() { controller.abort(); },
      done,
    };
  }

  async function heartbeat(): Promise<void> {
    await request("POST", "/heartbeat");
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    for (const controller of activeStreams) controller.abort();
    activeStreams.clear();
    if (info && child) {
      try {
        await fetchImpl(baseUrl(info) + "/shutdown", {
          method: "POST",
          headers: { Authorization: "Bearer " + token },
          signal: timeoutSignal(SHUTDOWN_TIMEOUT_MS),
        });
      } catch { /* watchdog covers a dead worker */ }
      const exited = await Promise.race([
        new Promise<boolean>((resolve) => {
          if (!child) return resolve(true);
          child.once("exit", () => resolve(true));
          setTimeout(() => resolve(false), SHUTDOWN_TIMEOUT_MS);
        }),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), SHUTDOWN_TIMEOUT_MS)),
      ]);
      if (!exited && child) {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }
    }
    info = null;
    child = null;
    await rm(configPath, { force: true }).catch(() => {});
    await rm(readyPath, { force: true }).catch(() => {});
    await rm(workerPath, { force: true }).catch(() => {});
  }

  return { ensure: start, request, openStream, heartbeat, dispose };
}

/** Resolve a usable ego-browser binary path, or null when not installed. */
export async function resolveEgoBrowserPath(
  configured: string,
  accessImpl: (path: string, mode: number) => Promise<void>,
): Promise<string | null> {
  const candidate = configured.trim();
  if (candidate) {
    try {
      await accessImpl(candidate, 1);
      return candidate;
    } catch { /* fall through to PATH */ }
  }
  const { execFileSync } = await import("node:child_process");
  try {
    const found = execFileSync("which", ["ego-browser"], { encoding: "utf8" }).trim();
    return found || null;
  } catch {
    return null;
  }
}
