// `gazette build <input> --target <static|pdf|all>`
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, VENDOR } from "../config.js";
import { parseBibtex } from "../bibtex.js";
import { parseDocument } from "../parse/pipeline.js";
import { renderStaticArticle } from "../render/target-static.js";
import { buildPdf } from "../render/target-pdf.js";
import { generateSnapshots } from "../render/snapshots.js";
import { copyStaticAssets } from "../assets/copy.js";
import { stageRemoteData } from "../assets/remote-data.js";
import { stageLocalData } from "../assets/stage-data.js";
import { stageFigureFallbacks } from "../assets/figure-cache.js";
import { readIslandStylesheet } from "../assets/figure-styles.js";
import { resolveInside } from "../assets/paths.js";

function validate(data, warnings) {
  const figIds = new Set((data.islands || []).map((i) => i.figId));
  for (const t of data.triggers || []) {
    if (!figIds.has(t.target)) {
      warnings.push(`trigger target has no matching figure: ${t.target}`);
    }
  }
}

// Frontmatter shape checks that would otherwise fail silently in the rendered
// header (e.g. `authors: [Jane Doe]` — a bare string — renders an empty span).
function validateFrontmatter(fm) {
  if (!fm || typeof fm !== "object") return;

  if (fm.authors != null) {
    if (!Array.isArray(fm.authors)) {
      throw new Error(`frontmatter: authors must be a list of objects`);
    }
    fm.authors.forEach((a, i) => {
      if (!a || typeof a !== "object" || Array.isArray(a) || typeof a.name !== "string") {
        throw new Error(
          `frontmatter: authors[${i}] must be an object like {name: "Jane Doe", affiliations: [id]} (got ${JSON.stringify(a)})`
        );
      }
    });
  }

  if (fm.affiliations != null) {
    if (!Array.isArray(fm.affiliations)) {
      throw new Error(`frontmatter: affiliations must be a list of objects`);
    }
    fm.affiliations.forEach((a, i) => {
      if (!a || typeof a !== "object" || Array.isArray(a) || typeof a.id !== "string" || typeof a.name !== "string") {
        throw new Error(
          `frontmatter: affiliations[${i}] must be an object like {id: "lab", name: "Some Lab"} (got ${JSON.stringify(a)})`
        );
      }
    });
  }
}

// Confirm every referenced local asset (component, image, stylesheet, dataset)
// exists on disk and resolves inside its tree (figures/ or data/). The parse-time
// allowlist already rejects a path that *string*-escapes its tree; this catches a
// typo (a clear build error instead of a browser 404) and a symlink inside the
// tree pointing outside it. Realpath resolution is what makes the symlink case
// visible — see src/assets/paths.js resolveInside.
function assertReferencedAssetsExist(config, data) {
  const assets = data.assets || { figures: [], data: [] };
  for (const { rel, where } of assets.figures || []) {
    resolveInside(config.figuresDir, rel, where);
  }
  for (const { rel, where } of assets.data || []) {
    resolveInside(config.dataDir, rel, where);
  }
}

// Build the shared IR once, reused by every target.
export async function buildIR(config, warnings) {
  const markdown = fs.readFileSync(config.entry, "utf8");
  const bibExists = fs.existsSync(config.bibPath);
  const bib = bibExists ? parseBibtex(fs.readFileSync(config.bibPath, "utf8")) : {};
  const { html, data } = await parseDocument({ markdown, bib, warnings });
  // Only warn about a missing bibliography when the document actually cites: a
  // document with no [@key] citations needs no bib file.
  if (!bibExists && data.hasCitations) {
    warnings.push(`bibliography not found: ${config.bibPath} (citations will be left literal)`);
  }
  validateFrontmatter(data.frontmatter);
  validate(data, warnings);
  assertReferencedAssetsExist(config, data);
  return { html, data };
}

