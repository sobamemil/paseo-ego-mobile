import { DEFAULT_SEARCH_ENGINE_URL, EgoMobileSettingsSchema } from "../shared/settings";

export type IntervalField = "handoffPollSeconds" | "idleReleaseSeconds";
export type SearchEnginePresetId = "google" | "duckduckgo" | "naver" | "custom";

export const SEARCH_ENGINE_PRESETS = [
  { id: "google", label: "Google", url: DEFAULT_SEARCH_ENGINE_URL },
  { id: "duckduckgo", label: "DuckDuckGo", url: "https://duckduckgo.com/?q={query}" },
  { id: "naver", label: "Naver", url: "https://search.naver.com/search.naver?query={query}" },
] as const;

/** Reject empty or incomplete drafts before converting them to numbers. */
export function parseInterval(field: IntervalField, text: string): number | null {
  if (!/^[0-9]+$/u.test(text)) return null;
  const result = EgoMobileSettingsSchema.shape[field].safeParse(Number(text));
  return result.success ? result.data : null;
}

/** Identify which search engine preset matches a saved URL template. */
export function detectSearchEnginePreset(url: string): SearchEnginePresetId {
  const trimmed = url.trim();
  if (!trimmed) {
    return "google";
  }
  const match = SEARCH_ENGINE_PRESETS.find((preset) => preset.url === trimmed);
  return match ? match.id : "custom";
}

/** Resolve the URL template for a built-in search engine preset. */
export function searchEnginePresetUrl(preset: Exclude<SearchEnginePresetId, "custom">): string {
  const found = SEARCH_ENGINE_PRESETS.find((entry) => entry.id === preset);
  return found ? found.url : DEFAULT_SEARCH_ENGINE_URL;
}
