import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { resolvePluginDataDir } from "../server/plugin-paths";
import {
  buildBootstrapLoader,
  buildWorkerEnv,
  createWorkerBridge,
  resolveEgoBrowserPath,
} from "../server/worker-manager";

test("resolvePluginDataDir honors PASEO_PLUGIN_DATA_DIR, PASEO_HOME, PASEO_PLUGIN_ID, and Windows homedir", () => {
  assert.equal(
    resolvePluginDataDir({
      PASEO_PLUGIN_DATA_DIR: "  /custom/data-dir  ",
      PASEO_HOME: "/ignored/home",
      PASEO_PLUGIN_ID: "ignored-id",
    }, "/home/user"),
    "/custom/data-dir",
  );
  assert.equal(
    resolvePluginDataDir({
      PASEO_HOME: "/srv/paseo",
      PASEO_PLUGIN_ID: "ego-custom",
    }, "/home/user"),
    path.join("/srv/paseo", "plugin-data", "ego-custom"),
  );
  assert.equal(
    resolvePluginDataDir({}, "C:\\Users\\alice"),
    path.join("C:\\Users\\alice", ".paseo", "plugin-data", "ego-mobile"),
  );
});

test("resolveEgoBrowserPath searches configured path, env overrides, PATH, and OS install paths", async () => {
  const mkAccess = (existing: ReadonlySet<string>) => async (candidate: string) => {
    if (!existing.has(candidate)) {
      throw new Error("ENOENT");
    }
  };

  // 1. Configured setting wins over everything else.
  assert.equal(
    await resolveEgoBrowserPath("/custom/ego-browser", {
      accessImpl: mkAccess(new Set(["/custom/ego-browser", "/opt/homebrew/bin/ego-browser"])),
      isFileImpl: async () => true,
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { EGO_BROWSER_PATH: "/env/ego-browser", PATH: "/usr/bin" },
    }),
    "/custom/ego-browser",
  );

  // 2. EGO_BROWSER_PATH / EGO_BROWSER_BIN come before PATH.
  assert.equal(
    await resolveEgoBrowserPath("", {
      accessImpl: mkAccess(new Set(["/env/ego-bin", "/usr/bin/ego-browser"])),
      isFileImpl: async () => true,
      platform: "linux",
      homeDir: "/home/alice",
      env: { EGO_BROWSER_BIN: "/env/ego-bin", PATH: "/usr/bin" },
    }),
    "/env/ego-bin",
  );

  // 3. PATH lookup handles Windows .exe/.cmd/.bat and ; delimiter.
  const winCmd = "C:\\Tools\\ego-browser.cmd";
  assert.equal(
    await resolveEgoBrowserPath("", {
      accessImpl: mkAccess(new Set([winCmd])),
      isFileImpl: async () => true,
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { PATH: "C:\\Empty;C:\\Tools" },
    }),
    winCmd,
  );

  // 4. Standard OS install candidates when PATH has nothing.
  assert.equal(
    await resolveEgoBrowserPath("", {
      accessImpl: mkAccess(new Set(["/Applications/ego.app/Contents/MacOS/ego-browser"])),
      isFileImpl: async () => true,
      platform: "darwin",
      homeDir: "/Users/alice",
      env: { PATH: "/usr/bin" },
    }),
    "/Applications/ego.app/Contents/MacOS/ego-browser",
  );
  assert.equal(
    await resolveEgoBrowserPath("", {
      accessImpl: mkAccess(new Set(["/home/alice/.local/bin/ego-browser"])),
      isFileImpl: async () => true,
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "/usr/bin" },
    }),
    "/home/alice/.local/bin/ego-browser",
  );
  assert.equal(
    await resolveEgoBrowserPath("", {
      accessImpl: mkAccess(new Set(["C:\\Users\\alice\\AppData\\Local\\ego\\ego-browser.exe"])),
      isFileImpl: async () => true,
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: { LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" },
    }),
    "C:\\Users\\alice\\AppData\\Local\\ego\\ego-browser.exe",
  );

  // 5. Missing everywhere returns null without throwing.
  assert.equal(
    await resolveEgoBrowserPath("", {
      accessImpl: mkAccess(new Set()),
      isFileImpl: async () => true,
      platform: "linux",
      homeDir: "/home/alice",
      env: {},
    }),
    null,
  );
});

