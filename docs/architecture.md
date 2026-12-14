# Architecture

Scauta has four independently testable modules and one thin UI layer that
ties them together. This document describes the module graph as built, the
protocol the popup and background worker use to talk to each other, and where
the boundary for other-browser support would go.

```
                 Browser Bookmarks (chrome.bookmarks)
                              |
                              v
                    Bookmark Collector (src/bookmarks)
                              |
                              v
                    Background Service Worker (src/background)
                       — owns the index, caches it in
                         chrome.storage.local, rebuilds on
                         bookmarks.on* events
                              |
                    message passing (chrome.runtime.sendMessage)
                              |
                              v
                        Popup UI (src/popup, src/components)
                              |
                              v
                    Search Engine (src/search)
                       — Fuse.js + tiered ranking,
                         runs inside the popup
                              |
                              v
                        Open Bookmark (chrome.tabs)
```

This is close to the pipeline in the original spec (`Bookmark Collector →
Search Index → Search Engine → React UI → Open Bookmark`), with one
deliberate deviation: the search engine runs **inside the popup**, not in the
background worker. The rest of this document explains why, and how the
pieces fit together.

## Modules

### Background service worker (`src/background/index.ts`)

The service worker is the single owner of **two** indices — bookmarks and
browsing history — built and cached the same way via one `createIndexOwner`
factory instantiated twice:

- The bookmark index rebuilds via `collectBookmarks()` on
  `chrome.runtime.onInstalled`, `onStartup`, and every
  `chrome.bookmarks.on{Created,Removed,Changed,Moved,ImportEnded}` event, and
  is cached via `setCachedIndex`.
- The history index rebuilds via `collectHistory()` on the same
  install/startup events, plus `chrome.history.onVisited` (fires on
  essentially every page visit in any tab) and `chrome.history.onVisitRemoved`
  (fires when entries are deleted, e.g. via "Clear browsing data"), and is
  cached via `setCachedHistoryIndex`. This is what makes newly-visited pages
  searchable without ever having opened the popup — an earlier version
  fetched history directly from the popup on every open instead, which meant
  a page visited while the popup happened to be closed (the common case)
  wasn't reflected until the fetch ran again, and there was no way to notice
  it had gone stale in between. Owning it the same way bookmarks already are
  removes that gap entirely.
- Both indices are served together to the popup on request
  (`scauta:get-documents` → `{ documents, historyDocuments }`), each
  rebuilding first if its cache doesn't exist yet.
- `scauta:refresh-index` forces a rebuild of both.
- `scauta:record-open` writes a usage entry (count + last-used timestamp) to
  `chrome.storage.local`.
- `scauta:open-bookmark` records the usage entry *and* opens the URL —
  focusing an existing tab with a matching URL via `chrome.tabs.query` +
  `chrome.tabs.update` + `chrome.windows.update` if one exists, or creating a
  new tab otherwise.

MV3 service workers are ephemeral — Chrome can and will kill them between
events, so nothing can be safely kept only in memory across popup opens. That
is why each index is persisted to `chrome.storage.local` rather than held in
a module-level variable: every `scauta:get-documents` call can be served
correctly whether the worker has been running for hours or was just spun up
to handle this one message. Each `createIndexOwner` instance keeps its own
`rebuildInFlight` promise in memory purely to de-duplicate concurrent rebuild
requests within a single worker lifetime, not as a cache.

### Bookmark Collector (`src/bookmarks/collector.ts`)

`flattenBookmarkTree` is a pure function: it takes the tree returned by
`chrome.bookmarks.getTree()` and returns a flat `BookmarkDocument[]`, with no
`chrome.*` calls of its own. This is what makes it unit-testable with
hand-built tree fixtures (see `tests/unit/collector.test.ts`) instead of
requiring a live browser. `collectBookmarks()` is the thin wrapper that
supplies the real tree.

