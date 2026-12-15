export const SENTINEL = "\u200B";
export const MAX_DELETE_COUNT = 200;
export const MAX_INSERT_LENGTH = 1000;

export interface TextDelta {
  readonly deleteCount: number;
  readonly insertText: string;
}

export interface NormalizedSentinelInput {
  readonly buffer: string;
  readonly sentinelDeleted: boolean;
}

export interface DirectInputQueueOptions {
  /**
   * Prefix buffer with SENTINEL to detect Backspace on empty fields.
   * Must be false on iOS (protects secureTextEntry and Korean IME markedTextRange)
   * and always false when masked is true. Enable only on Android non-masked fields.
   */
  readonly useSentinel?: boolean;
}

export interface EnqueueKeyOptions {
  /** Cancel the queued key if any preceding textDelta fails. Default: true. */
  readonly cancelOnDeltaFailure?: boolean;
  /** Sentinel mode to adopt for typing that follows this key (e.g. Tab into password). */
  readonly nextUseSentinel?: boolean;
}

export interface DirectInputQueue {
  update(rawNextText: string): string;
  backspace(): void;
  enqueueKey(sendKey: () => Promise<boolean>, options?: EnqueueKeyOptions): Promise<boolean>;
  flush(): Promise<boolean>;
  reset(nextUseSentinel?: boolean): void;
  setUseSentinel(nextUseSentinel: boolean): string;
  getBuffer(): string;
  isUsingSentinel(): boolean;
}

function clampDeleteCount(count: number): number {
  if (!Number.isFinite(count) || count <= 0) {
    return 0;
  }
  return Math.min(MAX_DELETE_COUNT, Math.trunc(count));
}

function clipInsertText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  let output = "";
  for (const codePoint of text) {
    if (output.length + codePoint.length > maxLength) {
      break;
    }
    output += codePoint;
  }
  return output;
}

function stripSentinelPrefix(text: string, useSentinel: boolean): string {
  if (useSentinel && text.startsWith(SENTINEL)) {
    return text.slice(SENTINEL.length);
  }
  return text;
}

/**
 * Normalize raw input from a sentinel-prefixed TextInput (Android non-masked only).
 * Detects whether the leading SENTINEL was deleted (Backspace) vs preserved
 * even if the caret temporarily landed before the sentinel.
 */
export function normalizeSentinelInput(rawText: string): NormalizedSentinelInput {
  if (rawText.startsWith(SENTINEL)) {
    const body = rawText.slice(SENTINEL.length);
    const cleaned = body.includes(SENTINEL) ? body.replaceAll(SENTINEL, "") : body;
    return { buffer: SENTINEL + cleaned, sentinelDeleted: false };
  }
  if (rawText.includes(SENTINEL)) {
    return { buffer: SENTINEL + rawText.replaceAll(SENTINEL, ""), sentinelDeleted: false };
  }
  return { buffer: SENTINEL + rawText, sentinelDeleted: true };
}

/**
 * Compute code-point-safe net text delta from previousText to nextText.
 * Never splits UTF-16 surrogate pairs. When useSentinel is false, diffs plain
 * code points directly with zero sentinel stripping or phantom deletes.
 */
export function computeTextDelta(
  previousText: string,
  nextText: string,
  useSentinel?: boolean,
): TextDelta {
  const sentinelActive = useSentinel ?? previousText.startsWith(SENTINEL);
  if (sentinelActive && previousText.startsWith(SENTINEL)) {
    const normalized = normalizeSentinelInput(nextText);
    const prevBody = previousText.slice(SENTINEL.length);
    const nextBody = normalized.buffer.slice(SENTINEL.length);
    if (normalized.sentinelDeleted) {
      const extraDeleted = Array.from(prevBody).length;
      return {
        deleteCount: clampDeleteCount(1 + extraDeleted),
        insertText: clipInsertText(nextBody, MAX_INSERT_LENGTH),
      };
    }
    return diffCodePoints(prevBody, nextBody);
  }
  return diffCodePoints(previousText, nextText);
}

function diffCodePoints(previousText: string, nextText: string): TextDelta {
  const prevPoints = Array.from(previousText);
  const nextPoints = Array.from(nextText);
  let prefix = 0;
  const limit = Math.min(prevPoints.length, nextPoints.length);
  while (prefix < limit && prevPoints[prefix] === nextPoints[prefix]) {
    prefix += 1;
  }
  return {
    deleteCount: clampDeleteCount(prevPoints.length - prefix),
    insertText: clipInsertText(nextPoints.slice(prefix).join(""), MAX_INSERT_LENGTH),
  };
}

interface BufferSnapshot {
  readonly baseDeletes: number;
  readonly buffer: string;
}

interface Segment {
  useSentinel: boolean;
  acked: BufferSnapshot;
  latest: BufferSnapshot;
}

interface QueuedKey {
  readonly sendKey: () => Promise<boolean>;
  readonly cancelOnDeltaFailure: boolean;
  readonly resolve: (ok: boolean) => void;
  readonly after: Segment;
}

