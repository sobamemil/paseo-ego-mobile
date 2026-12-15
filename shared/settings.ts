import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** Host-scoped so the daemon-side worker manager can read the same values as the client. */
export const EgoMobileSettingsSchema = z.object({
  /** Absolute path to the ego-browser binary. Empty means resolve from PATH. */
  egoBrowserPath: z.string().default(""),
  frameFormat: z.enum(["webp", "jpeg"]).default("jpeg"),
  quality: z.enum(["low", "medium", "high"]).default("medium"),
  notifyOnHandoff: z.boolean().default(true),
  handoffPollSeconds: z.number().int().min(3).max(60).default(5),
  defaultProfileId: z.string().default(""),
  idleReleaseSeconds: z.number().int().min(30).max(900).default(120),
});

export type EgoMobileSettings = z.output<typeof EgoMobileSettingsSchema>;

export const egoMobileSettings = defineSettings({
  id: "ego-mobile",
  scope: "host",
  version: 1,
  schema: EgoMobileSettingsSchema,
});

/** Crisp low-latency JPEG encoding quality and settle timings per preset. */
export const QUALITY_MAP: Record<EgoMobileSettings["quality"], { quality: number; settleMs: number }> = {
  low: { quality: 52, settleMs: 360 },
  medium: { quality: 68, settleMs: 240 },
  high: { quality: 82, settleMs: 180 },
};