test("buildWorkerEnv passes only whitelisted variables, EGO_* vars, and worker entry/config", () => {
  const built = buildWorkerEnv("/rt/worker.mjs", "/rt/worker-config.json", {
    PATH: "/usr/bin",
    HOME: "/home/alice",
    NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
    EGO_CUSTOM_FLAG: "1",
    OPENAI_API_KEY: "secret-key-must-not-leak",
    AWS_SECRET_ACCESS_KEY: "aws-secret-must-not-leak",
  }, "linux");

  assert.equal(built.PATH, "/usr/bin");
  assert.equal(built.HOME, "/home/alice");
  assert.equal(built.NODE_EXTRA_CA_CERTS, "/etc/ca.pem");
  assert.equal(built.EGO_CUSTOM_FLAG, "1");
  assert.equal(built.EGO_MOBILE_WORKER_ENTRY, "/rt/worker.mjs");
  assert.equal(built.EGO_MOBILE_CONFIG, "/rt/worker-config.json");
  assert.equal("OPENAI_API_KEY" in built, false);
  assert.equal("AWS_SECRET_ACCESS_KEY" in built, false);
});

test("createWorkerBridge handles ENOENT spawn errors safely and uses static stdin bootstrap with 0600 files", async (t) => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "ego-wm-"));
  t.after(() => rmSync(runtimeDir, { recursive: true, force: true }));

  const recorded: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv; stdinText: string }> = [];
  const bridge = createWorkerBridge({
    egoBrowserPath: "/nonexistent/ego-browser",
    runtimeDir,
    readyTimeoutMs: 500,
    readyPollMs: 20,
    spawnImpl(command, args, opts) {
      const stdin = new PassThrough();
      let stdinText = "";
      stdin.on("data", (chunk) => {
        stdinText += String(chunk);
      });
      const proc = Object.assign(new EventEmitter(), {
        stdin,
        exitCode: null,
        signalCode: null,
        pid: undefined,
        kill: () => true,
      });
      queueMicrotask(() => {
        recorded.push({ command, args, env: opts.env ?? {}, stdinText });
        proc.emit("error", Object.assign(new Error("spawn /nonexistent/ego-browser ENOENT"), { code: "ENOENT" }));
      });
      return proc;
    },
  });

  await assert.rejects(bridge.ensure(), /ENOENT/);
  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0].args, ["nodejs"]);
  assert.equal(recorded[0].args.includes("-e"), false, "never passes concatenated -e script");
  assert.equal(recorded[0].env.EGO_MOBILE_WORKER_ENTRY, join(runtimeDir, "worker.mjs"));
  assert.equal(recorded[0].env.EGO_MOBILE_CONFIG, join(runtimeDir, "worker-config.json"));
  assert.match(recorded[0].stdinText, /pathToFileURL/);
  assert.equal(statSync(join(runtimeDir, "worker.mjs")).mode & 0o777, 0o600);
  assert.equal(statSync(join(runtimeDir, "worker-config.json")).mode & 0o777, 0o600);
  const config = JSON.parse(readFileSync(join(runtimeDir, "worker-config.json"), "utf8")) as { token: string };
  assert.ok(config.token.length >= 32);

  const bootstrap = buildBootstrapLoader("C:\\rt\\worker.mjs", "C:\\rt\\worker-config.json");
  assert.match(bootstrap, /pathToFileURL/);
  assert.equal(/process\.env\.EGO_MOBILE_(CONFIG|WORKER_ENTRY)/.test(bootstrap), false,
    "bootstrap loader must never read or mutate shared process.env");
  await bridge.dispose();
});

test("buildBootstrapLoader isolates per-invocation worker and config paths even when shared process.env is polluted", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { writeFileSync } = await import("node:fs");
  const dirA = mkdtempSync(join(tmpdir(), "ego-wm-iso-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "ego-wm-iso-b-"));
  t.after(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });

  const workerPath = join(dirA, "worker.mjs");
  const configA = join(dirA, "worker-config.json");
  const configB = join(dirB, "worker-config.json");
  const logPath = join(dirA, "loaded.log");

  // Fake worker mirrors worker-source.ts config resolution priority:
  // import.meta.url ?config=... first, never trusting polluted process.env.
  writeFileSync(workerPath, [
    'import { appendFileSync } from "node:fs";',
    'const metaConfig = new URL(import.meta.url).searchParams.get("config") || "";',
    'const resolved = metaConfig || globalThis.__EGO_MOBILE_CONFIG || process.env.EGO_MOBILE_CONFIG || "";',
    `appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ resolved, envConfig: process.env.EGO_MOBILE_CONFIG, envEntry: process.env.EGO_MOBILE_WORKER_ENTRY }) + "\\n");`,
  ].join("\n"));

  const loaderA = buildBootstrapLoader(workerPath, configA);
  const loaderB = buildBootstrapLoader(workerPath, configB);
  const scriptA = join(dirA, "boot-a.mjs");
  const scriptB = join(dirB, "boot-b.mjs");
  const runnerPath = join(dirA, "runner.mjs");
  writeFileSync(scriptA, loaderA);
  writeFileSync(scriptB, loaderB);
  writeFileSync(runnerPath, [
    'import { pathToFileURL } from "node:url";',
    'process.env.EGO_MOBILE_CONFIG = "/var/folders/stale/deleted/worker-config.json";',
    'process.env.EGO_MOBILE_WORKER_ENTRY = "/var/folders/stale/deleted/worker.mjs";',
    `await import(pathToFileURL(${JSON.stringify(scriptA)}).href);`,
    `await import(pathToFileURL(${JSON.stringify(scriptB)}).href);`,
  ].join("\n"));

  execFileSync(process.execPath, [runnerPath], { encoding: "utf8" });
  const lines = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { resolved: string; envConfig: string; envEntry: string });
  assert.equal(lines.length, 2, "both invocations must execute the worker module without ESM cache suppression");
  assert.equal(lines[0].resolved, configA);
  assert.equal(lines[1].resolved, configB);
  assert.equal(lines[0].envConfig, "/var/folders/stale/deleted/worker-config.json", "must not mutate shared process.env");
  assert.equal(lines[1].envConfig, "/var/folders/stale/deleted/worker-config.json", "must not mutate shared process.env");
});

