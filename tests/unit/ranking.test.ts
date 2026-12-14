import { describe, expect, it } from 'vitest'
import { computeUsageBoost, rankScore, RankTier } from '@/search/ranking'
import type { UsageEntry } from '@/types'

describe('computeUsageBoost', () => {
  it('returns 0 for an undefined entry', () => {
    expect(computeUsageBoost(undefined)).toBe(0)
  })

  it('caps the frequency boost at count=50 (100 points)', () => {
    const now = Date.now()
    const entry: UsageEntry = { count: 1000, lastUsedAt: now - 60 * 24 * 60 * 60 * 1000 } // old, no recency bonus
    // frequency capped at min(1000,50)*2 = 100, recency = 0 (older than 30 days)
    expect(computeUsageBoost(entry, now)).toBe(100)
  })

  it('gives +20 recency bonus for use within the last day', () => {
    const now = Date.now()
    const entry: UsageEntry = { count: 0, lastUsedAt: now - 60 * 60 * 1000 } // 1 hour ago
    expect(computeUsageBoost(entry, now)).toBe(20)
  })

  it('gives +10 recency bonus for use within the last week (but more than a day ago)', () => {
    const now = Date.now()
    const entry: UsageEntry = { count: 0, lastUsedAt: now - 3 * 24 * 60 * 60 * 1000 } // 3 days ago
    expect(computeUsageBoost(entry, now)).toBe(10)
  })

  it('gives +4 recency bonus for use within the last month (but more than a week ago)', () => {
    const now = Date.now()
    const entry: UsageEntry = { count: 0, lastUsedAt: now - 20 * 24 * 60 * 60 * 1000 } // 20 days ago
    expect(computeUsageBoost(entry, now)).toBe(4)
  })

  it('gives 0 recency bonus beyond 30 days', () => {
    const now = Date.now()
    const entry: UsageEntry = { count: 0, lastUsedAt: now - 40 * 24 * 60 * 60 * 1000 }
    expect(computeUsageBoost(entry, now)).toBe(0)
  })

  it('caps the total boost at 120 even with high frequency and recency', () => {
    const now = Date.now()
    const entry: UsageEntry = { count: 1000, lastUsedAt: now } // 100 + 20 = 120, exactly at cap
    expect(computeUsageBoost(entry, now)).toBe(120)
  })
})

describe('rankScore', () => {
  it('orders by tier before whole-word hits, compactness or usage', () => {
    expect(rankScore(RankTier.NameWords, 0, 255, 0)).toBeGreaterThan(rankScore(RankTier.Host, 255, 0, 120))
  })

  it('prefers whole words and shorter gaps before usage', () => {
    expect(rankScore(RankTier.NameWords, 1, 200, 0)).toBeGreaterThan(rankScore(RankTier.NameWords, 0, 0, 120))
    expect(rankScore(RankTier.NameWords, 1, 2, 0)).toBeGreaterThan(rankScore(RankTier.NameWords, 1, 3, 120))
    expect(rankScore(RankTier.NameWords, 1, 2, 2)).toBeGreaterThan(rankScore(RankTier.NameWords, 1, 2, 0))
  })
})
