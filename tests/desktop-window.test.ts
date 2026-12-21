import assert from "node:assert/strict";
import test from "node:test";
import { openDesktopEgoWindow } from "../server/desktop-window";

test("darwin opens the .app bundle extracted from a Contents executable path", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const result = await openDesktopEgoWindow({
    resolvedEgoPath: "/Applications/ego lite.app/Contents/MacOS/ego",
    platform: "darwin",
    runCommand: async (command, args) => {
      calls.push({ command, args });
    },
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(calls, [{ command: "open", args: ["-a", "/Applications/ego lite.app"] }]);

  const deepCalls: Array<{ command: string; args: string[] }> = [];
  const deepResult = await openDesktopEgoWindow({
    resolvedEgoPath: "/Users/demo/Apps/ego.app/Contents/Resources/app/bin/ego",
    platform: "darwin",
    runCommand: async (command, args) => {
      deepCalls.push({ command, args });
    },
  });
  assert.deepEqual(deepResult, { ok: true });
  assert.deepEqual(deepCalls, [{ command: "open", args: ["-a", "/Users/demo/Apps/ego.app"] }]);
});

test("darwin falls back to the ego lite bundle identifier when no .app path is available", async () => {
  for (const resolvedEgoPath of ["/usr/local/bin/ego", "", "/tmp/ego.app", "/tmp/ego.app/Contents"]) {
    const calls: Array<{ command: string; args: string[] }> = [];
    const result = await openDesktopEgoWindow({
      resolvedEgoPath,
      platform: "darwin",
      runCommand: async (command, args) => {
        calls.push({ command, args });
      },
    });
    assert.deepEqual(result, { ok: true }, resolvedEgoPath);
    assert.deepEqual(calls, [{ command: "open", args: ["-b", "com.citrolabs.ego.lite"] }], resolvedEgoPath);
  }
});

test("non-darwin platforms return unsupported_platform without running a command", async () => {
  for (const platform of ["linux", "win32", "freebsd"]) {
    const calls: string[] = [];
    const result = await openDesktopEgoWindow({
      resolvedEgoPath: "/Applications/ego lite.app/Contents/MacOS/ego",
      platform,
      runCommand: async (command) => {
        calls.push(command);
      },
    });
    assert.deepEqual(result, { ok: false, reason: "unsupported_platform" }, platform);
    assert.deepEqual(calls, [], platform);
  }
});

test("command failures propagate a reason instead of throwing", async () => {
  const errorResult = await openDesktopEgoWindow({
    resolvedEgoPath: "/usr/local/bin/ego",
    platform: "darwin",
    runCommand: async () => {
      throw new Error("Unable to find application named ego lite");
    },
  });
  assert.deepEqual(errorResult, {
    ok: false,
    reason: "Unable to find application named ego lite",
  });

  const stringResult = await openDesktopEgoWindow({
    resolvedEgoPath: "/Applications/ego lite.app/Contents/MacOS/ego",
    platform: "darwin",
    runCommand: async () => {
      throw "open exited with status 1";
    },
  });
  assert.deepEqual(stringResult, { ok: false, reason: "open exited with status 1" });

  const emptyErrorResult = await openDesktopEgoWindow({
    resolvedEgoPath: "/usr/local/bin/ego",
    platform: "darwin",
    runCommand: async () => {
      throw new Error("");
    },
  });
  assert.equal(emptyErrorResult.ok, false);
  assert.equal(typeof emptyErrorResult.reason, "string");
});
