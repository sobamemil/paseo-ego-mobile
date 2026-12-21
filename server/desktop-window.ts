import { execCommand } from "@getpaseo/plugin/server";

export interface OpenDesktopEgoWindowOptions {
  readonly resolvedEgoPath: string;
  readonly platform: string;
  readonly runCommand?: (command: string, args: string[]) => Promise<unknown>;
}

export interface OpenDesktopEgoWindowResult {
  readonly ok: boolean;
  readonly reason?: string;
}

const EGO_LITE_BUNDLE_ID = "com.citrolabs.ego.lite";
const APP_CONTENTS_MARKER = ".app/Contents/";

function extractAppBundlePath(resolvedEgoPath: string): string | null {
  const markerIndex = resolvedEgoPath.indexOf(APP_CONTENTS_MARKER);
  if (markerIndex < 0) {
    return null;
  }
  return resolvedEgoPath.slice(0, markerIndex + ".app".length);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

/** Focus or launch the native desktop ego lite window without claiming any task space. */
export async function openDesktopEgoWindow({
  resolvedEgoPath,
  platform,
  runCommand = execCommand,
}: OpenDesktopEgoWindowOptions): Promise<OpenDesktopEgoWindowResult> {
  if (platform !== "darwin") {
    return { ok: false, reason: "unsupported_platform" };
  }
  const appBundlePath = extractAppBundlePath(resolvedEgoPath);
  const args = appBundlePath ? ["-a", appBundlePath] : ["-b", EGO_LITE_BUNDLE_ID];
  try {
    await runCommand("open", args);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}
