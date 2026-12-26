import { z } from "zod";
import { spawnProcess, terminateProcess, type SpawnProcessOptions } from "@getpaseo/plugin/server";
import type { ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import {
  access, chmod, mkdir, readFile, rename, rm, stat, writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path, { join } from "node:path";
import type { Writable } from "node:stream";
import { resolvePluginDataDir } from "./plugin-paths";
import { buildWorkerScript, WORKER_SCRIPT_VERSION } from "./worker-source";

const WorkerInfoSchema = z.object({
  port: z.number().int().positive(),
  pid: z.number(),
  nodeVersion: z.string(),
  version: z.string(),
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

export interface SpawnedProcess {
  readonly stdin: Writable | null;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export interface WorkerBridgeOptions {
  /** Absolute ego-browser path; empty resolves dynamically. Read lazily when a function. */
  egoBrowserPath?: string | (() => string | null | Promise<string | null>);
  /** Runtime directory for config/ready/worker files. Defaults under plugin data directory. */
  runtimeDir?: string;
  idleTimeoutMs?: number;
  /** Poll interval for the ready file, ms. */
  readyPollMs?: number;
  readyTimeoutMs?: number;
  spawnImpl?: (
    command: string,
    args: string[],
    options: SpawnProcessOptions,
  ) => SpawnedProcess;
  terminateImpl?: (child: SpawnedProcess, signal?: NodeJS.Signals) => Promise<void>;
  fetchImpl?: typeof fetch;
  /** Override default request timeout budget, ms. */
  requestTimeoutMs?: number;
  /** Override control-path request timeout budget, ms. */
  controlRequestTimeoutMs?: number;
  /** Override fast /ping and /heartbeat health probe timeout, ms. */
  healthProbeTimeoutMs?: number;
  /** Override SIGTERM -> SIGKILL escalation grace, ms. */
  terminationGraceMs?: number;
}

export interface ResolveEgoBrowserPathOptions {
  readonly accessImpl?: (filePath: string, mode: number) => Promise<void>;
  readonly isFileImpl?: (filePath: string) => Promise<boolean>;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
}

const IDLE_TIMEOUT_MILLISECONDS = 90_000;
const READY_TIMEOUT_MILLISECONDS = 20_000;
const READY_POLL_MILLISECONDS = 100;
const HEARTBEAT_INTERVAL_MILLISECONDS = 30_000;
const SHUTDOWN_TIMEOUT_MILLISECONDS = 3_000;
export const WORKER_REQUEST_TIMEOUTS = {
  defaultMs: 15_000,
  controlMs: 12_000,
  healthProbeMs: 1_500,
  terminationGraceMs: 1_500,
} as const;
const TOKEN_BYTE_LENGTH = 24;
const DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

const ALLOWED_WORKER_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "LANG",
  "LC_ALL",
  "SystemRoot",
  "ComSpec",
  "ProgramFiles",
  "NODE_EXTRA_CA_CERTS",
]);

const ALLOWED_WORKER_ENV_KEYS_UPPER = new Set(
  [...ALLOWED_WORKER_ENV_KEYS].map((key) => key.toUpperCase()),
);

function defaultRuntimeDir(): string {
  return join(resolvePluginDataDir(), "runtime");
}

function isRetryableNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ECONNRESET|fetch failed|ECONNREFUSED|socket hang up/i.test(message);
}

function timeoutSignal(milliseconds: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), milliseconds);
  if (typeof timer === "object" && timer && "unref" in timer) {
    timer.unref();
  }
  return controller.signal;
}

export function workerRequestTimeoutMs(
  requestPath: string,
  controlTimeoutMs: number = WORKER_REQUEST_TIMEOUTS.controlMs,
  defaultTimeoutMs: number = WORKER_REQUEST_TIMEOUTS.defaultMs,
  healthProbeTimeoutMs: number = WORKER_REQUEST_TIMEOUTS.healthProbeMs,
): number {
  if (requestPath === "/heartbeat" || requestPath === "/ping") {
    return healthProbeTimeoutMs;
  }
  if (
    requestPath === "/space/control"
    || requestPath === "/space/close"
    || requestPath.startsWith("/spaces")
    || requestPath.startsWith("/tabs")
    || requestPath.startsWith("/tab/")
    || requestPath.startsWith("/emulation")
  ) {
    return controlTimeoutMs;
  }
  return defaultTimeoutMs;
}

