import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_SEARCH_ENGINE_URL = "https://www.google.com/search?q={query}";

/** Validate optional http/https search URL template (empty resets to default). */
export function isValidSearchEngineUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return true;
  }
  const probe = trimmed.includes("{query}")
    ? trimmed.replaceAll("{query}", "query")
    : trimmed;
  try {
    const parsed = new URL(probe);
    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    return isHttp && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Host-scoped so the daemon-side worker manager can read the same values as the client. */
export const EgoMobileSettingsSchema = z.object({
  /** Absolute path to the ego-browser binary. Empty means resolve dynamically. */
  egoBrowserPath: z.string().default(""),
  frameFormat: z.enum(["webp", "jpeg"]).default("jpeg"),
  quality: z.enum(["low", "medium", "high"]).default("medium"),
  notifyOnHandoff: z.boolean().default(true),
  handoffPollSeconds: z.number().int().min(3).max(60).default(5),
  defaultProfileId: z.string().default(""),
  idleReleaseSeconds: z.number().int().min(30).max(900).default(120),
  enableAgentBindingHook: z.boolean().default(true),
  autoResumeAgent: z.boolean().default(true),
  showUnassignedBanner: z.boolean().default(false),
  searchEngineUrl: z
    .string()
    .default(DEFAULT_SEARCH_ENGINE_URL)
    .refine(isValidSearchEngineUrl, "Search engine URL must use http or https")
    .transform((value) => value.trim() || DEFAULT_SEARCH_ENGINE_URL),
});

export type EgoMobileSettings = z.output<typeof EgoMobileSettingsSchema>;

export const egoMobileSettings = defineSettings({
  id: "ego-mobile",
  scope: "host",
  version: 1,
  schema: EgoMobileSettingsSchema,
});

export const DeviceDisplayModeSchema = z.enum(["auto", "desktop_app", "mobile_stream", "hidden"]);
export type DeviceDisplayMode = z.infer<typeof DeviceDisplayModeSchema>;

export const EgoMobileDeviceSettingsSchema = z.object({
  displayMode: DeviceDisplayModeSchema.default("auto"),
  autoFocusDesktopApp: z.boolean().default(true),
});
export type EgoMobileDeviceSettings = z.infer<typeof EgoMobileDeviceSettingsSchema>;

export const egoMobileDeviceSettings = defineSettings({
  id: "ego-mobile-device",
  scope: "device",
  version: 1,
  schema: EgoMobileDeviceSettingsSchema,
});

/** Crisp low-latency JPEG encoding quality and settle timings per preset. */
export const QUALITY_MAP: Record<EgoMobileSettings["quality"], { quality: number; settleMs: number }> = {
  low: { quality: 52, settleMs: 360 },
  medium: { quality: 68, settleMs: 240 },
  high: { quality: 82, settleMs: 180 },
};
