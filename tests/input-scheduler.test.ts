import assert from "node:assert/strict";
import test from "node:test";
import type { EgoInputEvent } from "../shared/contracts";
import { createCoalescingScheduler } from "../shared/input-scheduler";

interface InputResult {
  readonly ok: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await sleep(5);
  }
}

function wheel(deltaX: number, deltaY: number, x?: number, y?: number): EgoInputEvent {
  const event: Extract<EgoInputEvent, { kind: "wheel" }> = { kind: "wheel", deltaX, deltaY };
  if (x !== undefined && y !== undefined) {
    event.x = x;
    event.y = y;
  }
  return event;
}

function tap(x: number, y: number): EgoInputEvent {
  return { kind: "tap", x, y, clickCount: 1 };
}

function mergeWheel(previous: EgoInputEvent, next: EgoInputEvent): EgoInputEvent | null {
  if (previous.kind !== "wheel" || next.kind !== "wheel") {
    return null;
  }
  const merged: Extract<EgoInputEvent, { kind: "wheel" }> = {
    kind: "wheel",
    deltaX: previous.deltaX + next.deltaX,
    deltaY: previous.deltaY + next.deltaY,
  };
  if (typeof next.x === "number" && typeof next.y === "number") {
    merged.x = next.x;
    merged.y = next.y;
  } else if (typeof previous.x === "number" && typeof previous.y === "number") {
    merged.x = previous.x;
    merged.y = previous.y;
  }
  return merged;
}

test("continuous wheel bursts keep at most one RPC in flight and coalesce pending moves latest-wins", async () => {
  const sent: EgoInputEvent[] = [];
  let release: ((result: InputResult) => void) | null = null;
  let inFlight = 0;
  let maxInFlight = 0;
  const scheduler = createCoalescingScheduler<EgoInputEvent, InputResult>({
    send: (event) => {
      sent.push(event);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<InputResult>((resolve) => {
        release = (result) => {
          inFlight -= 1;
          resolve(result);
        };
      });
    },
    isContinuous: (event) => event.kind === "wheel",
    mergeContinuous: mergeWheel,
    throttleMs: 0,
    maxPending: 4,
  });

  const burst = Array.from({ length: 50 }, (_, index) => (
    scheduler.enqueue(wheel(0, index + 1, index, index + 10))
  ));
  assert.equal(sent.length, 1, "first wheel dispatches immediately");
  assert.equal(scheduler.pendingCount(), 1, "all pending wheels coalesce into one queued entry");
  assert.equal(scheduler.isInFlight(), true);

  release!({ ok: true });
  await waitFor(() => sent.length === 2);
  const second = sent[1];
  assert.equal(second.kind, "wheel");
  if (second.kind === "wheel") {
    assert.equal(second.deltaY, 1274, "pending wheel deltas are summed (2..50)");
    assert.equal(second.x, 49, "latest coordinates win");
    assert.equal(second.y, 59);
  }
  release!({ ok: true });

  const results = await Promise.all(burst);
  assert.equal(results.every((result) => (
    result.status === "executed" && result.value?.ok === true
  )), true);
  assert.equal(sent.length, 2, "50 wheel moves collapse into 2 RPCs");
  assert.equal(maxInFlight, 1, "never more than one input RPC in flight");
});

test("discrete input queues stay bounded, ordered, and reject overflow cleanly", async () => {
  const sent: Array<{ event: EgoInputEvent; resolve: (result: InputResult) => void }> = [];
  const scheduler = createCoalescingScheduler<EgoInputEvent, InputResult>({
    send: (event) => new Promise<InputResult>((resolve) => {
      sent.push({ event, resolve });
    }),
    isContinuous: (event) => event.kind === "wheel",
    mergeContinuous: mergeWheel,
    throttleMs: 0,
    maxPending: 3,
  });

  const first = scheduler.enqueue(tap(0, 0));
  const queued = [1, 2, 3].map((i) => scheduler.enqueue(tap(i, i)));
  const overflowA = scheduler.enqueue(tap(99, 99));
  const overflowB = scheduler.enqueue(tap(100, 100));

  assert.deepEqual(await overflowA, { status: "overloaded" }, "overflow is rejected immediately");
  assert.deepEqual(await overflowB, { status: "overloaded" });
  assert.equal(scheduler.pendingCount(), 3, "pending queue stays bounded");

  sent[0].resolve({ ok: true });
  await waitFor(() => sent.length === 2);
  for (let i = 1; i <= 3; i += 1) {
    sent[i].resolve({ ok: true });
    await waitFor(() => sent.length === i + 1 || i === 3);
  }
  const results = await Promise.all([first, ...queued]);
  assert.equal(results.every((result) => (
    result.status === "executed" && result.value?.ok === true
  )), true);
  const xs = sent.map((entry) => {
    assert.equal(entry.event.kind, "tap");
    return entry.event.kind === "tap" ? entry.event.x : -1;
  });
  assert.deepEqual(xs, [0, 1, 2, 3], "accepted discrete inputs execute in order");
});

