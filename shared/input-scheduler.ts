/**
 * Bounded, single-flight input scheduler with latest-wins coalescing for
 * continuous events (wheel/scroll/drag moves) and bounded FIFO ordering for
 * discrete events (taps, keys, text, dialog actions).
 *
 * Pure functional core with injectable clock/timers so client and controller
 * can share the same backpressure semantics without platform globals.
 */

export type SchedulerOutcome<TResult> =
  | { readonly status: "executed"; readonly value: TResult }
  | { readonly status: "overloaded" }
  | { readonly status: "reset" };

export interface CoalescingSchedulerOptions<TEvent, TResult> {
  /** Performs the actual RPC/dispatch. Thrown errors propagate to enqueue waiters. */
  send(event: TEvent): Promise<TResult>;
  /** True for continuous moves that may be coalesced with a pending tail item. */
  isContinuous(event: TEvent): boolean;
  /** Merge a queued continuous event with a newer one, or return null to keep both. */
  mergeContinuous(previous: TEvent, next: TEvent): TEvent | null;
  /** Minimum interval between consecutive continuous dispatches. Default: 0. */
  throttleMs?: number;
  /** Maximum queued (not in-flight) events before new events are rejected. */
  maxPending?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface CoalescingScheduler<TEvent, TResult> {
  /** Distinct overload/reset outcomes avoid conflating drops with RPC results. */
  enqueue(event: TEvent): Promise<SchedulerOutcome<TResult>>;
  /** Drops queued work, settles waiters as reset, and ignores stale in-flight results. */
  reset(): void;
  dispose(): void;
  pendingCount(): number;
  isInFlight(): boolean;
}

interface QueueItem<TEvent, TResult> {
  event: TEvent;
  waiters: Array<{
    resolve: (outcome: SchedulerOutcome<TResult>) => void;
    reject: (error: unknown) => void;
  }>;
}

const DEFAULT_MAX_PENDING = 16;

export function createCoalescingScheduler<TEvent, TResult>(
  options: CoalescingSchedulerOptions<TEvent, TResult>,
): CoalescingScheduler<TEvent, TResult> {
  const throttleMs = Math.max(0, options.throttleMs ?? 0);
  const maxPending = Math.max(1, options.maxPending ?? DEFAULT_MAX_PENDING);
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer: ReturnType<typeof setTimeout>) => clearTimeout(timer));

  const queue: Array<QueueItem<TEvent, TResult>> = [];
  let current: QueueItem<TEvent, TResult> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastContinuousAt = Number.NEGATIVE_INFINITY;
  let generation = 0;
  let disposed = false;

  function settleItem(
    item: QueueItem<TEvent, TResult>,
    outcome:
      | { ok: true; result: SchedulerOutcome<TResult> }
      | { ok: false; error: unknown },
  ): void {
    for (const waiter of item.waiters) {
      if (outcome.ok) {
        waiter.resolve(outcome.result);
      } else {
        waiter.reject(outcome.error);
      }
    }
    item.waiters.length = 0;
  }

  function clearScheduledTimer(): void {
    if (!timer) return;
    clearTimer(timer);
    timer = null;
  }

  function pump(): void {
    if (disposed || current || timer) return;
    const head = queue[0];
    if (!head) return;
    if (options.isContinuous(head.event) && throttleMs > 0) {
      const elapsed = now() - lastContinuousAt;
      if (elapsed < throttleMs) {
        timer = setTimer(() => {
          timer = null;
          pump();
        }, throttleMs - elapsed);
        return;
      }
    }
    queue.shift();
    current = head;
    const itemGeneration = generation;
    if (options.isContinuous(head.event)) {
      lastContinuousAt = now();
    }
    let request: Promise<TResult>;
    try {
      request = Promise.resolve(options.send(head.event));
    } catch (error) {
      request = Promise.reject(error);
    }
    request.then(
      (result) => {
        if (itemGeneration !== generation) return;
        current = null;
        settleItem(head, { ok: true, result: { status: "executed", value: result } });
        pump();
      },
      (error) => {
        if (itemGeneration !== generation) return;
        current = null;
        settleItem(head, { ok: false, error });
        pump();
      },
    );
  }

  function enqueue(event: TEvent): Promise<SchedulerOutcome<TResult>> {
    if (disposed) return Promise.resolve({ status: "reset" });
    if (options.isContinuous(event) && queue.length > 0) {
      const tail = queue[queue.length - 1];
      if (options.isContinuous(tail.event)) {
        const merged = options.mergeContinuous(tail.event, event);
        if (merged !== null) {
          return new Promise<SchedulerOutcome<TResult>>((resolve, reject) => {
            tail.event = merged;
            tail.waiters.push({ resolve, reject });
          });
        }
      }
    }
    if (queue.length >= maxPending) {
      return Promise.resolve({ status: "overloaded" });
    }
    return new Promise<SchedulerOutcome<TResult>>((resolve, reject) => {
      queue.push({ event, waiters: [{ resolve, reject }] });
      pump();
    });
  }

  function reset(): void {
    generation += 1;
    clearScheduledTimer();
    if (current) {
      settleItem(current, { ok: true, result: { status: "reset" } });
      current = null;
    }
    while (queue.length > 0) {
      settleItem(queue.shift()!, { ok: true, result: { status: "reset" } });
    }
    lastContinuousAt = Number.NEGATIVE_INFINITY;
  }

  return {
    enqueue,
    reset,
    dispose() {
      if (disposed) return;
      disposed = true;
      reset();
    },
    pendingCount() {
      return queue.length;
    },
    isInFlight() {
      return current !== null;
    },
  };
}
