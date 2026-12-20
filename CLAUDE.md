# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

gazette is a CLI that compiles a single Markdown source into a self-contained, interactive scientific document. One Markdown entry file (plus a sidecar `references.bib`, a `figures/` tree, and a `data/` tree) builds to either a `static` HTML page with live interactive figures or a printable `pdf`. It is pure ESM (`"type": "module"`), Node >= 20, built on the unified/remark/rehype ecosystem.

## Commands

```bash
# Build (default target is static). Output lands in <entry-dir>/dist/ unless --out.
node bin/gazette.js build examples/basic/paper.md --target static   # or: pdf | all
npm run example                                                      # the build line above

# Live dev server with watch + reload at http://localhost:8080 (loopback only)
node bin/gazette.js dev examples/basic/paper.md --port 8080

# Regenerate raster fallback PNGs for interactive figures (needs puppeteer)
node bin/gazette.js snapshot examples/basic/paper.md [--only fig:slug]

# Print the first paragraph (the abstract) as plain Markdown
node bin/gazette.js abstract examples/basic/paper.md
```

There is **no test suite, linter, or formatter** configured; `example` is the only npm script. puppeteer is an **optional** dependency, imported lazily — only `pdf` builds and `snapshot` need it (`npm install puppeteer`). Verify changes by building the examples in `examples/basic` and `examples/auspice`.

There is **no project config file**: every option is a CLI flag (see `bin/gazette.js`). Paths default relative to the entry file's directory (the "root"): `figures/`, `data/`, `references.bib`, `dist/`.

## Architecture

The core idea: **parse once into a shared intermediate representation (IR), then render that IR to every target.** Never parse per-target.

- `src/parse/pipeline.js` — `parseDocument()` runs the single unified processor (remark-parse → frontmatter → gfm → math → directive → figures/triggers/alerts → rehype → slug → katex → resolve-refs → stringify). Returns `{ html, data }` where `html` is the `<article>` body **without** the frontmatter header, and `data` carries `{ frontmatter, islands, triggers, refsOrder, figuresBySlug, ... }`. Every target renders from this.
- `src/commands/build.js` — `buildIR()` builds the IR once; `all` builds `pdf` before `static` so the Download-PDF file exists for the static build to ship. Each command (`build`/`dev`/`snapshot`/`abstract`) is a thin wrapper in `src/commands/`.
- `src/config.js` — `loadConfig()` normalizes CLI flags + entry path into one config with absolute paths and the vendored-asset locations (`VENDOR`). `config.dev` relaxes build-time assertions for the live-reload loop.
- `src/render/` — `document.js` builds the `<header>` from `data.frontmatter`; `target-static.js` and `target-pdf.js` wrap body + header into the final page; `headless.js` is the shared puppeteer engine; `snapshots.js` rasterizes figures.

### Figures and the "island" model

