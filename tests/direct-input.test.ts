import assert from "node:assert/strict";
import test from "node:test";
import {
  computeTextDelta,
  createDirectInputQueue,
  MAX_DELETE_COUNT,
  MAX_INSERT_LENGTH,
  normalizeSentinelInput,
  SENTINEL,
  type TextDelta,
} from "../shared/direct-input";

function applyDelta(text: string, delta: TextDelta): string {
  const points = Array.from(text);
  const kept = delta.deleteCount >= points.length
    ? []
    : points.slice(0, points.length - delta.deleteCount);
  return kept.join("") + delta.insertText;
}

test("computeTextDelta in plain non-sentinel mode (iOS / masked) diffs code points with zero sentinel magic", () => {
  assert.deepEqual(computeTextDelta("", "p", false), { deleteCount: 0, insertText: "p" });
  assert.deepEqual(computeTextDelta("p", "pa", false), { deleteCount: 0, insertText: "a" });
  assert.deepEqual(computeTextDelta("pass", "pas", false), { deleteCount: 1, insertText: "" });
  assert.deepEqual(computeTextDelta("a", "", false), { deleteCount: 1, insertText: "" });
  assert.deepEqual(computeTextDelta("", "", false), { deleteCount: 0, insertText: "" });
  // Even a literal U+200B in non-sentinel mode is treated as a regular code point (no phantom +1 delete).
  assert.deepEqual(computeTextDelta(SENTINEL, "a", false), { deleteCount: 1, insertText: "a" });
});

test("computeTextDelta detects sentinel Backspace on Android sentinel buffers", () => {
  assert.deepEqual(computeTextDelta(SENTINEL, "", true), { deleteCount: 1, insertText: "" });
  assert.deepEqual(computeTextDelta(SENTINEL + "ab", "", true), { deleteCount: 3, insertText: "" });
  assert.deepEqual(computeTextDelta(SENTINEL + "ab", "xy", true), { deleteCount: 3, insertText: "xy" });

  // Caret landing before the sentinel preserves the sentinel without deleting remote text.
  assert.deepEqual(normalizeSentinelInput("a" + SENTINEL), { buffer: SENTINEL + "a", sentinelDeleted: false });
  assert.deepEqual(computeTextDelta(SENTINEL, "a" + SENTINEL, true), { deleteCount: 0, insertText: "a" });
});

test("computeTextDelta handles Korean Hangul IME composition in plain iOS mode without rewriting buffer", () => {
  const steps = ["ㅎ", "하", "한", "한ㄱ", "한그", "한글"];
  const sent: TextDelta[] = [];
  const queue = createDirectInputQueue((delta) => {
    sent.push(delta);
    return Promise.resolve(true);
  }, { useSentinel: false });

  assert.equal(queue.getBuffer(), "");
  assert.equal(queue.isUsingSentinel(), false);

  for (const step of steps) {
    // Buffer MUST equal rawValue unchanged so RN never calls setTextAndSelection mid-IME!
    assert.equal(queue.update(step), step);
  }
  return queue.flush().then((ok) => {
    assert.equal(ok, true);
    let remote = "기존 ";
    for (const delta of sent) {
      remote = applyDelta(remote, delta);
    }
    assert.equal(remote, "기존 한글");
  });
});

test("non-sentinel mode handles masked password typing and empty-buffer backspace() via onKeyPress", async () => {
  const sent: TextDelta[] = [];
  const resolvers: Array<(ok: boolean) => void> = [];
  const queue = createDirectInputQueue((delta) => {
    sent.push(delta);
    return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
  }, { useSentinel: false });

  // Password typing: buffer starts at "" (never SENTINEL) and never rewrites native text.
  assert.equal(queue.update("p"), "p");
  assert.equal(queue.update("pa"), "pa");
  assert.equal(queue.update("pas"), "pas");
  assert.equal(queue.update("pass"), "pass");
  assert.deepEqual(sent, [{ deleteCount: 0, insertText: "p" }]);
  resolvers.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(sent, [
    { deleteCount: 0, insertText: "p" },
    { deleteCount: 0, insertText: "ass" },
  ]);
  resolvers.shift()!(true);
  await queue.flush();

  // Backspace on empty buffer via onKeyPress -> queue.backspace() coalesces cleanly.
  queue.reset();
  sent.length = 0;
  assert.equal(queue.getBuffer(), "");
  queue.backspace();
  queue.backspace();
  queue.backspace();
  assert.deepEqual(sent, [{ deleteCount: 1, insertText: "" }]);
  resolvers.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(sent, [
    { deleteCount: 1, insertText: "" },
    { deleteCount: 2, insertText: "" },
  ]);
  resolvers.shift()!(true);
  await queue.flush();

  // Mixed: type "a" -> backspace to "" -> empty backspace() -> type "a" while RPC 1 in flight.
  queue.reset();
  sent.length = 0;
  assert.equal(queue.update("a"), "a");
  assert.equal(queue.update(""), "");
  queue.backspace();
  assert.equal(queue.update("a"), "a");
  resolvers.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(sent, [
    { deleteCount: 0, insertText: "a" },
    { deleteCount: 2, insertText: "a" },
  ]);
  resolvers.shift()!(true);
  await queue.flush();
  let remote = "XYZ";
  for (const delta of sent) remote = applyDelta(remote, delta);
  assert.equal(remote, "XYa");
});