test("continuous wheels rate-limit across completions without blocking the lane", async () => {
  let clock = 1_000;
  interface TimerHandle { readonly fn: () => void; readonly at: number }
  const timers: TimerHandle[] = [];
  const sent: EgoInputEvent[] = [];
  const scheduler = createCoalescingScheduler<EgoInputEvent, InputResult>({
    send: async (event) => {
      sent.push(event);
      return { ok: true };
    },
    isContinuous: (event) => event.kind === "wheel",
    mergeContinuous: mergeWheel,
    throttleMs: 48,
    now: () => clock,
    setTimer: (fn, ms) => {
      const handle = { fn, at: clock + ms };
      timers.push(handle);
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      const index = timers.indexOf(timer as unknown as TimerHandle);
      if (index >= 0) timers.splice(index, 1);
    },
  });

  await scheduler.enqueue(wheel(0, 1, 10, 10));
  assert.equal(sent.length, 1);

  const second = scheduler.enqueue(wheel(0, 2, 10, 10));
  assert.equal(sent.length, 1, "second wheel waits for the throttle window");
  assert.equal(timers.length, 1);
  const third = scheduler.enqueue(wheel(0, 3, 20, 30));
  assert.equal(timers.length, 1, "coalescing does not create extra timers");
  assert.equal(scheduler.pendingCount(), 1);

  clock += 48;
  const timer = timers.shift()!;
  timer.fn();
  await Promise.all([second, third]);
  assert.equal(sent.length, 2);
  const secondEvent = sent[1];
  assert.equal(secondEvent.kind, "wheel");
  if (secondEvent.kind === "wheel") {
    assert.equal(secondEvent.deltaY, 5, "coalesced delta includes both queued moves");
    assert.equal(secondEvent.x, 20);
  }
});

test("reset drops queued work, settles waiters as reset, and ignores stale in-flight completions", async () => {
  const sent: Array<{ event: EgoInputEvent; resolve: (result: InputResult) => void }> = [];
  const scheduler = createCoalescingScheduler<EgoInputEvent, InputResult>({
    send: (event) => new Promise<InputResult>((resolve) => {
      sent.push({ event, resolve });
    }),
    isContinuous: (event) => event.kind === "wheel",
    mergeContinuous: mergeWheel,
    throttleMs: 0,
    maxPending: 4,
  });

  const inFlight = scheduler.enqueue(tap(0, 0));
  const pending = scheduler.enqueue(wheel(0, 10, 1, 1));
  scheduler.reset();
  assert.deepEqual(await inFlight, { status: "reset" }, "in-flight waiter settles on reset");
  assert.deepEqual(await pending, { status: "reset" }, "queued waiter settles on reset");
  assert.equal(scheduler.pendingCount(), 0);

  sent[0].resolve({ ok: true });
  await sleep(10);
  assert.equal(scheduler.isInFlight(), false);

  const fresh = scheduler.enqueue(tap(5, 5));
  assert.equal(sent.length, 2, "new work dispatches after reset");
  sent[1].resolve({ ok: true });
  assert.deepEqual(await fresh, { status: "executed", value: { ok: true } });
});

test("send rejection rejects waiters and keeps the scheduler usable", async () => {
  let calls = 0;
  const scheduler = createCoalescingScheduler<EgoInputEvent, InputResult>({
    send: async () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
      return { ok: true };
    },
    isContinuous: (event) => event.kind === "wheel",
    mergeContinuous: mergeWheel,
    throttleMs: 0,
    maxPending: 4,
  });

  await assert.rejects(scheduler.enqueue(tap(0, 0)), /boom/);
  assert.deepEqual(await scheduler.enqueue(tap(1, 1)), {
    status: "executed",
    value: { ok: true },
  });
});