Folders become path segments (joined with `" / "`); only nodes with a `url`
become documents. Each document also gets a `keywords` array — hostname and
path segments pulled out of the URL, plus folder-name tokens — with anything
that already appears in the name filtered out, to avoid redundant tokens
diluting the index.

### Search Engine (`src/search/searchEngine.ts`, `src/search/ranking.ts`)

The popup builds a field index when the enabled documents change and queries
that index on each keystroke. A word query is case-insensitive, ignores extra
spaces, and requires every term to match from the start of a word or URL
segment. Terms match in order within a field; an ordered group can be in a
different field than the next group, regardless of the index's field order.
For example, `kub graf` can match a Kubernetes folder and a Grafana title.
Misspellings do not match automatically.

Titles, URL hosts, URL paths and bookmark folders are indexed independently.
Ordinary search ignores URL query parameters, fragments and credentials;
address-like queries can match the literal URL. A display title that falls
back to the raw URL is not separately indexed.

For word queries, ranking prefers exact titles, title prefixes, other
ordered title matches, hosts, paths, folders, and finally matches across
fields. Whole-word count and proximity resolve ties; a bounded usage boost
can then promote the more frequently or recently opened entry. Highlights
come from the same match positions used to score results.

Candidates are scored separately, then grouped by exact destination URL
before applying the display limit. The top matching row supplies the title
and existing open behavior; the remaining enabled sources are shown as
labels. Query strings and fragments are not normalized during grouping.
Empty searches still order by usage and then by name before grouping.

### Storage (`src/storage/index.ts`)

A thin wrapper around `chrome.storage.local` with four concerns, each under
its own key (`scauta:settings`, `scauta:usage`, `scauta:index-cache`,
`scauta:history-index-cache`): settings, usage history, the cached bookmark
index, and the cached history index. The search query itself is
intentionally *not* persisted — the popup always opens with an empty search
box (see Popup UI below) — so there is no last-query key. No other module
touches `chrome.storage` directly.

### Popup UI (`src/popup/`, `src/components/`)

