import { z } from "zod";
import { EgoFocusedInputSchema, egoInputRpc } from "../shared/contracts";
import type { WorkerBridge } from "./worker-manager";

export type InputRequest = z.input<typeof egoInputRpc.input>;
export type InputResult = z.output<typeof egoInputRpc.output>;
const TapResponse = z.object({ ok: z.literal(true), focusedInput: EgoFocusedInputSchema });

const DEFAULT_WHEEL_X_PIXELS = 200;
const DEFAULT_WHEEL_Y_PIXELS = 300;

export interface DispatchInputOptions {
  readonly viewportCenter?: { readonly x: number; readonly y: number };
}

/** Merge continuous wheel moves into one latest-wins dispatch. */
export function mergeWheelInput(previous: InputRequest, next: InputRequest): InputRequest | null {
  if (previous.event.kind !== "wheel" || next.event.kind !== "wheel") {
    return null;
  }
  if (previous.spaceId !== next.spaceId || previous.targetId !== next.targetId) {
    return null;
  }
  const merged: Extract<InputRequest["event"], { kind: "wheel" }> = {
    kind: "wheel",
    deltaX: previous.event.deltaX + next.event.deltaX,
    deltaY: previous.event.deltaY + next.event.deltaY,
  };
  if (typeof next.event.x === "number" && typeof next.event.y === "number") {
    merged.x = next.event.x;
    merged.y = next.event.y;
  } else if (typeof previous.event.x === "number" && typeof previous.event.y === "number") {
    merged.x = previous.event.x;
    merged.y = previous.event.y;
  }
  return { ...next, event: merged };
}

function isInputTimeoutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /input_timeout|CDP timeout|aborted|timed out|timeout|worker_request_timeout/i.test(message);
}

/** Normalize known transient transport/overload failures; unknown errors still propagate. */
export function normalizeInputDispatchError(error: unknown): InputResult | null {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "input_timeout") {
    return { ok: false, reason: "input_timeout" };
  }
  if (message === "input_overloaded" || message === "space_control_changed" || message === "target_not_in_space") {
    return { ok: false, reason: message };
  }
  if (isInputTimeoutError(error)) {
    return { ok: false, reason: "input_timeout" };
  }
  return null;
}

/** Called after the controller checks the space lease and the tab. */
export async function dispatchInput(
  bridge: WorkerBridge,
  { spaceId, targetId, event }: InputRequest,
  options: DispatchInputOptions = {},
): Promise<InputResult> {
  const target = { spaceId, targetId };
  const cdp = async (method: string, params: Record<string, unknown>) => {
    try {
      return await bridge.request("POST", "/cdp", { ...target, method, params });
    } catch (error) {
      if (isInputTimeoutError(error)) {
        throw new Error("input_timeout");
      }
      throw error;
    }
  };

  switch (event.kind) {
    case "tap":
    case "doubleTap": {
      const clickCount = event.kind === "doubleTap" ? 2 : event.clickCount ?? 1;
      let response: unknown;
      try {
        response = await bridge.request("POST", "/input/tap", {
          ...target, x: event.x, y: event.y, clickCount,
        });
      } catch (error) {
        if (isInputTimeoutError(error)) {
          return { ok: false, reason: "input_timeout" };
        }
        throw error;
      }
      // Never replay a potentially successful click after an ambiguous response.
      const { focusedInput } = TapResponse.parse(response);
      return { ok: true, reason: null, focusedInput };
    }
    case "rightClick": {
      const mouse = { x: event.x, y: event.y, button: "right", clickCount: 1 };
      await cdp("Input.dispatchMouseEvent", { ...mouse, type: "mousePressed", buttons: 2 });
      await cdp("Input.dispatchMouseEvent", { ...mouse, type: "mouseReleased", buttons: 0 });
      break;
    }
    case "wheel": {
      const hasExplicitCoords = typeof event.x === "number"
        && Number.isFinite(event.x)
        && typeof event.y === "number"
        && Number.isFinite(event.y);
      const anchor = hasExplicitCoords
        ? { x: Math.round(event.x!), y: Math.round(event.y!) }
        : (options.viewportCenter ?? { x: DEFAULT_WHEEL_X_PIXELS, y: DEFAULT_WHEEL_Y_PIXELS });
      await cdp("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: anchor.x,
        y: anchor.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
      });
      break;
    }
    case "insertText":
      try {
        await cdp("Input.insertText", { text: event.text });
      } catch (error) {
        if (error instanceof Error && error.message === "input_timeout") {
          throw error;
        }
        throw new Error("insert_text_failed");
      }
      break;
    case "textDelta":
      try {
        await bridge.request("POST", "/input/text-delta", {
          ...target,
          deleteCount: event.deleteCount,
          insertText: event.insertText,
        });
      } catch (error) {
        if (isInputTimeoutError(error)) {
          return { ok: false, reason: "input_timeout" };
        }
        // Never surface bridge error details that might contain typed text.
        return { ok: false, reason: "text_delta_failed" };
      }
      break;
    case "keyPress": {
      const key = keyDefinition(event.key);
      await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...key });
      await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...key });
      if (event.key === "Tab") {
        // Tab can move focus from one field into a password field. Re-probe
        // focus metadata (never values) so the client can mask in time. A
        // failed probe must not fail the key press itself.
        const response = await bridge.request("POST", "/input/focus", target)
          .catch(() => null);
        const probe = response === null ? null : TapResponse.safeParse(response);
        return probe?.success
          ? { ok: true, reason: null, focusedInput: probe.data.focusedInput }
          : { ok: true, reason: null };
      }
      break;
    }
    case "dialog":
      try {
        await cdp("Page.handleJavaScriptDialog", {
          accept: event.action === "accept",
          promptText: event.promptText,
        });
      } catch (error) {
        if (error instanceof Error && error.message === "input_timeout") {
          throw error;
        }
        throw new Error("dialog_failed");
      }
      break;
  }
  return { ok: true, reason: null };
}

/** CDP key definitions for the quick-key bar. */
function keyDefinition(key: string): Record<string, unknown> {
  switch (key) {
    case "Enter":
      return { key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    case "Tab":
      return { key: "Tab", code: "Tab", text: "\t", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 };
    case "Backspace":
      return { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 };
    case "Escape":
      return { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
    case "ArrowUp":
      return { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38 };
    case "ArrowDown":
      return { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40, nativeVirtualKeyCode: 40 };
    default:
      return {
        key,
        code: "Key" + key.toUpperCase(),
        text: key,
        windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0),
        nativeVirtualKeyCode: key.toUpperCase().charCodeAt(0),
      };
  }
}
