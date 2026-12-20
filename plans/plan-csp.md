# Plan: Content-Security-Policy for built pages

The aim is defence in depth for **readers of the built page**: the browser
should refuse any script on the
page that gazette didn't write itself. This includes `<script>` in raw HTML,
inline event handlers like `<img onerror=…>`, and `javascript:` links. Most
importantly, it covers HTML a component builds from data (e.g.
`el.innerHTML = d.label` with a remote dataset).

It does **not** limit the author. Components are arbitrary JavaScript from the
page's own site and are allowed by design.


---

## 1. The policy

Emitted as a `<meta http-equiv="Content-Security-Policy" content="…">` tag,
since static hosts such as GitHub Pages can't set response headers. It must be
the first element in `<head>` after `<meta charset>`, before any script or
stylesheet.

Default policy for the `static` target:

| Directive        | Default value                         | Why |
|------------------|----------------------------------------|-----|
| `default-src`    | `'self'`                               | Anything not listed below: own site only. |
| `script-src`     | `'self'` + `'sha256-…'` per inline script | Runtime, components and `figures/lib` load from the page's own site. Gazette's own inline hydration scripts are allowed by hash, and nothing else inline runs. |
| `style-src`      | `'self' 'unsafe-inline'`               | KaTeX output, wide figures (`style="--gazette-fig-vw…"`) and figure stylesheets (`<style>` blocks) are all inline. Styles can't run code. |
| `img-src`        | `'self' data: https:`                  | Remote images in Markdown keep working. |
| `font-src`       | `'self' data:`                         | Theme and KaTeX fonts. |
| `connect-src`    | `'self'`                               | Datasets, remote ones included, are served from the page's own `data/` (fetched at build time), so `fetch` needs nothing more by default. |
| `worker-src`     | `'self'`                               | |
| `frame-src`      | `'self'`                               | Embedded third-party iframes must be listed explicitly. |
| `object-src`     | `'none'`                               | No plugins. |
| `base-uri`       | `'none'`                               | A raw-HTML `<base>` can't redirect the page's relative URLs (components, data). |
| `form-action`    | `'self'`                               | |

Not included:
- `'strict-dynamic'`. `'self'` already covers same-site `import()`.
  Revisit only if a component needs to load scripts from another site.
- `upgrade-insecure-requests`, Trusted Types, and reporting: `report-to` and
  `frame-ancestors` don't work in the `<meta>` form anyway.

---

## 2. Hashing gazette's own inline scripts

- In `src/render/inline-script.js`, add a small collector:

  ```js
  // Every inline <script> gazette emits goes through here, so its hash can be
  // put in the page's CSP. Returns the full <script …>…</script> element.
  export function inlineScriptTag(body, { type = "module" } = {}, hashes) {
    hashes.add(cspHash(body)); // 'sha256-' + base64(sha256(utf8(body)))
    return `<script type="${type}">${body}</script>`;
  }
  ```

- `renderStaticArticle` builds each island's script through
  `inlineScriptTag`, gathers the hashes into a `Set`, and returns them
  alongside the article, e.g. `{ article, scriptHashes }`.
- **The hash must be computed from exactly the text that is written** between
  `<script>` and `</script>`: same characters, UTF-8, no trimming. Today the
  script text is put into the body unchanged (a regex replace with a function),
  and then the body goes into the template (by a function replacer after A1). So
  it isn't altered. Add a comment saying that any later post-processing of the
  HTML must keep script contents byte-identical.
- The A9 `try/catch` wrapper is part of the script body, so its hash is included
  automatically.
- Identical scripts give the same hash, and the `Set` removes duplicates.

---

## 3. Per-document settings: `csp` in frontmatter

Documents sometimes need more permissions, e.g. a map component that uses
`blob:` workers and fetches remote tiles, an analytics script, or an embedded
video. Add a frontmatter key, consumed in a new `src/render/csp.js`:

```yaml
csp:                         # additions, merged into the defaults above
  connect-src: [https://tiles.example.org]
  worker-src: [blob:]
  img-src: [blob:]
  frame-src: [https://www.youtube-nocookie.com]
  script-src: [https://plausible.io, "'sha256-…'"]
```

```yaml
csp: false                   # emit no policy at all (escape hatch)
```

Rules (`buildCsp(frontmatter.csp, scriptHashes)` in `csp.js`):

- `csp` may be absent, `false`, or a mapping. Anything else is an error. `true`
  means the defaults.
- Keys must be from a fixed list of known directives (the table above, plus
  `media-src` and `manifest-src`). An unknown key is an error naming the
  allowed ones, which catches typos like `conect-src`.
- Values are lists of strings. Each one must be a host or URL source
  (`https://host`, `https://*.host`, `host:port`), a scheme (`blob:`, `data:`,
  `https:`), a `'sha256-…'`/`'sha384-…'`/`'sha512-…'` hash, or one of these
  keywords: `'self'`, `'none'`, `'unsafe-eval'`, `'wasm-unsafe-eval'`,
  `'unsafe-inline'`. Reject anything containing whitespace, `;` or `,`, or
  quotes other than around a keyword or hash. A value must not be able to end
  its directive and start a new one.