test("computeTextDelta preserves emoji surrogate pairs and enforces delete/insert caps", () => {
  assert.deepEqual(computeTextDelta("😀", "😎", false), { deleteCount: 1, insertText: "😎" });
  assert.deepEqual(computeTextDelta("😀", "😀🎉", false), { deleteCount: 0, insertText: "🎉" });
  assert.deepEqual(computeTextDelta("a😀", "a", false), { deleteCount: 1, insertText: "" });

  const hugeDelete = computeTextDelta("a".repeat(350), "", false);
  assert.equal(hugeDelete.deleteCount, MAX_DELETE_COUNT);
  assert.equal(hugeDelete.insertText, "");

  const hugeEmojiPaste = computeTextDelta("", "a" + "😀".repeat(600), false);
  assert.equal(hugeEmojiPaste.deleteCount, 0);
  assert.ok(hugeEmojiPaste.insertText.length <= MAX_INSERT_LENGTH);
  assert.equal(hugeEmojiPaste.insertText.length, 999);
  assert.equal(hugeEmojiPaste.insertText.startsWith("a😀"), true);
  assert.equal(hugeEmojiPaste.insertText.endsWith("😀"), true);
});

test("createDirectInputQueue coalesces rapid edits in Android sentinel mode", async () => {
  const sent: TextDelta[] = [];
  const resolvers: Array<(ok: boolean) => void> = [];
  const queue = createDirectInputQueue((delta) => {
    sent.push(delta);
    return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
  }, { useSentinel: true });

  assert.equal(queue.getBuffer(), SENTINEL);
  assert.equal(queue.update(SENTINEL + "ㅎ"), SENTINEL + "ㅎ");
  assert.equal(queue.update(SENTINEL + "하"), SENTINEL + "하");
  assert.equal(queue.update(SENTINEL + "한"), SENTINEL + "한");
  assert.equal(queue.update(SENTINEL + "한글"), SENTINEL + "한글");
  assert.equal(sent.length, 1);

  resolvers.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(sent, [
    { deleteCount: 0, insertText: "ㅎ" },
    { deleteCount: 1, insertText: "한글" },
  ]);
  resolvers.shift()!(true);
  assert.equal(await queue.flush(), true);

  // Rapid sentinel backspaces coalesce cleanly.
  queue.reset();
  sent.length = 0;
  assert.equal(queue.update(""), SENTINEL);
  assert.equal(queue.update(""), SENTINEL);
  assert.equal(queue.update(""), SENTINEL);
  resolvers.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(sent, [
    { deleteCount: 1, insertText: "" },
    { deleteCount: 2, insertText: "" },
  ]);
  resolvers.shift()!(true);
  await queue.flush();
});

test("enqueueKey strictly serializes Tab against surrounding typing and prevents password leak into old field", async () => {
  const wire: Array<string> = [];
  const resolvers: Array<(ok: boolean) => void> = [];
  const queue = createDirectInputQueue((delta) => {
    wire.push(`delta:${delta.deleteCount}:${delta.insertText}`);
    return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
  }, { useSentinel: false });

  // User types "alice", with "e" in flight when Tab is tapped and "s" (password) is typed right after.
  queue.update("alic");
  resolvers.shift()!(true);
  await Promise.resolve();

  queue.update("alice"); // in flight
  const tabPromise = queue.enqueueKey(() => {
    wire.push("key:Tab");
    return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
  }, { cancelOnDeltaFailure: false, nextUseSentinel: false });

  // Immediate password typing right after Tab MUST NOT merge into pre-Tab segment or overtake Tab!
  queue.update("s");
  queue.update("se");
  assert.deepEqual(wire, ["delta:0:alic", "delta:0:e"]);

  // Completing "e" dispatches Tab (blocking "se" until Tab finishes).
  resolvers.shift()!(true);
  await Promise.resolve();
  assert.deepEqual(wire, ["delta:0:alic", "delta:0:e", "key:Tab"]);

  // Only AFTER Tab completes does "se" dispatch into the password field!
  resolvers.shift()!(true);
  assert.equal(await tabPromise, true);
  assert.deepEqual(wire, ["delta:0:alic", "delta:0:e", "key:Tab", "delta:0:se"]);

  resolvers.shift()!(true);
  assert.equal(await queue.flush(), true);
});

