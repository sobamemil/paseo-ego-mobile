import { EgoMobileSettingsSchema } from "../shared/settings";

export type IntervalField = "handoffPollSeconds" | "idleReleaseSeconds";

/** Reject empty or incomplete drafts before converting them to numbers. */
export function parseInterval(field: IntervalField, text: string): number | null {
  if (!/^[0-9]+$/u.test(text)) return null;
  const result = EgoMobileSettingsSchema.shape[field].safeParse(Number(text));
  return result.success ? result.data : null;
}