function shouldProbeAfterTimeout(requestPath: string): boolean {
  return requestPath === "/space/control"
    || requestPath === "/space/close"
    || requestPath.startsWith("/spaces")
    || requestPath.startsWith("/tabs")
    || requestPath.startsWith("/tab/")
    || requestPath.startsWith("/emulation");
}

/** Build a minimal whitelisted environment for the worker launcher process. */
export function buildWorkerEnv(
  workerPath: string,
  configPath: string,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const isWindows = platform === "win32";
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) {
      continue;
    }
    const matchesWhitelist = isWindows
      ? ALLOWED_WORKER_ENV_KEYS_UPPER.has(key.toUpperCase())
      : ALLOWED_WORKER_ENV_KEYS.has(key);
    const matchesEgoPrefix = isWindows
      ? key.toUpperCase().startsWith("EGO_")
      : key.startsWith("EGO_");
    if (matchesWhitelist || matchesEgoPrefix) {
      result[key] = value;
    }
  }
  result.EGO_MOBILE_WORKER_ENTRY = workerPath;
  result.EGO_MOBILE_CONFIG = configPath;
  return result;
}

/**
 * Build the stdin ESM bootstrap that imports worker.mjs via pathToFileURL.
 * Passes configPath and a per-launch nonce via the module URL query string so
 * each invocation is isolated even inside ego Helper (Node)'s shared process.env
 * and ESM module cache.
 */
export function buildBootstrapLoader(
  workerPath: string,
  configPath: string,
  launchId: string = randomUUID(),
): string {
  return [
    'import { pathToFileURL } from "node:url";',
    `const workerUrl = pathToFileURL(${JSON.stringify(workerPath)});`,
    `workerUrl.searchParams.set("config", ${JSON.stringify(configPath)});`,
    `workerUrl.searchParams.set("launch", ${JSON.stringify(launchId)});`,
    "await import(workerUrl.href);",
    "",
  ].join("\n");
}

async function writeAtomicPrivateFile(targetPath: string, content: string): Promise<void> {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, { flag: "wx", mode: PRIVATE_FILE_MODE });
    await chmod(tempPath, PRIVATE_FILE_MODE).catch(() => {});
    await rename(tempPath, targetPath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

function readEnvValue(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string {
  const direct = env[key];
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  if (platform !== "win32") {
    return "";
  }
  const upper = key.toUpperCase();
  for (const [candidateKey, candidateValue] of Object.entries(env)) {
    if (candidateKey.toUpperCase() === upper && typeof candidateValue === "string" && candidateValue.trim()) {
      return candidateValue.trim();
    }
  }
  return "";
}

function splitPathEntries(rawPath: string, platform: NodeJS.Platform): string[] {
  if (!rawPath) {
    return [];
  }
  const delimiter = platform === "win32" ? ";" : ":";
  return rawPath
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, "$1"))
    .filter(Boolean);
}

function buildStandardEgoCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  switch (platform) {
    case "darwin": {
      return [
        pathImpl.join(homeDir, ".local", "bin", "ego-browser"),
        "/opt/homebrew/bin/ego-browser",
        "/usr/local/bin/ego-browser",
        "/Applications/ego.app/Contents/MacOS/ego-browser",
        pathImpl.join(homeDir, "Applications", "ego.app", "Contents", "MacOS", "ego-browser"),
        "/Applications/ego lite.app/Contents/Frameworks/ego Framework.framework/Versions/Current/Helpers/ego-browser",
        pathImpl.join(
          homeDir,
          "Applications",
          "ego lite.app",
          "Contents",
          "Frameworks",
          "ego Framework.framework",
          "Versions",
          "Current",
          "Helpers",
          "ego-browser",
        ),
      ];
    }
    case "win32": {
      const localAppData = readEnvValue(env, "LOCALAPPDATA", platform);
      const userProfile = readEnvValue(env, "USERPROFILE", platform) || homeDir;
      const programFiles = readEnvValue(env, "ProgramFiles", platform)
        || readEnvValue(env, "ProgramFiles(x86)", platform);
      const candidates: string[] = [];
      if (localAppData) {
        candidates.push(
          pathImpl.join(localAppData, "ego", "ego-browser.exe"),
          pathImpl.join(localAppData, "Programs", "ego", "ego-browser.exe"),
          pathImpl.join(localAppData, "ego-lite", "ego-browser.exe"),
        );
      }
      if (userProfile) {
        candidates.push(
          pathImpl.join(userProfile, ".local", "bin", "ego-browser.exe"),
          pathImpl.join(userProfile, ".local", "bin", "ego-browser.cmd"),
        );
      }
      if (programFiles) {
        candidates.push(
          pathImpl.join(programFiles, "ego", "ego-browser.exe"),
          pathImpl.join(programFiles, "ego lite", "ego-browser.exe"),
        );
      }
      return candidates;
    }
    default: {
      return [
        pathImpl.join(homeDir, ".local", "bin", "ego-browser"),
        "/usr/local/bin/ego-browser",
        "/usr/bin/ego-browser",
      ];
    }
  }
}