function emptyBuffer(useSentinel: boolean): string {
  return useSentinel ? SENTINEL : "";
}

function createEmptySegment(useSentinel: boolean): Segment {
  const initial = emptyBuffer(useSentinel);
  return {
    useSentinel,
    acked: { baseDeletes: 0, buffer: initial },
    latest: { baseDeletes: 0, buffer: initial },
  };
}

function isSegmentCaughtUp(segment: Segment): boolean {
  return (
    segment.acked.baseDeletes === segment.latest.baseDeletes &&
    segment.acked.buffer === segment.latest.buffer
  );
}

function diffSegment(segment: Segment): TextDelta {
  const { acked, latest, useSentinel } = segment;
  if (latest.baseDeletes > acked.baseDeletes) {
    const ackedBody = stripSentinelPrefix(acked.buffer, useSentinel);
    const remaining = stripSentinelPrefix(latest.buffer, useSentinel);
    const ackedBodyLen = Array.from(ackedBody).length;
    const extraBaseDeletes = latest.baseDeletes - acked.baseDeletes;
    return {
      deleteCount: clampDeleteCount(ackedBodyLen + extraBaseDeletes),
      insertText: clipInsertText(remaining, MAX_INSERT_LENGTH),
    };
  }
  return computeTextDelta(acked.buffer, latest.buffer, useSentinel);
}

/**
 * Single-flight coalescing input queue. Sends at most one textDelta or keyPress
 * RPC at a time, coalesces keystrokes received while an RPC is in flight into
 * one subsequent net delta, and strictly serializes key barriers (Enter, Tab,
 * Escape, Backspace) against surrounding typing.
 */