A fixed 640×480 React app rendered inside the extension's action popup.
`App.tsx` owns all state (documents, usage, settings, current query, selected
index, search vs. settings view) and wires together `SearchInput`,
`SearchResults` (which renders `SearchResultItem` + `Favicon`, or
`EmptyState` when there's nothing to show), `Footer`, and `SettingsPanel`.
`SettingsPanel` in turn composes smaller, independently reusable pieces —
`ToggleSwitch`, `Tooltip`, `ShortcutEditor` — rather than inlining their
markup. Keyboard handling (`↑`/`↓`/`Enter`/`Esc`) is a single `keydown`
listener on `window` in `App.tsx` rather than being spread across child
components.

The query `useState` initializes to `''` and is never read from or written
to storage, so every popup open — the whole point of the shortcut being a
quick in-and-out interaction — starts from a blank search box rather than
whatever was typed last time.

### Visual identity

The UI was deliberately redesigned away from the command-palette look
(Raycast/Spotlight-style: warm cream-or-near-black panel, single bright
accent, monospace everywhere, a flush full-height selection bar) toward
something closer to a native system dialog:

- **Cool neutral palette, not warm.** `src/popup/index.css` defines a light
  and dark theme, both built on cool grays (`--color-bg`, `--color-surface`,
  `--color-border`) rather than the cream/near-black pairing command
  palettes tend to default to.
- **A muted "trail green" accent** (`--color-accent`, `#2f8f5b` light /
  `#4fbe8f` dark) instead of the red/orange most launcher UIs reach for —
  a quiet nod to Scauta/Scout's trail-marker origin story, used sparingly
  (toggles, the active theme button, links) rather than as a dominant color.
- **A rounded popup, not a hard rectangle.** `#root` (which fills the
  entire action popup) has a 16px `border-radius` with `overflow: hidden`,
  and `html`/`body` behind it are transparent so nothing shows through the
  clipped corners — a small detail, but a hard-edged rectangle is part of
  what read as a plain command-palette window.
- **Inset, rounded result rows** instead of flush full-bleed rows with a
  hard left border: `SearchResults` pads its container and gives each
  `SearchResultItem` its own `rounded-lg`, so the selected state reads as a
  soft highlighted card, not a straight command-palette bar. The one accent
  detail that remains — a thin vertical bar — is short and rounded, inset
  from the row's top/bottom edges rather than flush against them, and
  fades in/out with a color and opacity transition instead of appearing
  instantly.
- **No monospace outside literal key caps.** URLs, paths, and history
  timestamps use the regular system font; `.font-data` (still a monospace
  stack) is reserved for `Kbd`, which renders literal keyboard glyphs
  (shortcut badges, the `↵`/`esc` hints) — using a "code font" for actual
  page content is what made the previous look read as an IDE command
  palette.
- **A three-size type scale.** Every piece of text in the popup is 14px
  (titles, input text, settings row labels), 12px (secondary metadata —
  source/time, URLs, buttons), or 11px (section eyebrows, footer text, key
  glyphs) — no other sizes appear anywhere in `src/components`.
- **Explicit result provenance.** Spec section calls for always showing
  whether a result came from bookmarks or history, not just implying it via
  layout. `SearchResultItem`'s `describeSource()` renders "Bookmark" (plus
  the folder breadcrumb, if any) or "History" (plus a relative time from
  the new `formatRelativeTime()` helper — "2 minutes ago", "Yesterday", "3
  days ago") — always in the same muted secondary color as the URL, per
  spec, never accent-tinted, so it stays informative without competing
  with the title.
- **Settings lives in the footer, not the search bar.** The gear icon moved
  from the top search row into `Footer`, alongside the result count and
  (if bound) the current shortcut rendered as `Kbd` badges — keeping the
  search row itself down to just the icon and the input.
- **Short, targeted animations.** `animate-fade-in` (Tailwind, ~140ms) plays
  once on the popup's root content and again when switching into
  `SettingsPanel`; `animate-row-in` (~100ms) plays per result row. Neither
  the popup's native open/close nor exiting the popup can be animated —
  those are drawn by Chrome itself, not by this React tree — so animation
  is scoped to what's actually inside our control: content appearing and
  the selection changing.

`useTheme.ts` toggles a `.dark` class on `<html>` based on the `theme`
setting, tracking `prefers-color-scheme` live when set to "system".

## Why search runs in the popup, not the background worker

The background worker builds and owns the index, but the actual Fuse.js
search — the part that runs on every keystroke — executes inside the popup,
via the `SearchEngine` instance in `App.tsx`. The popup fetches the full
document set once per open (`scauta:get-documents`), builds a `SearchEngine`
from it, and then searches that in-memory index locally as the user types.

The alternative — sending `scauta:search` messages to the background worker
on every keystroke and waiting for a response — was rejected because:

- **Round-trip latency compounds directly into perceived typing lag.** Every
  keystroke would pay for a message serialize/deserialize plus an async
  `chrome.runtime.sendMessage` round trip, on top of the actual search. The
  spec's target is sub-50ms search over 10k bookmarks; adding IPC to that
  budget on every keystroke works against it for no benefit.
- **The service worker can be asleep.** MV3 workers are killed and restarted
  by Chrome between events. A chatty per-keystroke protocol means every
  search is at the mercy of a possible cold-start wake-up; fetching the
  document set once and searching locally means only the initial fetch pays
  that cost, if it's paid at all.
- **There's nothing to protect.** The document set is not sensitive
  server-side state — it's the user's own bookmarks, already visible to the
  popup's origin. There's no reason to keep the index behind a message
  boundary the way you would for, say, an authenticated API.

The background worker's job is narrower and more durable: stay the single
source of truth for *when* each index needs rebuilding (it's the only context
that can subscribe to `chrome.bookmarks.on*` and `chrome.history.onVisited`/
`onVisitRemoved` events continuously) and persist the result so a
freshly-opened popup — or a freshly-woken worker — can serve it without
recomputing anything. Search itself doesn't need that durability; it just
needs the current document set, which `scauta:get-documents` provides.

## Message protocol

Defined in `src/types/index.ts` as the `ScautaMessage` union, sent with
`chrome.runtime.sendMessage` and handled in `src/background/index.ts`'s
`onMessage` listener. All four message types are request/response (the
listener returns `true` and calls `sendResponse` asynchronously):

| Message | Sent by | Response | Purpose |
| --- | --- | --- | --- |
| `scauta:get-documents` | Popup, on mount | `{ documents, historyDocuments }` | Fetch both current cached indices, rebuilding either first if its cache doesn't exist yet |
| `scauta:refresh-index` | Popup (not currently wired to any UI action) | `{ documents, historyDocuments }` | Force a rebuild of both indices and return the fresh result |
| `scauta:record-open` | Popup | `{ ok: true }` | Bump a result's usage count/recency without opening a tab |
| `scauta:open-bookmark` | Popup, on Enter/click | `{ ok: true }` | Record usage and open (or focus) the result's tab |

`src/popup/scautaClient.ts` is the only place in the popup layer that calls
`chrome.runtime.sendMessage` — all four message types are wrapped as typed
functions (`getDocuments`, `refreshIndex`, `openBookmark`) so the rest of the
UI code never constructs a raw message.

## Extension points for other browsers

The spec calls for an architecture that can grow from Chrome-only to
Firefox/Edge/Brave via adapters (spec section 20) without the search, ranking,
or UI layers changing. The codebase already supports this because every
`chrome.*` call is confined to five modules, and nothing outside them
references the `chrome` global:

- `src/bookmarks/collector.ts` — the only caller of `chrome.bookmarks.getTree()`.
- `src/history/collector.ts` — the only caller of `chrome.history.search()`.
- `src/storage/index.ts` — the only caller of `chrome.storage.local`.
- `src/shortcuts/index.ts` — the only caller of `chrome.commands.getAll()`
  and the only place that opens `chrome://extensions/shortcuts`.
- `src/background/index.ts` — the only caller of `chrome.tabs.*`,
  `chrome.windows.*`, `chrome.runtime.onMessage`/`onInstalled`/`onStartup`,
  and the `chrome.bookmarks.on*` event listeners.

None of `src/search`, `src/components`, or `src/popup` (besides the
`scautaClient.ts` message wrapper and `Favicon.tsx`'s use of the
`chrome-extension://.../_favicon/` URL scheme, which is itself Chrome-specific)
touch a browser API directly. Porting to Firefox's WebExtensions API — which
exposes an equivalent but not identical `browser.bookmarks` /
`browser.storage` / `browser.commands` surface, typically via
`webextension-polyfill` — would mean:

1. Introducing a small interface for each of the four modules above (e.g. a
   `BookmarkProvider` with a `getTree()` method) with a Chrome implementation
   and a Firefox implementation.
2. Swapping the manifest build: Firefox needs a background *page or event
   page* rather than a persistent-across-restarts service worker model, and
   its own `browser_specific_settings` block.
3. Replacing the Chrome-only favicon URL scheme in `Favicon.tsx` with
   whatever the target browser supports (Firefox has no direct equivalent to
   `chrome-extension://.../_favicon/`; a same-origin `<link rel="icon">`
   fetch or a small favicon-fetching service would be needed).

Edge and Brave are both Chromium-based and implement the same
`chrome.*`-prefixed extension APIs Scauta already uses, so — modulo store
listing and manifest metadata — they should run unmodified once packaged;
they are "supported" in the sense that no code changes are anticipated, not
in the sense that anyone has verified it on those browsers.

None of this adapter layer exists yet. It's future work, listed in the
[README's Roadmap](../README.md#roadmap).