export function createWorkerBridge(options: WorkerBridgeOptions = {}): WorkerBridge {
  const runtimeDir = options.runtimeDir || defaultRuntimeDir();
  const configPath = join(runtimeDir, "worker-config.json");
  const readyPath = join(runtimeDir, "worker-ready.json");
  const workerPath = join(runtimeDir, "worker.mjs");
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MILLISECONDS;
  const spawnImpl: NonNullable<WorkerBridgeOptions["spawnImpl"]> =
    options.spawnImpl ?? ((command, args, opts) => spawnProcess(command, args, opts));
  const terminateImpl: NonNullable<WorkerBridgeOptions["terminateImpl"]> =
    options.terminateImpl ?? ((proc, signal) => terminateProcess(proc as ChildProcess, signal));
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const defaultRequestTimeoutMs = options.requestTimeoutMs ?? WORKER_REQUEST_TIMEOUTS.defaultMs;
  const controlRequestTimeoutMs = options.controlRequestTimeoutMs ?? WORKER_REQUEST_TIMEOUTS.controlMs;
  const healthProbeTimeoutMs = options.healthProbeTimeoutMs ?? WORKER_REQUEST_TIMEOUTS.healthProbeMs;
  const terminationGraceMs = options.terminationGraceMs ?? WORKER_REQUEST_TIMEOUTS.terminationGraceMs;

  const state: {
    token: string;
    info: WorkerInfo | null;
    child: SpawnedProcess | null;
    spawnError: Error | null;
    starting: Promise<WorkerInfo> | null;
    disposed: boolean;
    heartbeatTimer: ReturnType<typeof setInterval> | null;
  } = {
    token: "",
    info: null,
    child: null,
    spawnError: null,
    starting: null,
    disposed: false,
    heartbeatTimer: null,
  };
  const activeStreams = new Set<AbortController>();
  let activeTermination: Promise<void> | null = null;
  let lastTerminationError: unknown = null;
  let lastProbeError: unknown = null;
  let lastHeartbeatError: unknown = null;

  function stopHeartbeat(): void {
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
  }

  async function terminateSafely(child: SpawnedProcess, signal: NodeJS.Signals): Promise<void> {
    try {
      await terminateImpl(child, signal);
    } catch (error) {
      lastTerminationError = error;
    }
  }

  function waitForExit(child: SpawnedProcess, milliseconds: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (exited: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(exited);
      };
      child.once("exit", () => finish(true));
      timer = setTimeout(() => finish(false), milliseconds);
      if (typeof timer === "object" && timer && "unref" in timer) {
        timer.unref();
      }
    });
  }

  async function terminateWithEscalation(child: SpawnedProcess, graceMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    await terminateSafely(child, "SIGTERM");
    const exited = await waitForExit(child, graceMs);
    if (!exited) {
      await terminateSafely(child, "SIGKILL");
    }
  }

  function trackTermination(task: Promise<void>): Promise<void> {
    let tracked: Promise<void>;
    tracked = task.finally(() => {
      if (activeTermination === tracked) {
        activeTermination = null;
      }
    });
    activeTermination = tracked;
    return tracked;
  }

  /** Drop a wedged worker only if it is still the active expected worker. */
  function recycleStalledWorker(expectedInfo: WorkerInfo): void {
    if (state.disposed || state.info !== expectedInfo) {
      return;
    }
    const child = state.child;
    state.info = null;
    state.child = null;
    stopHeartbeat();
    for (const controller of activeStreams) {
      controller.abort();
    }
    activeStreams.clear();
    if (child) {
      void trackTermination(terminateWithEscalation(child, terminationGraceMs));
    }
  }

  /** Fast /ping gate: only recycle when the worker HTTP loop itself is unresponsive. */
  async function probeWorkerHealth(expectedInfo: WorkerInfo): Promise<void> {
    if (state.disposed || state.info !== expectedInfo) {
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), healthProbeTimeoutMs);
    if (typeof timer === "object" && timer && "unref" in timer) {
      timer.unref();
    }
    try {
      await fetchImpl(baseUrl(expectedInfo) + "/ping", {
        method: "GET",
        headers: { Authorization: "Bearer " + state.token },
        signal: controller.signal,
      });
    } catch (error) {
      lastProbeError = error;
      recycleStalledWorker(expectedInfo);
    } finally {
      clearTimeout(timer);
    }
  }

  async function ensureRuntime(): Promise<void> {
    await mkdir(runtimeDir, { recursive: true, mode: DIRECTORY_MODE });
    await chmod(runtimeDir, DIRECTORY_MODE).catch(() => {});
  }

  async function writeWorkerFiles(): Promise<void> {
    await ensureRuntime();
    state.token = randomBytes(TOKEN_BYTE_LENGTH).toString("hex");
    await writeAtomicPrivateFile(workerPath, buildWorkerScript());
    await rm(readyPath, { force: true });
    await writeAtomicPrivateFile(configPath, JSON.stringify({
      host: "127.0.0.1",
      token: state.token,
      readyPath,
      parentPid: process.pid,
      idleTimeoutMs,
      scriptVersion: WORKER_SCRIPT_VERSION,
    }));
  }

  interface LaunchState {
    spawnError: Error | null;
    exited: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  }

  async function waitForReady(spawned: SpawnedProcess, launchState: LaunchState): Promise<WorkerInfo> {
    const deadline = Date.now() + (options.readyTimeoutMs ?? READY_TIMEOUT_MILLISECONDS);
    for (;;) {
      if (state.disposed) {
        throw new Error("ego-mobile worker disposed while starting");
      }
      if (launchState.spawnError) {
        throw launchState.spawnError;
      }
      const exitedCode = launchState.exitCode ?? spawned.exitCode;
      const exitedSignal = launchState.signalCode ?? spawned.signalCode;
      if (launchState.exited || exitedCode !== null || exitedSignal !== null) {
        const detail = exitedCode !== null ? "code " + exitedCode : "signal " + String(exitedSignal);
        throw new Error("ego-browser exited before ready (" + detail + ")");
      }
      if (existsSync(readyPath)) {
        try {
          return WorkerInfoSchema.parse(JSON.parse(await readFile(readyPath, "utf8")));
        } catch {
          // Partial write or concurrent replacement; retry until deadline.
        }
      }
      if (Date.now() > deadline) {
        throw new Error("ego-mobile worker ready timeout");
      }
      await new Promise((resolve) => setTimeout(resolve, options.readyPollMs ?? READY_POLL_MILLISECONDS));
    }
  }

  async function resolveLaunchBinary(): Promise<string> {
    const configured = typeof options.egoBrowserPath === "function"
      ? await options.egoBrowserPath()
      : options.egoBrowserPath;
    const trimmed = typeof configured === "string" ? configured.trim() : "";
    if (trimmed) {
      return trimmed;
    }
    const resolved = await resolveEgoBrowserPath("");
    return resolved ?? "ego-browser";
  }

  async function start(): Promise<WorkerInfo> {
    if (state.disposed) {
      throw new Error("ego-mobile worker disposed");
    }
    if (state.info) {
      return state.info;
    }
    if (state.starting) {
      return state.starting;
    }
    state.starting = (async () => {
      if (activeTermination) {
        await activeTermination;
      }
      const bin = await resolveLaunchBinary();
      if (state.disposed) {
        throw new Error("ego-mobile worker disposed while starting");
      }
      await writeWorkerFiles();
      if (state.disposed) {
        throw new Error("ego-mobile worker disposed while starting");
      }
      state.spawnError = null;
      const launchState: LaunchState = {
        spawnError: null,
        exited: false,
        exitCode: null,
        signalCode: null,
      };
      const spawned = spawnImpl(bin, ["nodejs"], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
        env: buildWorkerEnv(workerPath, configPath),
      });
      state.child = spawned;
      spawned.on("error", (error) => {
        const normalized = error instanceof Error ? error : new Error(String(error));
        launchState.spawnError = normalized;
        if (state.child !== spawned) {
          return;
        }
        state.spawnError = normalized;
        state.info = null;
        state.child = null;
        stopHeartbeat();
      });
      spawned.on("exit", (code, signal) => {
        launchState.exited = true;
        launchState.exitCode = code;
        launchState.signalCode = signal;
        if (state.child !== spawned) {
          return;
        }
        state.info = null;
        state.child = null;
        stopHeartbeat();
      });
      if (spawned.stdin) {
        spawned.stdin.on("error", () => {});
        spawned.stdin.end(buildBootstrapLoader(workerPath, configPath));
      }
      const readyInfo = await waitForReady(spawned, launchState);
      if (state.disposed) {
        await terminateSafely(spawned, "SIGKILL");
        if (state.child === spawned) {
          state.child = null;
        }
        throw new Error("ego-mobile worker disposed while starting");
      }
      state.info = readyInfo;
      await chmod(readyPath, PRIVATE_FILE_MODE).catch((error) => {
        lastTerminationError = error;
      });
      if (!state.heartbeatTimer) {
        state.heartbeatTimer = setInterval(() => {
          void request("POST", "/heartbeat").catch((error) => {
            lastHeartbeatError = error;
          });
        }, HEARTBEAT_INTERVAL_MILLISECONDS);
        if (typeof state.heartbeatTimer === "object" && state.heartbeatTimer && "unref" in state.heartbeatTimer) {
          state.heartbeatTimer.unref();
        }
      }
      return state.info;
    })();
    try {
      return await state.starting;
    } finally {
      state.starting = null;
    }
  }

  function baseUrl(current: WorkerInfo): string {
    return "http://127.0.0.1:" + current.port;
  }

  async function once(method: "GET" | "POST", requestPath: string, body: unknown): Promise<unknown> {
    const current = await start();
    const headers: Record<string, string> = {
      Authorization: "Bearer " + state.token,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, workerRequestTimeoutMs(
      requestPath,
      controlRequestTimeoutMs,
      defaultRequestTimeoutMs,
      healthProbeTimeoutMs,
    ));
    if (typeof timer === "object" && timer && "unref" in timer) {
      timer.unref();
    }
    try {
      const response = await fetchImpl(baseUrl(current) + requestPath, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      const parsed: unknown = (() => {
        try {
          return text ? JSON.parse(text) : null;
        } catch {
          return { error: text };
        }
      })();
      if (!response.ok) {
        const error = z.object({ error: z.string() }).safeParse(parsed);
        throw new Error(error.success ? error.data.error : "HTTP " + response.status);
      }
      return parsed;
    } catch (error) {
      if (timedOut) {
        if (requestPath === "/heartbeat") {
          recycleStalledWorker(current);
        } else if (shouldProbeAfterTimeout(requestPath)) {
          void probeWorkerHealth(current);
        }
        const timeoutError = new Error("worker_request_timeout") as Error & { code?: string };
        timeoutError.code = "WORKER_REQUEST_TIMEOUT";
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function request(method: "GET" | "POST", requestPath: string, body?: unknown): Promise<unknown> {
    try {
      return await once(method, requestPath, body);
    } catch (error) {
      // One retry for idempotent reads after a keep-alive race.
      if (method === "GET" && isRetryableNetworkError(error)) {
        state.info = null;
        return await once(method, requestPath, body);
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
          headers: { Authorization: "Bearer " + state.token, Accept: "text/event-stream" },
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
          if (chunk.done) {
            break;
          }
          buffer += decoder.decode(chunk.value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          while (boundary !== -1) {
            const part = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            for (const line of part.split("\n")) {
              if (line.startsWith("data: ")) {
                try {
                  onEvent(JSON.parse(line.slice(6)));
                } catch {
                  // Ignore incomplete event line.
                }
              }
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          onError(error instanceof Error ? error : new Error(String(error)));
        }
      } finally {
        activeStreams.delete(controller);
        if (onClose) {
          onClose();
        }
      }
    })();
    return {
      close() {
        controller.abort();
      },
      done,
    };
  }

  async function heartbeat(): Promise<void> {
    await request("POST", "/heartbeat");
  }

  async function dispose(): Promise<void> {
    if (state.disposed) {
      return;
    }
    state.disposed = true;
    stopHeartbeat();
    for (const controller of activeStreams) {
      controller.abort();
    }
    activeStreams.clear();
    const activeChild = state.child;
    const activeInfo = state.info;
    state.info = null;
    state.child = null;
    if (activeChild) {
      if (activeInfo) {
        try {
          await fetchImpl(baseUrl(activeInfo) + "/shutdown", {
            method: "POST",
            headers: { Authorization: "Bearer " + state.token },
            signal: timeoutSignal(SHUTDOWN_TIMEOUT_MILLISECONDS),
          });
        } catch (error) {
          lastProbeError = error;
        }
        const exited = await waitForExit(activeChild, SHUTDOWN_TIMEOUT_MILLISECONDS);
        if (!exited) {
          await trackTermination(terminateWithEscalation(activeChild, terminationGraceMs));
        }
      } else {
        await trackTermination(terminateWithEscalation(activeChild, terminationGraceMs));
      }
    }
    if (activeTermination) {
      await activeTermination;
    }
    await state.starting?.catch((error) => {
      lastTerminationError = error;
    });
    await rm(configPath, { force: true }).catch((error) => {
      lastTerminationError = error;
    });
    await rm(readyPath, { force: true }).catch((error) => {
      lastTerminationError = error;
    });
    await rm(workerPath, { force: true }).catch((error) => {
      lastTerminationError = error;
    });
  }

  return { ensure: start, request, openStream, heartbeat, dispose };
}

/** Resolve a usable ego-browser binary path across platforms, or null when not installed. */
export async function resolveEgoBrowserPath(
  configured: string,
  accessOrOptions?: ((filePath: string, mode: number) => Promise<void>) | ResolveEgoBrowserPathOptions,
): Promise<string | null> {
  const resolvedOptions: ResolveEgoBrowserPathOptions = typeof accessOrOptions === "function"
    ? { accessImpl: accessOrOptions }
    : (accessOrOptions ?? {});
  const platform = resolvedOptions.platform ?? process.platform;
  const env = resolvedOptions.env ?? process.env;
  const homeDir = resolvedOptions.homeDir ?? homedir();
  const accessImpl = resolvedOptions.accessImpl ?? ((filePath: string, mode: number) => access(filePath, mode));
  const isFileImpl = resolvedOptions.isFileImpl ?? (
    typeof accessOrOptions === "function"
      ? async () => true
      : async (filePath: string) => (await stat(filePath)).isFile()
  );
  const accessMode = platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK;

  async function isUsableBinary(candidate: string): Promise<boolean> {
    if (!candidate) {
      return false;
    }
    try {
      await accessImpl(candidate, accessMode);
      return await isFileImpl(candidate);
    } catch {
      return false;
    }
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (value: string) => {
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  };

  addCandidate(configured);
  addCandidate(readEnvValue(env, "EGO_BROWSER_PATH", platform));
  addCandidate(readEnvValue(env, "EGO_BROWSER_BIN", platform));

  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const pathNames = platform === "win32"
    ? ["ego-browser.exe", "ego-browser.cmd", "ego-browser.bat", "ego-browser"]
    : ["ego-browser"];
  for (const directory of splitPathEntries(readEnvValue(env, "PATH", platform), platform)) {
    for (const fileName of pathNames) {
      addCandidate(pathImpl.join(directory, fileName));
    }
  }

  for (const standardCandidate of buildStandardEgoCandidates(platform, env, homeDir)) {
    addCandidate(standardCandidate);
  }

  for (const candidate of candidates) {
    if (await isUsableBinary(candidate)) {
      return candidate;
    }
  }
  return null;
}
