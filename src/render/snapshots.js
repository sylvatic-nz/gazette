// Raster fallback snapshots: run each interactive figure's component in real
// headless Chrome and screenshot it to the on-disk cache at
// `<root>/.gazette-cache/figures/<slug>.png` (see src/assets/figure-cache.js).
//
// This is the faithful replacement for the hand-supplied placeholder PNGs. A
// real browser (not a jsdom/linkedom SVG shim) is used on purpose: components
// may draw to <canvas> / WebGL, which only a real engine renders. The cached
// PNGs are copied into each target's output figures/ dir at build time, so the
// no-JS static page and the `pdf` print reference the same real image.
//
// Each figure is rendered in ISOLATION in a minimal harness page at a fixed
// width (config.snapshot.width), so the output is deterministic and independent
// of the article's column layout. The harness loads the theme CSS (tokens +
// gazette) so figure text uses the real fonts, and imports the component and
// fetches its datasets over a local http origin exactly as the live page does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyStaticAssets } from "../assets/copy.js";
import { stageRemoteData } from "../assets/remote-data.js";
import { stageLocalData } from "../assets/stage-data.js";
import { figuresCacheDir, fallbackCacheFile } from "../assets/figure-cache.js";
import { readIslandStylesheet } from "../assets/figure-styles.js";
import { scopedStyle } from "./document.js";
import { jsonForScript } from "./inline-script.js";
import { withBrowser, serveDir, snapshotElement, restrictRequests } from "./headless.js";

