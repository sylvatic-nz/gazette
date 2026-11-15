# Plan: de-duplicating asset fetching across multiple pages

## The problem

When `gazette` is used to build **many** pages, each page is written to its own
self-contained output directory and references its assets via **relative** paths
(`./tokens.css`, `./assets/katex/…`, `./figures/data/demo.json`, …). Two pages
therefore reference the *same* asset at two *different* URLs — `/a/katex.css` and
`/b/katex.css` — even when the bytes are byte-for-byte identical.

The result: identical assets are stored once per page (disk / repo / deploy size)
**and** fetched once per page by the browser (no cross-page cache reuse).

## The key constraint

**The browser HTTP cache is keyed by absolute URL.** Identical bytes at two URLs
are two cache entries and two fetches. So "same bytes" is never enough — to
de-duplicate a fetch across pages, identical assets must **share one absolute
URL**.

This splits the goal into two wins that are worth keeping separate:

- **Storage / deploy de-dup** — don't ship N physical copies.
- **Browser-fetch de-dup** — the browser fetches a shared asset once and reuses
  it across page navigations. This is the real target, and only a shared URL
  achieves it.

## What is actually duplicated

Per-page, the current `static` build copies:

- `tokens.css`, `gazette.css` (theme chrome)
- `fonts/*.woff2`
- `assets/katex/…` (KaTeX runtime)
- `gazette-runtime.js`, `gazette-data.js`
- the `figures/` tree: components (`.js`), datasets (`.json`), fallbacks
  (`.png`), and the author's `lib/` (d3 / Observable Plot / helpers)

Categorized by how shareable each is:

| Category | Assets | De-dup opportunity |
| --- | --- | --- |
| **Identical on every page** | `tokens.css`, `gazette.css`, fonts, KaTeX, `gazette-runtime.js`, `gazette-data.js`, vendored `lib/` (d3/Plot) | Unconditional — the big wins (Plot + d3 are large) |
| **Shared only sometimes** | figure components (`.js`), datasets (`.json`) | Shared across pages that use the same figure |
| **Genuinely per-page** | `index.html`, page-specific fallback PNGs | Nothing to de-dup (identical PNGs would dedup for free under hashing) |

## Approaches, in order of payoff

### 1. Shared asset root at a site-absolute path

Instead of per-page `./assets/…`, emit a single shared location that every page
points at:

```
/_gazette/tokens.css
/_gazette/assets/katex/…
/_gazette/gazette-runtime.js
/_gazette/vendor/plot.js
```

One copy stored, one URL, cached across all pages. Best effort-to-payoff ratio
for the always-identical chrome + vendored libs.

- Needs a configurable base, because GitHub Pages *project* sites live under
  `/repo/` (e.g. `--base /repo/_gazette/`).
- **Cost:** pages stop being self-contained — you can no longer open a single
  page's folder in isolation. That is a real departure from gazette's current
  "portable single directory" model, so it should be opt-in.

### 2. Content-addressed (hashed) filenames + a manifest

Store each shared asset once under a hash of its bytes, and reference it through
a build manifest (logical name → hashed path):

```
/_assets/katex-1a2b3c.css
/_assets/inter-9f8e7d.woff2
/_assets/4dfa8b.json
```

This is the gold standard because it solves **all three** categories uniformly:

- Identical bytes → identical hash → identical URL → one copy + one fetch, with
  **zero per-page coordination**. The "shared sometimes" components and datasets
  de-dup automatically — gazette never needs to know which pages overlap.
- Hashed assets are immutable, so they can be served
  `Cache-Control: immutable, max-age=1y`; a content change yields a new hash,
  giving free cache-busting with no stale-asset risk.
- It is the same hashing idea already used for the remote-dataset cache
  (`src/assets/remote-data.js`), promoted from the *fetch* cache to the *output*
  layer.

### 3. Import map for the JS graph

A focused subset of 1/2 aimed at modules: an import map (or a shared `/_vendor/`
root) so every page's island imports the **same module URL** for
d3 / Plot / `gazette-data.js` / shared components → shared module cache. Called
out separately because the module graph is where the heavy, identical code lives.

## Architectural implication

Both strong options (1 and 2) require gazette to think at the level of a **site**,
not an isolated page. Today each `build` is one entry → one self-contained
directory. Sharing a URL across pages needs either:

- a **multi-entry site build** that sees all pages at once and lays down one
  shared asset tree + manifest, **or**
- a **persistent shared asset store + manifest across invocations** — same spirit
  as `.gazette-cache/`: a stable, out-of-`dist` store that each page build
  reads/writes, then references by shared URL.

## What will *not* work (ruled out)

- **Server cache headers / ETags alone.** Per-URL, so they help repeat visits to
  the *same* page but never de-dup `/a/katex.css` vs `/b/katex.css`.
- **Symlinks / hardlinks / content-addressed object storage at deploy.** Saves
  storage and deploy bytes, but URLs still differ, so the browser still fetches
  per page. A storage-only win.
- **Inlining the chrome into each page.** Removes separate requests but
  *multiplies* total bytes and defeats cross-page caching entirely — the wrong
  direction when there are many pages.
- **Service worker.** Can de-dup across differing URLs by intercepting requests
  and serving by content, but it is a heavy, client-side solution whose first
  visit doesn't benefit — overkill unless a PWA is wanted anyway.

## Recommendation

A two-level design, introduced behind an **opt-in site mode**:

1. **Shared site-absolute asset root** (configurable base) for the
   always-identical chrome + vendored libs — simple, immediate, the biggest
   single win.
2. **Content-hashed filenames + manifest** layered on top and extended to
   components and datasets — maximal de-dup, immutable far-future caching, and
   automatic cache-busting, with no need to track which pages share what.

### The trade-off to weigh first

This trades gazette's current **per-page portability** (a page is one
self-contained folder) for **site-level efficiency**. That is the right trade
when building many pages served from one known site root — and the wrong one if
pages must stand alone. So it belongs behind a flag rather than as the default.
