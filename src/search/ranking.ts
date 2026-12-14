import type { UsageEntry } from '@/types'

export const enum RankTier {
  Mixed = 1,
  Folder,
  UrlPath,
  Host,
  NameWords,
  NamePrefix,
  Address,
  NameExact,
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Frequency and recency break ties without overtaking stronger text evidence. */
export function computeUsageBoost(entry: UsageEntry | undefined, now: number = Date.now()): number {
  if (!entry) return 0
  const frequency = Math.min(entry.count, 50) * 2
  const age = now - entry.lastUsedAt
  const recency = age < DAY_MS ? 20 : age < 7 * DAY_MS ? 10 : age < 30 * DAY_MS ? 4 : 0
  return frequency + recency
}

/** Compare tier, whole-word count, proximity, and finally usage. */
export function rankScore(tier: RankTier, exact: number, gap: number, usage: number): number {
  return tier * 10_000_000 + (Math.min(exact, 255) * 256 + 255 - Math.min(gap, 255)) * 128 + usage
}