test("enqueueKey cancels Enter when preceding textDelta fails and drops post-Tab typing if Tab fails", async () => {
  const wire: string[] = [];
  const resolvers: Array<(ok: boolean) => void> = [];
  const queue = createDirectInputQueue((delta) => {
    wire.push(`delta:${delta.deleteCount}:${delta.insertText}`);
    return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
  }, { useSentinel: false });

  // 1. Final textDelta fails -> queued Enter MUST be cancelled (never submit incomplete text).
  queue.update("hel");
  resolvers.shift()!(true);
  await Promise.resolve();

  queue.update("hello"); // in flight
  const enterPromise = queue.enqueueKey(() => {
    wire.push("key:Enter");
    return Promise.resolve(true);
  }, { cancelOnDeltaFailure: true });

  resolvers.shift()!(false);
  assert.equal(await enterPromise, false);
  assert.deepEqual(wire, ["delta:0:hel", "delta:0:lo"], "Enter never dispatched after failed delta");

  // 2. Tab itself fails -> post-Tab password characters MUST NOT be sent to the old plaintext field!
  queue.reset();
  wire.length = 0;
  const tabPromise = queue.enqueueKey(() => {
    wire.push("key:Tab");
    return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
  }, { cancelOnDeltaFailure: false });
  queue.update("SECRET_PW");
  resolvers.shift()!(false);
  assert.equal(await tabPromise, false);
  await queue.flush();
  assert.deepEqual(wire, ["key:Tab"], "post-Tab secret is never sent after failed Tab");
});

test("setUseSentinel switches Android sentinel -> plain on password entry without dropping typed text", async () => {
  const sent: TextDelta[] = [];
  const queue = createDirectInputQueue((delta) => {
    sent.push(delta);
    return Promise.resolve(true);
  }, { useSentinel: true });

  assert.equal(queue.getBuffer(), SENTINEL);
  assert.equal(queue.setUseSentinel(false), "");
  assert.equal(queue.isUsingSentinel(), false);
  assert.equal(queue.update("pw"), "pw");
  await queue.flush();
  assert.deepEqual(sent, [{ deleteCount: 0, insertText: "pw" }]);

  // Switching plain -> sentinel while non-empty defers rewrite so active typing/IME is never interrupted.
  assert.equal(queue.setUseSentinel(true), "pw");
  assert.equal(queue.isUsingSentinel(), false);

  // On empty buffer, switching plain -> sentinel works cleanly.
  queue.reset(false);
  assert.equal(queue.setUseSentinel(true), SENTINEL);
  assert.equal(queue.isUsingSentinel(), true);
});

test("createDirectInputQueue reset invalidates pending flushes/keys and recovers from errors without loops", async () => {
  const sent: TextDelta[] = [];
  const resolvers: Array<(ok: boolean) => void> = [];
  const queue = createDirectInputQueue((delta) => {
    sent.push(delta);
    return new Promise<boolean>((resolve) => { resolvers.push(resolve); });
  }, { useSentinel: false });

  queue.update("a");
  queue.update("abc");
  const enterPromise = queue.enqueueKey(() => {
    sent.push({ deleteCount: 99, insertText: "NEVER" });
    return Promise.resolve(true);
  });
  const flushPromise = queue.flush();

  // Explicit focus reset invalidates both pending delta and queued key.
  queue.reset();
  assert.equal(await enterPromise, false);
  assert.equal(await flushPromise, false);
  assert.equal(queue.getBuffer(), "");

  // Stale RPC resolving later does not flush stale text.
  resolvers.shift()!(true);
  await Promise.resolve();
  assert.equal(sent.length, 1);

  // Rejection and synchronous throw recover without loops.
  let rejectCount = 0;
  const qReject = createDirectInputQueue(() => {
    rejectCount += 1;
    return Promise.reject(new Error("down"));
  }, { useSentinel: false });
  qReject.update("x");
  qReject.update("xy");
  assert.equal(await qReject.flush(), false);
  assert.equal(rejectCount, 1);

  let throwCount = 0;
  const qThrow = createDirectInputQueue(() => {
    throwCount += 1;
    throw new Error("boom");
  }, { useSentinel: false });
  qThrow.update("k");
  assert.equal(await qThrow.flush(), false);
  assert.equal(throwCount, 1);
});