export function createDirectInputQueue(
  send: (delta: TextDelta) => Promise<boolean>,
  options: DirectInputQueueOptions = {},
): DirectInputQueue {
  let active: Segment = createEmptySegment(Boolean(options.useSentinel));
  const queuedKeys: QueuedKey[] = [];
  let inFlight = false;
  let generation = 0;
  let hadFailureSinceIdle = false;
  const idleWaiters = new Set<(ok: boolean) => void>();

  function tailSegment(): Segment {
    return queuedKeys.length > 0 ? queuedKeys[queuedKeys.length - 1].after : active;
  }

  function isFullyIdle(): boolean {
    return !inFlight && isSegmentCaughtUp(active) && queuedKeys.length === 0;
  }

  function resolveIdleWaiters(ok: boolean): void {
    if (!isFullyIdle()) {
      return;
    }
    if (idleWaiters.size === 0) {
      return;
    }
    const outcome = ok && !hadFailureSinceIdle;
    hadFailureSinceIdle = false;
    for (const resolve of [...idleWaiters]) {
      idleWaiters.delete(resolve);
      resolve(outcome);
    }
  }

  function cancelRemainingKeysFromFailure(preserveLatestSegment: Segment): void {
    const finalTail = queuedKeys.length > 0
      ? queuedKeys[queuedKeys.length - 1].after
      : preserveLatestSegment;
    while (queuedKeys.length > 0) {
      const dropped = queuedKeys.shift()!;
      dropped.resolve(false);
    }
    active = {
      useSentinel: finalTail.useSentinel,
      acked: finalTail.latest,
      latest: finalTail.latest,
    };
  }

  function handleDeltaFailure(): void {
    hadFailureSinceIdle = true;
    // Stop retrying in a loop and resync current segment cleanly.
    active.acked = active.latest;
    // Cancel queued keys that depend on the preceding delta succeeding (e.g. Enter).
    while (queuedKeys.length > 0 && queuedKeys[0].cancelOnDeltaFailure) {
      const dropped = queuedKeys.shift()!;
      dropped.resolve(false);
      active = {
        useSentinel: dropped.after.useSentinel,
        acked: dropped.after.latest,
        latest: dropped.after.latest,
      };
    }
    if (queuedKeys.length > 0) {
      pump();
    } else {
      resolveIdleWaiters(false);
    }
  }

  function pump(): void {
    if (inFlight) {
      return;
    }
    if (!isSegmentCaughtUp(active)) {
      const target = active.latest;
      const delta = diffSegment(active);
      if (delta.deleteCount === 0 && delta.insertText.length === 0) {
        active.acked = target;
      } else {
        inFlight = true;
        const callGeneration = generation;
        let request: Promise<boolean>;
        try {
          request = Promise.resolve(send(delta));
        } catch {
          if (callGeneration !== generation) return;
          inFlight = false;
          handleDeltaFailure();
          return;
        }
        request.then(
          (ok) => {
            if (callGeneration !== generation) return;
            inFlight = false;
            if (ok) {
              active.acked = target;
              pump();
            } else {
              handleDeltaFailure();
            }
          },
          () => {
            if (callGeneration !== generation) return;
            inFlight = false;
            handleDeltaFailure();
          },
        );
        return;
      }
    }

    if (queuedKeys.length > 0) {
      const nextKey = queuedKeys.shift()!;
      inFlight = true;
      const callGeneration = generation;
      let request: Promise<boolean>;
      try {
        request = Promise.resolve(nextKey.sendKey());
      } catch {
        if (callGeneration !== generation) return;
        inFlight = false;
        hadFailureSinceIdle = true;
        cancelRemainingKeysFromFailure(nextKey.after);
        nextKey.resolve(false);
        resolveIdleWaiters(false);
        return;
      }
      request.then(
        (ok) => {
          if (callGeneration !== generation) return;
          inFlight = false;
          if (ok) {
            active = nextKey.after;
            nextKey.resolve(true);
            pump();
          } else {
            // If a key barrier (e.g. Tab) fails, never leak post-key typing into the old field.
            hadFailureSinceIdle = true;
            cancelRemainingKeysFromFailure(nextKey.after);
            nextKey.resolve(false);
            resolveIdleWaiters(false);
          }
        },
        () => {
          if (callGeneration !== generation) return;
          inFlight = false;
          hadFailureSinceIdle = true;
          cancelRemainingKeysFromFailure(nextKey.after);
          nextKey.resolve(false);
          resolveIdleWaiters(false);
        },
      );
      return;
    }

    resolveIdleWaiters(true);
  }

  return {
    update(rawNextText: string): string {
      if (isFullyIdle()) {
        hadFailureSinceIdle = false;
      }
      const target = tailSegment();
      if (target.useSentinel) {
        const normalized = normalizeSentinelInput(rawNextText);
        target.latest = {
          baseDeletes: target.latest.baseDeletes + (normalized.sentinelDeleted ? 1 : 0),
          buffer: normalized.buffer,
        };
      } else {
        target.latest = {
          baseDeletes: target.latest.baseDeletes,
          buffer: rawNextText,
        };
      }
      pump();
      return target.latest.buffer;
    },

    backspace(): void {
      if (isFullyIdle()) {
        hadFailureSinceIdle = false;
      }
      const target = tailSegment();
      const empty = emptyBuffer(target.useSentinel);
      if (target.latest.buffer === empty) {
        target.latest = {
          baseDeletes: target.latest.baseDeletes + 1,
          buffer: empty,
        };
      } else {
        const body = stripSentinelPrefix(target.latest.buffer, target.useSentinel);
        const points = Array.from(body);
        points.pop();
        target.latest = {
          baseDeletes: target.latest.baseDeletes,
          buffer: empty + points.join(""),
        };
      }
      pump();
    },

    enqueueKey(sendKey: () => Promise<boolean>, keyOptions: EnqueueKeyOptions = {}): Promise<boolean> {
      if (isFullyIdle()) {
        hadFailureSinceIdle = false;
      }
      const cancelOnDeltaFailure = keyOptions.cancelOnDeltaFailure ?? true;
      const nextUseSentinel = keyOptions.nextUseSentinel ?? tailSegment().useSentinel;
      return new Promise<boolean>((resolve) => {
        queuedKeys.push({
          sendKey,
          cancelOnDeltaFailure,
          resolve,
          after: createEmptySegment(nextUseSentinel),
        });
        pump();
      });
    },

    flush(): Promise<boolean> {
      if (isFullyIdle()) {
        const outcome = !hadFailureSinceIdle;
        hadFailureSinceIdle = false;
        return Promise.resolve(outcome);
      }
      return new Promise<boolean>((resolve) => {
        idleWaiters.add(resolve);
      });
    },

    reset(nextUseSentinel?: boolean): void {
      const mode = nextUseSentinel ?? tailSegment().useSentinel;
      generation += 1;
      inFlight = false;
      hadFailureSinceIdle = false;
      while (queuedKeys.length > 0) {
        queuedKeys.shift()!.resolve(false);
      }
      active = createEmptySegment(mode);
      for (const resolve of [...idleWaiters]) {
        idleWaiters.delete(resolve);
        resolve(false);
      }
    },

    setUseSentinel(nextUseSentinel: boolean): string {
      const target = tailSegment();
      if (target.useSentinel === nextUseSentinel) {
        return target.latest.buffer;
      }
      const currentBody = stripSentinelPrefix(target.latest.buffer, target.useSentinel);
      if (!nextUseSentinel) {
        // Switching sentinel -> plain (e.g. entering masked password field): strip SENTINEL cleanly.
        target.useSentinel = false;
        target.acked = {
          baseDeletes: target.acked.baseDeletes,
          buffer: stripSentinelPrefix(target.acked.buffer, true),
        };
        target.latest = {
          baseDeletes: target.latest.baseDeletes,
          buffer: currentBody,
        };
        return target.latest.buffer;
      }
      // Switching plain -> sentinel: only rewrite when empty to never disrupt active typing/IME.
      if (currentBody.length === 0 && target.acked.buffer.length === 0) {
        target.useSentinel = true;
        target.acked = { baseDeletes: target.acked.baseDeletes, buffer: SENTINEL };
        target.latest = { baseDeletes: target.latest.baseDeletes, buffer: SENTINEL };
      }
      return target.latest.buffer;
    },

    getBuffer(): string {
      return tailSegment().latest.buffer;
    },

    isUsingSentinel(): boolean {
      return tailSegment().useSentinel;
    },
  };
}