// Build the per-island harness HTML. Mirrors the static target's inline
// hydration (data assembly, render call, the data-hydrated signal) but renders
// into a single fixed-width mount we screenshot.
function harnessHtml(island, width, css) {
  // Every author-controlled value interpolated into the harness <script> goes
  // through jsonForScript (the same rule the static target uses) so a value
  // containing `</script>` or a quote can't break out of the script element.
  const optsJson = jsonForScript(island.opts || {});
  // The figure's `stylesheet:` CSS, scoped to the captured mount (#snap) so the
  // rasterized fallback matches the live, styled figure.
  const styleBlock = css ? scopedStyle(css, "#snap") : "";
  const entries = Object.entries(island.data || {});
  // Load datasets through the same shared loader the live page uses, so a
  // component that mutates its input sees an identical (own-copy) value here.
  const loaderImport = entries.length ? `\nimport { loadJSON } from "/gazette-data.js";` : "";
  const dataBlock = entries.length
    ? `const data = {\n${entries
        .map(([key, d]) => `  ${jsonForScript(key)}: await loadJSON(${jsonForScript(`/${d.path}`)}),`)
        .join("\n")}\n};`
    : `const data = {};`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<link rel="stylesheet" href="/tokens.css">
<link rel="stylesheet" href="/gazette.css">
<style>
  html, body { margin: 0; background: var(--paper, #fff); }
  /* .gazette-paper is kept as an ANCESTOR so the theme's scoped figure rules
     (e.g. the serif font on .gazette-mount svg) apply, but its own column
     padding / max-width are neutralized so they don't pad the screenshot. */
  .snap-paper { max-width: none; padding: 0; margin: 0; }
  /* The mount itself — the captured element — is a tight box at the target width;
     the live min-height is irrelevant to a screenshot. */
  #snap { width: ${width}px; min-height: 0; }
</style>
${styleBlock}
</head>
<body>
<div class="gazette-paper snap-paper">
<div id="snap" class="gazette-mount"></div>
</div>
<script type="module">
import { render } from ${jsonForScript(`/${island.modulePath}`)};${loaderImport}
const mount = document.getElementById("snap");
try {
${dataBlock}
// await render's return in case it is a promise (an async component); a plain
// lifecycle object passes through unchanged.
await render(mount, data, Object.assign({ mode: "inline", width: ${jsonForScript(width)} }, ${optsJson}));
mount.dataset.hydrated = "1";
} catch (err) {
  // Log a string (not the Error object) so the message text reaches the
  // snapshot driver's console listener rather than an opaque "JSHandle@error".
  console.error("render failed: " + (err && (err.stack || err.message) || String(err)));
  mount.dataset.error = "1";
}
</script>
</body>
</html>
`;
}

// Regenerate fallback PNGs for the document's interactive figures.
// `only` (optional) restricts to one figure slug (with or without the `fig:` prefix).
// Returns { written: [{ slug, file }], skipped: [...] }.
export async function generateSnapshots(config, ir, { only } = {}) {
  let islands = ir.data.islands || [];
  if (only) {
    const want = String(only).replace(/^fig:/, "");
    islands = islands.filter((i) => i.slug === want);
    if (!islands.length) {
      throw new Error(`snapshot: no interactive figure with slug "${want}"`);
    }
  }
  if (!islands.length) return { written: [], skipped: [] };

  const { width, scale } = config.snapshot;

  // Lay out a temp dir the way the static output looks (theme CSS, fonts, the
  // figures tree), then drop one harness page per island beside it and serve it.
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), "gazette-snap-"));
  const cacheDir = figuresCacheDir(config);
  await fs.promises.mkdir(cacheDir, { recursive: true });
  const written = [];
  const failed = [];
  try {
    await copyStaticAssets({ outDir: tmp, figuresDir: config.figuresDir, themeDir: config.themeDir });
    // Stage only the datasets the islands being snapshotted reference (respects
    // --only), matching what the live page fetches.
    await stageLocalData(config, islands, tmp);
    await stageRemoteData(config, { data: { islands } }, tmp);
    for (const island of islands) {
      await fs.promises.writeFile(
        path.join(tmp, `__snap-${island.mountId}.html`),
        harnessHtml(island, width, readIslandStylesheet(config, island))
      );
    }

    const server = await serveDir(tmp);
    try {
      await withBrowser(async (browser) => {
        for (const island of islands) {
          const page = await browser.newPage();
          // Collect everything that hints at a figure failure: uncaught page
          // errors, console.error messages, failed requests, and HTTP responses
          // with a 4xx/5xx status (e.g. a dataset 404).
          const messages = [];
          page.on("pageerror", (err) => messages.push(`page error: ${err.message}`));
          page.on("console", (msg) => {
            if (msg.type() === "error") messages.push(`console: ${msg.text()}`);
          });
          const isFavicon = (url) => url.endsWith("/favicon.ico");
          page.on("requestfailed", (req) => {
            if (isFavicon(req.url())) return;
            const err = req.failure();
            messages.push(`request failed: ${req.url()} (${(err && err.errorText) || "unknown"})`);
          });
          page.on("response", (res) => {
            if (res.status() >= 400 && !isFavicon(res.url())) {
              messages.push(`HTTP ${res.status()}: ${res.url()}`);
            }
          });
          // Components legitimately fetch remote resources (e.g. the auspice map
          // tiles), so remote http(s) is allowed — but file: and any foreign
          // loopback origin are still blocked, so a component can't read a local
          // file or reach a local dev/admin server.
          await restrictRequests(page, {
            origin: server.origin,
            allowRemote: true,
            onBlock: (url) => messages.push(`blocked request: ${url}`),
          });
          try {
            const url = `${server.origin}/__snap-${island.mountId}.html`;
            const result = await snapshotElement(page, url, "#snap", { width, deviceScaleFactor: scale });
            if (!result.ok) {
              failed.push({ slug: island.slug, messages: messages.slice() });
              continue;
            }
            const file = fallbackCacheFile(config, island.slug);
            await fs.promises.writeFile(file, result.png);
            written.push({ slug: island.slug, file });
          } catch (err) {
            // A timeout or other capture error: record it alongside any collected
            // messages and move on to the next figure.
            failed.push({ slug: island.slug, messages: [...messages, err.message] });
          } finally {
            await page.close();
          }
        }
      });
    } finally {
      await server.close();
    }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }

  // One error listing every figure that failed, so the CLI wrapper exits 1 and
  // `build --snapshot` doesn't carry on to a build with stale/absent fallbacks.
  if (failed.length) {
    const detail = failed
      .map((f) => {
        const msgs = f.messages.length ? f.messages.map((m) => `\n      ${m}`).join("") : "\n      (no error message captured)";
        return `  fig:${f.slug}${msgs}`;
      })
      .join("\n");
    throw new Error(`snapshot: ${failed.length} figure(s) failed to render:\n${detail}`);
  }

  return { written, skipped: [] };
}
