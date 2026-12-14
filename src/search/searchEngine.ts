import type { BookmarkDocument, BookmarkSource, MatchRange, SearchResult, UsageHistory } from '@/types'
import { computeUsageBoost, rankScore, RankTier } from './ranking'

type FieldKind = 'name' | 'host' | 'urlPath' | 'folder'
type Field = { kind: FieldKind; text: string; words: { start: number; end: number }[]; offset: number }
type Hit = MatchRange & { exact: boolean }
type FieldMatch = { field: Field; hits: Hit[] }
interface IndexedDocument {
  document: BookmarkDocument
  fields: Field[]
  title: string
  url: string
}

function indexField(kind: FieldKind, text: string, offset = 0): Field {
  const words = Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+/gu), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }))
  return { kind, text, words, offset }
}

function indexDocument(document: BookmarkDocument): IndexedDocument {
  // A URL displayed as a fallback title must not be indexed as a second field.
  const title = document.name === document.url ? '' : document.name
  const fields: Field[] = []
  if (title) fields.push(indexField('name', title))

  // Work with the original URL's offsets for highlighting. Ignore credentials,
  // query parameters and fragments for ordinary word searches.
  const address = /^(?:[a-z][a-z\d+.-]*:)?\/\/([^/?#]*)([^?#]*)/i.exec(document.url)
  if (address) {
    const authority = address[1]
    const hostStart = address[0].indexOf('//') + 2 + authority.lastIndexOf('@') + 1
    const host = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d+$/, '')
    if (host) fields.push(indexField('host', host, hostStart))
    if (address[2]) fields.push(indexField('urlPath', address[2], address[0].length - address[2].length))
  } else {
    const path = document.url.split(/[?#]/, 1)[0].replace(/^[a-z][a-z\d+.-]*:/i, '')
    if (path) fields.push(indexField('urlPath', path, document.url.indexOf(path)))
  }

  if (document.path) fields.push(indexField('folder', document.path))
  return { document, fields, title: tokenize(title).join(' '), url: document.url.toLowerCase() }
}

/** Whitespace and case do not change either candidate admission or rank. */
export function tokenize(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean)
}

function nextHit(field: Field, token: string, cursor: number): Hit | undefined {
  for (const word of field.words) {
    if (word.start < cursor) continue
    const text = field.text.slice(word.start, word.start + token.length)
    if (text.toLowerCase() === token) {
      return { start: word.start, end: word.start + text.length, exact: word.start + text.length === word.end }
    }
  }
}

function quality(matches: FieldMatch[]): { exact: number; gap: number } {
  let exact = 0
  let gap = 0
  for (const { hits } of matches) {
    hits.forEach((hit, i) => {
      if (hit.exact) exact++
      if (i > 0) gap += hit.start - hits[i - 1].end
    })
  }
  return { exact, gap }
}

function orderedMatch(field: Field, tokens: string[]): FieldMatch | undefined {
  // Try every valid start so an early, widely separated occurrence cannot
  // hide a closer match later in the same title or URL path.
  let start = 0
  let best: FieldMatch | undefined
  let bestQuality = { exact: -1, gap: Infinity }
  for (let first = nextHit(field, tokens[0], start); first; first = nextHit(field, tokens[0], start)) {
    start = first.start + 1
    const hits = [first]
    for (let i = 1; i < tokens.length; i++) {
      const match = nextHit(field, tokens[i], hits[i - 1].end)
      if (!match) break
      hits.push(match)
    }
    if (hits.length !== tokens.length) continue
    const candidate = { field, hits }
    const candidateQuality = quality([candidate])
    if (candidateQuality.exact > bestQuality.exact ||
        (candidateQuality.exact === bestQuality.exact && candidateQuality.gap < bestQuality.gap)) {
      best = candidate
      bestQuality = candidateQuality
    }
  }
  return best
}

/** Ordered groups in distinct fields; their order is not tied to indexing order. */
function crossFieldMatch(fields: Field[], tokens: string[]): FieldMatch[] | undefined {
  if (tokens.length < 2 || fields.length < 2) return
  const memo = new Map<string, FieldMatch[] | undefined>()
  const solve = (start: number, used: number): FieldMatch[] | undefined => {
    if (start === tokens.length) return []
    const key = `${start}:${used}`
    if (memo.has(key)) return memo.get(key)
    let best: FieldMatch[] | undefined
    let bestQuality = { exact: -1, gap: Infinity }
    for (const [i, field] of fields.entries()) {
      if (used & (1 << i)) continue
      for (let end = start + 1; end <= tokens.length; end++) {
        const match = orderedMatch(field, tokens.slice(start, end))
        if (!match) break
        const rest = solve(end, used | (1 << i))
        if (!rest) continue
        const candidate = [match, ...rest]
        const candidateQuality = quality(candidate)
        if (!best || candidate.length < best.length ||
            (candidate.length === best.length && (candidateQuality.exact > bestQuality.exact ||
              (candidateQuality.exact === bestQuality.exact && candidateQuality.gap < bestQuality.gap)))) {
          best = candidate
          bestQuality = candidateQuality
        }
      }
    }
    memo.set(key, best)
    return best
  }
  return solve(0, 0)
}

function addressQuery(query: string): boolean {
  return !/\s/.test(query) && (/[\/?#]/.test(query) || /^[^.]\S*\.[\p{L}\d-]+(?::\d+)?$/u.test(query))
}

function resultFor(indexed: IndexedDocument, tokens: string[], query: string, usage: number): SearchResult | undefined {
  const { document, fields } = indexed
  if (addressQuery(query)) {
    const start = indexed.url.indexOf(query)
    if (start !== -1) return {
      document, score: rankScore(indexed.url === query ? RankTier.NameExact : RankTier.Address, 1, 0, usage),
      urlMatches: [{ start, end: start + query.length }],
    }
  }

  let tier = RankTier.Mixed
  let matches: FieldMatch[] | undefined
  for (const field of fields) {
    const match = orderedMatch(field, tokens)
    if (!match) continue
    if (field.kind === 'name') {
      tier = indexed.title === query ? RankTier.NameExact
        : indexed.title.startsWith(query) ? RankTier.NamePrefix : RankTier.NameWords
    } else {
      tier = field.kind === 'host' ? RankTier.Host
        : field.kind === 'urlPath' ? RankTier.UrlPath : RankTier.Folder
    }
    matches = [match]
    break
  }
  matches ??= crossFieldMatch(fields, tokens)
  if (!matches) return

  const nameMatches: MatchRange[] = []
  const urlMatches: MatchRange[] = []
  for (const { field, hits } of matches) {
    if (field.kind === 'folder') continue
    const ranges = field.kind === 'name' ? nameMatches : urlMatches
    ranges.push(...hits.map(({ start, end }) => ({ start: start + field.offset, end: end + field.offset })))
  }
  const { exact, gap } = quality(matches)
  return { document, score: rankScore(tier, exact, gap, usage), nameMatches, urlMatches }
}

export interface SearchOptions {
  limit?: number
  usage?: UsageHistory
}

export class SearchEngine {
  private indexed: IndexedDocument[] = []
  private sources = new Map<string, BookmarkSource[]>()

  constructor(documents: BookmarkDocument[] = []) {
    this.setDocuments(documents)
  }

  setDocuments(documents: BookmarkDocument[]): void {
    this.indexed = documents.map(indexDocument)
    this.sources = new Map()
    for (const document of documents) {
      const source = document.source ?? 'bookmark'
      const group = this.sources.get(document.url)
      if (!group) this.sources.set(document.url, [source])
      else if (!group.includes(source)) group.push(source)
    }
  }

  get size(): number {
    return this.indexed.length
  }

  search(query: string, options: SearchOptions = {}): SearchResult[] {
    const limit = options.limit ?? 8
    if (limit <= 0) return []
    const usage = options.usage ?? {}
    const tokens = tokenize(query)
    const normalized = tokens.join(' ')
    const now = Date.now()
    const ranked: SearchResult[] = []
    for (const indexed of this.indexed) {
      const { document } = indexed
      const boost = computeUsageBoost(usage[document.id], now)
      const result = tokens.length ? resultFor(indexed, tokens, normalized, boost) : { document, score: boost }
      if (result) ranked.push(result)
    }
    ranked.sort((a, b) => b.score - a.score || a.document.name.localeCompare(b.document.name))

    // Rank first, so a less descriptive duplicate cannot hide a valid match.
    // Full URL identity conservatively preserves different queries and anchors.
    const seen = new Set<string>()
    const results: SearchResult[] = []
    for (const result of ranked) {
      if (seen.has(result.document.url)) continue
      seen.add(result.document.url)
      results.push({ ...result, sources: this.sources.get(result.document.url) })
      if (results.length >= limit) break
    }
    return results
  }
}