- **Additions only.** Values are appended to the defaults; they can't remove
  `'self'` or the gazette hashes. If `'unsafe-inline'` is added to `script-src`,
  print a build warning: it disables the main protection, and once hashes are
  present browsers ignore `'unsafe-inline'` for scripts anyway. Suggest adding
  the script's hash instead.
- Serialize in a fixed directive order (for stable output and diffs), joined
  with `; `, and escape the value for the attribute with `esc()` from
  `document.js`.
- Document the key in the README frontmatter section (currently a stub) and in
  `CLAUDE.md`'s frontmatter list.

The frontmatter uses the default YAML schema. Keyword values must be quoted in
YAML (`"'self'"`); a bare `'self'` would be read as the plain string `self`.
Accept a bare `self`/`none`/`unsafe-eval`/`wasm-unsafe-eval`/`unsafe-inline`
and add the quotes automatically, so this common mistake works.

---

## 4. Where the policy is emitted

- **`static` target** (`build.js` `buildStatic`): add a `{{csp}}` placeholder to
  `templates/page.html` right after `<meta charset>`, and fill it (with a
  function replacer, as A1 does) with the `<meta>` tag, or an empty string when
  `csp: false`.
- **`dev`**: the live-reload snippet is another inline script. Have
  `devCommand` pass its body to the build (e.g. `cli.extraInlineScripts`), so
  it is written through `inlineScriptTag` and its hash goes into the policy.
  With A6, dev output lives in `.gazette-cache/dev`, so this never reaches a
  published page. Also add `connect-src 'self'` coverage for the SSE endpoint
  (it's on the same site, so the default already covers it; just check).
- **`pdf` target**: the print page runs no scripts at all, so give it a strict
  policy: `default-src 'self'; script-src 'none'; object-src 'none';
  base-uri 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:`,
  plus `https:` for images only if remote images are allowed in the PDF.
  This stops raw-HTML scripts running while the PDF is
  printed. Frontmatter `csp` additions don't apply here.
- **Snapshot test page**: apply **the document's static policy** (defaults +
  frontmatter additions + the test page's own script hash). A component that
  breaks under the policy then fails at snapshot time, not later in a reader's
  browser. With A10 the test page already collects console errors. CSP
  violations show up as `Refused to …` console errors, which A10 turns into a
  failed figure and a non-zero exit. Also listen for
  `securitypolicyviolation` in the test page and set `data-error="1"`, so the
  failure is caught immediately rather than via a timeout.

---

## 5. Examples

- **`examples/basic`**: should need no `csp` key. Build it, open it in a
  browser and check that the console has no violations, all figures hydrate,
  triggers work, and math renders.
- **`examples/auspice`**: the MapLibre-based bundle will probably need
  additions. Typically: `worker-src: [blob:]`, `img-src: [blob:]`, and a
  `connect-src` entry for the tile and style hosts (and possibly
  `'wasm-unsafe-eval'` or `'unsafe-eval'` if the bundle needs it). Find the
  exact set by running `gazette snapshot` on it (section 4 reports every
  violation) and from the browser console. Add the smallest `csp:` block that
  works to `auspice-example.md`, with a comment for each entry explaining why.
  It then also serves as the documentation example.
- Add a short "Content-Security-Policy" subsection to
  `examples/basic/paper.md`'s element reference, or the README, explaining what
  is blocked and how to add sources.

---

## 6. Compatibility and documentation

**This changes behaviour.** Existing documents that use raw-HTML `<script>`,
inline `on…=` handlers, `javascript:` links, third-party iframes, or components
that fetch from other sites will break until they add `csp` entries (or set
`csp: false`). The README should say this clearly, with the common recipes:
analytics script, YouTube or another iframe, map tiles and workers, and
`unsafe-eval` for libraries that need it.

If a host also sends its own CSP header, the browser enforces both policies, so
the stricter one wins. Note this in the README.

---

## Verification checklist

1. `examples/basic` builds; served with `npx serve`, the browser console shows
   no CSP violations, and figures, triggers and math all work. The `<meta>` tag
   is the first element after `<meta charset>`, with one hash per distinct
   inline script.
2. `examples/auspice` builds and snapshots with its `csp:` block. Removing that
   block makes `snapshot` fail with the violation messages and exit non-zero.
3. Probe doc (scratch dir, not committed), each of which should be **blocked**,
   shown by a `Refused to …` console error and no execution:
   - raw `<script>alert(1)</script>`;
   - `<img src=x onerror=alert(1)>`;
   - `[x](javascript:alert(1))` (clicked);
   - a component that does `el.innerHTML = data.d.label` with a dataset
     containing `<img src=x onerror=alert(1)>`;
   - a raw `<base href="https://evil.example/">`, after which figures still load
     from the page's own site.
   Automate where easy: a throwaway puppeteer script that loads the page and
   asserts that no `alert` dialog appears and `securitypolicyviolation`
   events fired.
4. Frontmatter validation: an unknown directive, a value containing `;`, and
   `csp: "yes"` each give a clear error. Bare `self` is accepted and quoted.
   Adding `'unsafe-inline'` to `script-src` produces a warning. `csp: false`
   emits no tag.
5. `gazette dev`: live reload still works (its script hash is in the policy),
   and the dev page shows no violations.
6. PDF: a raw `<script>` that would change the page's text does not run in the
   printed PDF (check with `pdftotext`).