test("real generated worker.mjs ignores polluted process.env and globalThis when launched via buildBootstrapLoader", async (t) => {
  const { spawn } = await import("node:child_process");
  const { existsSync, writeFileSync } = await import("node:fs");
  const { buildWorkerScript } = await import("../server/worker-source");

  const dir = mkdtempSync(join(tmpdir(), "ego-wm-real-boot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const workerPath = join(dir, "worker.mjs");
  const configPath = join(dir, "worker-config.json");
  const readyPath = join(dir, "worker-ready.json");
  const runnerPath = join(dir, "runner.mjs");
  const token = "isolated-token-0123456789abcdef0123456789abcdef";

  writeFileSync(workerPath, buildWorkerScript(), { mode: 0o600 });
  writeFileSync(configPath, JSON.stringify({
    host: "127.0.0.1",
    token,
    readyPath,
    parentPid: process.pid,
    idleTimeoutMs: 30_000,
    scriptVersion: 7,
  }), { mode: 0o600 });

  const loader = buildBootstrapLoader(workerPath, configPath);
  writeFileSync(runnerPath, [
    'globalThis.ego = {',
    '  async getBrowserVersion() { return { currentVersion: "0.6.5" }; },',
    '  async listTaskSpaces() { return { taskSpaces: [] }; },',
    '  sendCDPMessage() {},',
    '};',
    'process.env.EGO_MOBILE_CONFIG = "/var/folders/stale/deleted/worker-config.json";',
    'process.env.EGO_MOBILE_WORKER_ENTRY = "/var/folders/stale/deleted/worker.mjs";',
    'globalThis.__EGO_MOBILE_CONFIG = "/var/folders/stale/deleted/global-config.json";',
    loader,
  ].join("\n"));

  const child = spawn(process.execPath, [runnerPath], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });

  const deadline = Date.now() + 5_000;
  while (!existsSync(readyPath)) {
    if (child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`worker failed to write readyPath (code=${child.exitCode}): ${stderr}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const ready = JSON.parse(readFileSync(readyPath, "utf8")) as { port: number; version: string };
  assert.ok(ready.port > 0);
  assert.equal(ready.version, "0.6.5");

  const ping = await fetch(`http://127.0.0.1:${ready.port}/ping`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(ping.status, 200);
  const shutdown = await fetch(`http://127.0.0.1:${ready.port}/shutdown`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(shutdown.status, 200);
});

test("early exit fails waitForReady immediately without waiting for readyTimeoutMs", async (t) => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "ego-wm-early-exit-"));
  t.after(() => rmSync(runtimeDir, { recursive: true, force: true }));

  const bridge = createWorkerBridge({
    egoBrowserPath: "/fake/ego-browser",
    runtimeDir,
    readyTimeoutMs: 15_000,
    readyPollMs: 50,
    spawnImpl() {
      const stdin = new PassThrough();
      const proc = Object.assign(new EventEmitter(), {
        stdin,
        exitCode: null as number | null,
        signalCode: null,
        pid: 101,
        kill: () => true,
      });
      setTimeout(() => {
        proc.exitCode = 1;
        proc.emit("exit", 1, null);
      }, 20);
      return proc;
    },
  });

  const startedAt = Date.now();
  await assert.rejects(bridge.ensure(), /exited before ready \(code 1\)/);
  assert.ok(Date.now() - startedAt < 2_000, "must abort immediately on early exit");
  await bridge.dispose();
});

test("stale worker error/exit never overwrites a replacement worker and dispose kills pre-ready spawns", async (t) => {
  const runtimeDir = mkdtempSync(join(tmpdir(), "ego-wm-stale-"));
  t.after(() => rmSync(runtimeDir, { recursive: true, force: true }));
  const { writeFileSync } = await import("node:fs");

  const spawnedProcs: Array<EventEmitter & {
    stdin: PassThrough;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    pid: number;
    kill: () => boolean;
  }> = [];
  const terminated: number[] = [];

  const bridge = createWorkerBridge({
    egoBrowserPath: "/fake/ego-browser",
    runtimeDir,
    readyTimeoutMs: 5_000,
    readyPollMs: 15,
    spawnImpl(_command, _args, opts) {
      const idx = spawnedProcs.length + 1;
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        pid: 200 + idx,
        kill: () => true,
      });
      spawnedProcs.push(proc);
      if (idx <= 2) {
        const cfg = JSON.parse(readFileSync(opts.env!.EGO_MOBILE_CONFIG!, "utf8")) as { readyPath: string };
        setTimeout(() => {
          writeFileSync(cfg.readyPath, JSON.stringify({
            port: 40000 + idx,
            pid: proc.pid,
            nodeVersion: "v26.0.0",
            version: "0.6.5",
          }));
        }, 15);
      }
      return proc;
    },
    async terminateImpl(proc) {
      if (proc.pid !== undefined) {
        terminated.push(proc.pid);
      }
    },
    async fetchImpl(input) {
      const url = String(input);
      if (url.endsWith("/shutdown")) {
        const current = spawnedProcs.at(-1);
        if (current) {
          current.exitCode = 0;
          current.emit("exit", 0, null);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/ping")) {
        return new Response(JSON.stringify({ ok: true, port: 40002 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const info1 = await bridge.ensure();
  assert.equal(info1.pid, 201);

  // Trigger a retryable GET failure so bridge drops cached info and spawns proc 2,
  // while proc 1 has NOT emitted exit yet.
  let firstGet = true;
  const bridge2 = createWorkerBridge({
    egoBrowserPath: "/fake/ego-browser",
    runtimeDir,
    readyTimeoutMs: 5_000,
    readyPollMs: 15,
    spawnImpl(_command, _args, opts) {
      const idx = spawnedProcs.length + 1;
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        pid: 200 + idx,
        kill: () => true,
      });
      spawnedProcs.push(proc);
      const cfg = JSON.parse(readFileSync(opts.env!.EGO_MOBILE_CONFIG!, "utf8")) as { readyPath: string };
      setTimeout(() => {
        writeFileSync(cfg.readyPath, JSON.stringify({
          port: 40000 + idx,
          pid: proc.pid,
          nodeVersion: "v26.0.0",
          version: "0.6.5",
        }));
      }, 15);
      return proc;
    },
    async terminateImpl(proc) {
      if (proc.pid !== undefined) {
        terminated.push(proc.pid);
      }
    },
    async fetchImpl(input) {
      const url = String(input);
      if (url.endsWith("/shutdown")) {
        const current = spawnedProcs.at(-1);
        if (current) {
          current.exitCode = 0;
          current.emit("exit", 0, null);
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (firstGet) {
        firstGet = false;
        throw new Error("ECONNRESET");
      }
      return new Response(JSON.stringify({ ok: true, url }), { status: 200 });
    },
  });

  await bridge2.request("GET", "/ping");
  const oldProc = spawnedProcs[1];
  const newProc = spawnedProcs[2];
  assert.ok(oldProc && newProc);

  // Late error and exit from oldProc must NOT clear newProc's state!
  oldProc.emit("error", new Error("late stale error"));
  oldProc.emit("exit", 1, null);
  const currentInfo = await bridge2.ensure();
  assert.equal(currentInfo.pid, newProc.pid, "stale worker events must not overwrite active worker");
  await bridge2.dispose();
  await bridge.dispose();

  // Pre-ready dispose() must terminate activeChild even when activeInfo is still null.
  let neverReadyProcPid = 0;
  const pendingBridge = createWorkerBridge({
    egoBrowserPath: "/fake/ego-browser",
    runtimeDir,
    readyTimeoutMs: 5_000,
    readyPollMs: 20,
    spawnImpl() {
      neverReadyProcPid = 999;
      return Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        exitCode: null,
        signalCode: null,
        pid: neverReadyProcPid,
        kill: () => true,
      });
    },
    async terminateImpl(proc) {
      if (proc.pid !== undefined) {
        terminated.push(proc.pid);
      }
    },
  });

  const pendingStart = assert.rejects(pendingBridge.ensure(), /disposed while starting/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  await pendingBridge.dispose();
  await pendingStart;
  assert.equal(terminated.includes(999), true, "dispose() must terminate pre-ready child");
});
