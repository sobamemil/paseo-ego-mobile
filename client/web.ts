import { Linking, Platform } from "react-native";

// The only module allowed to touch DOM globals. Everything else receives
// plain values from here. Gated on Platform.OS === "web" at the call site.

// This plugin typechecks without the DOM library. Declare only what this module uses.
declare const window: {
  open(url: string, target: string, features: string): unknown;
  document: {
    createElement(tagName: string): {
      src?: string;
      setAttribute(name: string, value: string): void;
      style: Record<string, string>;
      appendChild(child: unknown): void;
      remove(): void;
      addEventListener(type: string, listener: () => void): void;
    };
  };
};

export const isWeb = Platform.OS === "web";

export async function openExternal(url: string): Promise<void> {
  if (isWeb) {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await Linking.openURL(url);
}

/**
 * Web-only: mount a base64 frame as an <img> inside the given container element.
 * Returns a disposer. No-ops on native, where FrameImage renders via RN Image.
 */
export function attachFrameImage(
  container: unknown,
  dataBase64: string,
  mimeType: string,
): () => void {
  if (!isWeb || !container) return () => {};
  const img = window.document.createElement("img");
  img.src = "data:" + mimeType + ";base64," + dataBase64;
  img.style.width = "100%";
  img.style.height = "100%";
  img.style.objectFit = "contain";
  (container as { appendChild(child: unknown): void }).appendChild(img);
  return () => img.remove();
}