A figure is a `:::figure{#fig:slug}` container directive whose body holds a fenced ` ```yaml gazette ` config block plus caption prose (`src/parse/directives/figure.js`). Exactly one of two kinds:

- **Interactive** (`component: foo.js`) → an "island": a `.gazette-mount` div, a static fallback `<img>`, and a `<gazette-hydration>` placeholder. The static target replaces that placeholder with an inline ES-module `<script>` that imports the component and hydrates (`target-static.js`). The pdf target strips islands entirely and shows the baked fallback PNG.
- **Static** (`image: foo.png`) → a plain `<img>`, no mount/hydration. A bare Markdown image paragraph (`![alt](x.png)`) also becomes a bare `<figure>` via `remarkMarkdownFigures`.

**The render contract** (what every component must export):
```js
export function render(container, data, opts) { /* ... */ return lifecycle; }
```
- `data` is `{ key: parsedJson }` assembled from the figure's named `data:` datasets.
- `opts` is `Object.assign({ mode: "inline", width }, yamlOpts)`.
- The component must be **pure**: no fetching, no own `ResizeObserver` — the host loads data and reports resizes. The same call runs at build time (snapshots/PDF) under real headless Chrome.
- The returned lifecycle may expose `resize(width)` and `update(arg)`; if absent, that wiring is skipped.

**Triggers drive figures from prose.** `:trigger[label]{target=fig:slug update=…}` (`src/parse/directives/trigger.js`) becomes a `.gazette-trigger` button. `runtime/gazette-runtime.js` (shipped to every page) delegates clicks into a `gazette:update` CustomEvent on the target mount, which calls the island's `update(arg)`. The `update` value is authored as inline flow-YAML parsed with js-yaml `JSON_SCHEMA`, serialized to JSON, and parsed back at click time, so `arg` arrives typed (string/number/object).

### Data loading and caches

- `runtime/gazette-data.js` (shipped to every page) memoizes `loadJSON` by URL so a dataset shared by several figures is fetched/parsed once; each island still gets its **own deep-cloned copy** (JSON round-trip), so a component may safely mutate its input.
- Local datasets live in the top-level `data/` tree (bare `foo.json` → `data/foo.json`). Only datasets a figure actually references are published: `src/assets/stage-data.js`'s `stageLocalData` copies just those files (resolved through `resolveInside`) into the output's `data/` — `src/assets/copy.js` no longer copies the `data/` tree, so unreferenced/unpublished data and dotfiles stay out of the build. (Everything under `figures/` *is* still copied verbatim, so private material must not live there.) A figure `data:` value may instead be an **https URL**: `src/assets/remote-data.js` fetches it at build/dev time (https-only, even after redirects; validated as JSON), caches it, and stages it into the same `data/` dir under a derived relative name so the built page stays portable.
- Two on-disk caches live at `<root>/.gazette-cache/` — **outside** `dist/` and `figures/`, so they survive `rm -rf dist`: `.gazette-cache/remote/` (fetched datasets) and `.gazette-cache/figures/<slug>.png` (rasterized fallbacks from `snapshot`). Build/pdf copy fetched datasets into the output's `data/` tree and fallback PNGs into its `_gazette/fallbacks/` tree (gazette's own namespace, so a baked fallback can never overwrite an author file in `figures/`). `.gazette-cache/dev/` additionally holds the `gazette dev` output (see below).
- **`build` empties its `static` output dir first** (via `fs.rm`), so renamed/deleted datasets and figures don't linger and get published; it refuses to empty a filesystem root, the home dir, the project root, or any dir containing a build source. **`gazette dev` builds into `<root>/.gazette-cache/dev/static`**, never `dist/`, so the injected live-reload `EventSource` script never ends up in a deployed page; the Download-PDF lookup still points at the real build base (`config.pdfOutBase`, i.e. `dist/` or `--out`).

### Citations, footnotes, cross-references

`src/parse/resolve-refs.js` runs as a hast transform and resolves bracketed tokens in prose: `[@fig:slug]` → "Figure N" link, `[@key]` → citation (keys may contain colons, e.g. BibDesk's `Author:2020ab`; only the `fig:` prefix is reserved), `[^label]` → footnote. Citation entries also get a DOI/URL link appended (`src/bibtex.js`'s `referenceLink`). **Citations and GFM footnotes share one numbering counter** (by first appearance) and merge into a single trailing `<section class="gazette-references">`. A colon followed by a letter (e.g. the gene:mutation notation `S:N501Y`, or `@fig:slug`) is read by remark-directive as a text directive; `src/parse/directives/restore.js`'s `remarkRestoreUnknownDirectives()` runs right after `remarkDirective` and turns every directive gazette doesn't use (anything but `:trigger` and `:::figure`) back into its literal source text, merging adjacent text nodes so the ref resolver still sees one node. There is no longer any `escapeFigColons` pre-pass — code (fenced/indented/inline) is never parsed for directives, so it stays verbatim without special handling.

## Conventions and gotchas

- **Security of author-supplied paths/URLs is enforced at parse time, then re-checked at build time.** `src/assets/paths.js`'s `assertSafeFigurePath` is the single string rule for `component`/`image`/`stylesheet`/local `data` values and project-relative Markdown block images: a strict allowlist (`[A-Za-z0-9._/-]`, no empty/`.`/`..` segment) that rejects percent-encoded dots, `\`, `?`, `#`, `"`, whitespace and any scheme — closing holes the old `assertSafeRelPath` left (it is gone). `assertUrlInsideTree` then resolves each emitted URL the way a browser does and asserts it stays under `figures/`/`data/`. At build time `resolveInside` (same module) realpath-checks every referenced file so a typo is a clear error and a symlink escaping the tree is refused (`buildIR` runs it over all referenced assets; `readIslandStylesheet` and `stageLocalData` use it too). `document.js`'s `safeUrl` allows only http/https/mailto. **Every value interpolated into an inline `<script>` goes through `src/render/inline-script.js`'s `jsonForScript`** (static target *and* snapshot harness), which escapes `<`/`>`/`&`/U+2028/U+2029 and throws on non-JSON values. Preserve all of these when touching those paths.
- **js-yaml schema differs by context.** Top-level frontmatter uses the default schema (so an unquoted `YYYY-MM-DD` becomes a `Date`, re-serialized via `formatDate`). Figure `gazette` blocks and trigger `update` values use `JSON_SCHEMA` to avoid the YAML "Norway problem" (bare `no`/`on`/dates stay strings).
- **Errors are thrown with author-facing guidance** (e.g. "run `gazette snapshot` first") and surfaced by `bin/gazette.js` as `gazette: <message>` with exit code 1. The parse pipeline collects non-fatal `warnings` (missing bib, unresolved citation keys, orphan footnotes) reported at the end of a build.
- **gazette only vendors the document chrome** (theme CSS + fonts + KaTeX + the two runtime files, see `src/assets/copy.js` and `VENDOR`). Figure libraries (d3/Plot/helpers) are **author-owned** and live in the project's `figures/lib/`, traveling with the verbatim `figures/` copy.
- `--theme <dir>` overrides `tokens.css` (and optionally `fonts/`); without it the vendored theme is used.
- Dev and headless servers bind `127.0.0.1` only — never widen that. They also reject any request whose `Host` header isn't exactly `localhost`/`127.0.0.1`/`[::1]` on the right port (`isLoopbackHost` in `src/render/headless.js`, used by `serveDir` and `gazette dev`), which blocks DNS-rebinding reads of the dev server.
- **Building a document runs its code.** Components are arbitrary JS run in headless Chrome during `snapshot`/`build --snapshot`, and raw HTML in the Markdown is passed through (and runs in the PDF page). Chrome keeps its sandbox by default; `GAZETTE_CHROME_NO_SANDBOX=1` opts out (needed as root in some containers). The PDF page is served over loopback http (not `file://`) and both the PDF and snapshot pages run under `restrictRequests` (`headless.js`), which blocks `file:` and foreign loopback/LAN origins. The PDF page runs no components, so it is held to `allowRemote: false` (everything off its own origin — remote http(s) included — is blocked, with no opt-out); the snapshot harness uses `allowRemote: true` so components can fetch remote resources.

## YAML frontmatter

The README's frontmatter section is an empty stub; the authoritative consumers are `src/render/document.js` and `src/commands/build.js`. Keys: `title` (default "Untitled"), `date`, `authors` (`[{ name, affiliations: [id] }]`), `affiliations` (`[{ id, name, url? }]`), `pdf-download` (boolean, default false — surfaces a Download-PDF link on the static page only; requires a prior `pdf` build unless in `dev`).
