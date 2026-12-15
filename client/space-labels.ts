import type { EgoSummaryEvent } from "../shared/contracts";

export function selectedSpaceTitle(summary: EgoSummaryEvent | null, id: number | null): string | null {
  if (!summary?.available || id === null) return null;
  const space = summary.spaces.find(item => item.id === id)
    ?? summary.waitingSpaces.find(item => item.id === id);
  return space?.name?.trim() || null;
}

export function displayProfile(
  name: string | null | undefined,
  fallback: string,
  index?: number,
): string {
  const trimmed = name?.trim();
  if (trimmed) {
    return trimmed;
  }
  return index !== undefined ? `${fallback} ${index + 1}` : fallback;
}