// The built PDF lives at <pdfOutBase>/<config.pdfName> (written by the `pdf`
// target); its name derives from the Markdown entry file (foo.md -> foo.pdf).
// pdfOutBase is the real build base even in dev, where outBase is redirected to
// a scratch dir — so the Download-PDF lookup finds a PDF produced by a real
// `gazette build --target pdf`.
function pdfSource(config) {
  return path.join(config.pdfOutBase, config.pdfName);
}

// Is `child` the same as, or inside, `parent`?
function isInside(parent, child) {
  const rel = path.relative(parent, path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// Refuse to empty a directory that is clearly not a disposable build output:
// a filesystem root, the home directory, the project root, or any directory
// that contains one of the build's own source files. --out is arbitrary, so a
// mistaken value must not cause `fs.rm` to wipe a source tree.
function assertSafeToEmpty(dir, config) {
  const resolved = path.resolve(dir);
  const root = path.parse(resolved).root;
  if (resolved === root) {
    throw new Error(`refusing to empty a filesystem root: ${resolved}`);
  }
  if (resolved === path.resolve(os.homedir())) {
    throw new Error(`refusing to empty the home directory: ${resolved}`);
  }
  if (resolved === path.resolve(config.rootDir)) {
    throw new Error(`refusing to empty the project root: ${resolved}`);
  }
  for (const src of [config.entry, config.figuresDir, config.dataDir, config.bibPath]) {
    if (isInside(resolved, src)) {
      throw new Error(
        `refusing to empty ${resolved}: it contains the build source ${path.relative(process.cwd(), src)}`
      );
    }
  }
}

// When frontmatter sets `pdf-download: true`, the `static` build surfaces a
// Download PDF link and ships the file alongside the page. The PDF must already
// exist (build it with `--target pdf`/`all`); we assert rather than regenerate,
// and don't check whether it is up to date. Returns { link, copy }: `link` adds
// the Download PDF anchor, `copy` ships the file beside the page.
//
// In `dev` the assertion is relaxed — the link is still rendered but is allowed
// to 404 until a `pdf` build produces the file, so the live-reload loop isn't
// blocked by a missing artifact.
function pdfDownloadPlan(config, ir) {
  if (!ir.data.frontmatter || ir.data.frontmatter["pdf-download"] !== true) {
    return { link: false, copy: false };
  }
  const src = pdfSource(config);
  if (fs.existsSync(src)) return { link: true, copy: true };
  if (config.dev) return { link: true, copy: false };
  throw new Error(
    `pdf-download: true, but the PDF does not exist at ${path.relative(process.cwd(), src)}.\n` +
      `  Build it first:  gazette build ${path.relative(process.cwd(), config.entry)} --target pdf`
  );
}

async function buildStatic(config, ir) {
  const outDir = path.join(config.outBase, "static");
  // Empty the target first, so a renamed or deleted dataset, figure, or fallback
  // (including private ones) can't linger from a previous build and get
  // published. Guarded against wiping anything that isn't a disposable output.
  assertSafeToEmpty(outDir, config);
  await fs.promises.rm(outDir, { recursive: true, force: true });
  const pdf = pdfDownloadPlan(config, ir);
  // Inline each interactive figure's `stylesheet:` CSS (scoped to its mount).
  const styles = new Map();
  for (const island of ir.data.islands || []) {
    const css = readIslandStylesheet(config, island);
    if (css) styles.set(island.mountId, css);
  }
  const article = renderStaticArticle({
    html: ir.html,
    data: ir.data,
    hideFallback: config.hideFallback,
    pdfHref: pdf.link ? config.pdfName : undefined,
    styles,
  });
  const template = fs.readFileSync(VENDOR.template, "utf8");
  const title = (ir.data.frontmatter && ir.data.frontmatter.title) || "Untitled";
  const page = fillTemplate(template, escapeTitle(title), article);

  await fs.promises.mkdir(outDir, { recursive: true });
  await fs.promises.writeFile(path.join(outDir, "index.html"), page);
  await copyStaticAssets({ outDir, figuresDir: config.figuresDir, themeDir: config.themeDir });
  // Publish only the local datasets some figure references (not the whole data/
  // tree); remote datasets are fetched + staged into the same dir separately.
  await stageLocalData(config, ir.data.islands, outDir, {
    log: (n) => console.log(`gazette: ${n} file(s) in data/ not referenced by any figure — not copied`),
  });
  await stageRemoteData(config, ir, outDir, {
    log: (it) => console.log(`gazette: fetched remote dataset ${it.url} -> data/${it.name}`),
  });
  // Copy cached raster fallbacks into the output (figures/<slug>.png). Missing
  // ones are left to 404 — the static page hides the fallback once the island
  // hydrates, so an un-snapshotted figure still works live.
  await stageFigureFallbacks(config, ir, outDir);
  if (pdf.copy) await fs.promises.copyFile(pdfSource(config), path.join(outDir, config.pdfName));
  return outDir;
}

function escapeTitle(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Fill the page template's {{title}} / {{article}} placeholders in a single pass
// with a function replacer, so the inserted text is taken literally. A string
// replacement would treat `$&`, `$'`, `` $` `` and `$$` in the inserted article
// or title as special patterns (corrupting bash blocks like `echo $$` and titles
// like `Cost $& more`); a function replacer never interprets `$`. Because this
// is one pass over the original template, placeholder text that appears *inside*
// the title (e.g. a title containing the literal `{{article}}`) is never
// re-scanned, so the article can't leak into the <title>.
function fillTemplate(template, title, article) {
  return template.replace(/\{\{(title|article)\}\}/g, (_m, name) =>
    name === "title" ? title : article
  );
}

export async function buildCommand(input, cli) {
  const config = loadConfig(input, cli);
  const warnings = [];
  const ir = await buildIR(config, warnings);

  // `--snapshot` regenerates the raster fallback PNGs (in the source figures/
  // tree) before building, so the no-JS/pdf fallbacks are up to date.
  if (cli.snapshot && (ir.data.islands || []).length) {
    const { written } = await generateSnapshots(config, ir);
    console.log(`gazette: snapshotted ${written.length} figure(s) before build`);
  }

  // `all` builds every implemented target. `pdf` goes first so that, when a
  // document opts into `pdf-download`, the file exists for the static build to
  // assert and ship.
  const targets = config.target === "all" ? ["pdf", "static"] : [config.target];
  const built = [];
  for (const target of targets) {
    if (target === "static") built.push(["static", `${await buildStatic(config, ir)}/index.html`]);
    else if (target === "pdf") built.push(["pdf", await buildPdf(config, ir)]);
    else throw new Error(`Unknown target: ${target}`);
  }

  // Report.
  const nFigs = (ir.data.islands || []).length;
  const order = ir.data.refsOrder || [];
  const nRefs = order.filter((e) => e.kind === "cite").length;
  const nNotes = order.filter((e) => e.kind === "note").length;
  const nTrig = (ir.data.triggers || []).length;
  const noteStr = nNotes ? `, ${nNotes} footnote(s)` : "";
  console.log(`gazette: built ${path.basename(config.entry)} — ${nFigs} figure(s), ${nTrig} trigger(s), ${nRefs} reference(s)${noteStr}`);
  for (const [target, outPath] of built) {
    console.log(`  ${target} -> ${path.relative(process.cwd(), outPath)}`);
  }
  const staticBuild = built.find(([target]) => target === "static");
  if (staticBuild) {
    const staticDir = path.relative(process.cwd(), path.dirname(staticBuild[1]));
    console.log(`\nServe this via:\n  npx serve ${staticDir}/`);
  }
  if (warnings.length) {
    console.log(`gazette: ${warnings.length} warning(s):`);
    for (const w of warnings) console.log(`  ! ${w}`);
  }
  return { config, ir, built };
}
