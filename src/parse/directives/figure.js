// Lower `:::figure{#fig:slug}` container directives into the figure scaffold.
//
// Identity (`#fig:slug`) stays in the directive attributes; the figure's source
// and render options are authored as a fenced YAML block tagged with the
// `gazette` meta marker inside the directive body. A figure is one of two kinds:
//
// INTERACTIVE (`component:`) — a .js island hydrated over a static fallback:
//
//   :::figure{#fig:demo-trend}
//   ```yaml gazette
//   component: trend-line.js      # → figures/trend-line.js
//   data:                         # → render(container, { key: parsedJson }, opts)
//     points: demo.json           #   bare name → data/demo.json
//     colors: palette.json        #   a file shared by several figures is fetched
//                                 #   once; each island gets its own copy, so a
//                                 #   component may freely mutate what it is handed
//     remote: https://host/x.json #   an https URL is fetched & cached at build
//                                 #   time, then served from a local relative path
//   opts:                         # merged into render opts (after {mode:"inline"})
//     log: false
//   ```
//   **Caption lead-in.** body…
//   :::
//
// STATIC (`image:`) — a plain image, no island/mount/hydration:
//
//   :::figure{#fig:static-example}
//   ```yaml gazette
//   image: filename.png           # → figures/filename.png
//   ```
//   **Caption lead-in.** body…
//   :::
//
// Exactly one of `component` / `image` must be set. An optional `max-width=<n>vw`
// directive attribute applies to either kind (breakout wider than the column).
//
// The YAML is parsed with js-yaml's JSON_SCHEMA so scalar typing matches JSON
// (no YAML "Norway problem": bare `no`/`on`/dates stay strings; numbers/bools/
// lists resolve as expected). The block is removed from the body; the remaining
// prose is the caption.
//
// Output HTML — interactive:
//   <figure id="fig-slug" class="gazette-figure">
//     <div id="gazette-mount-N" class="gazette-mount"></div>
//     <img class="gazette-static-fallback" src="figures/slug.png" alt="">
//     <figcaption><p><span class="gazette-figure-label">Figure N.</span> …</p></figcaption>
//     <gazette-hydration data-mount="gazette-mount-N"></gazette-hydration>
//   </figure>
// Output HTML — static:
//   <figure id="fig-slug" class="gazette-figure">
//     <img class="gazette-figure-img" src="figures/filename.png" alt="">
//     <figcaption><p><span class="gazette-figure-label">Figure N.</span> …</p></figcaption>
//   </figure>
import { visit } from "unist-util-visit";
import yaml from "js-yaml";
import { remoteCacheName } from "../../assets/remote-data.js";
import { assertSafeFigurePath, assertUrlInsideTree } from "../../assets/paths.js";

// Datasets resolve under the top-level data/ dir: a bare filename lands directly
// in data/, a path with a slash keeps its subfolders (e.g. shared/palette.json
// → data/shared/palette.json). `clean` is already a cleaned (leading-./ removed)
// safe path from assertSafeFigurePath.
function resolveDataPath(clean) {
  return `data/${clean}`;
}

// Image assets for a static figure resolve relative to the figures root: a bare
// filename lands in figures/ (alongside components), a path with a slash keeps
// its subfolders (e.g. img/plot.png → figures/img/plot.png).
function resolveFigureAsset(clean) {
  return `figures/${clean}`;
}

// An absolute reference the author owns the full path of — an external URL
// (scheme:, protocol-relative //host, or data:) or a site-root path (/…). These
// are left untouched; only project-relative image sources are resolved into the
// figures/ tree.
function isAbsoluteUrl(src) {
  return /^[a-z][a-z0-9+.-]*:/i.test(src) || src.startsWith("//") || src.startsWith("/");
}

// Resolve a plain Markdown image's `src` the same way a static figure's `image:`
// resolves: project-relative sources land under figures/. Absolute URLs
// (https://…, data:, //host, /root) are passed through unchanged; everything
// else is a project-relative path and must pass the strict figure-path rule so
// it can't escape figures/ in the browser. Returns { src, rel } where `rel` is
// the figures-relative path for project-relative sources (null otherwise).
function resolveImageSrc(src, where) {
  if (!src) return { src, rel: null };
  if (isAbsoluteUrl(src)) return { src, rel: null };
  const pre = src.replace(/^\.\//, "");
  if (pre === "figures" || pre.startsWith("figures/")) {
    // Already written as figures/…: strip the prefix, validate the remainder,
    // and re-prefix so the browser-facing path is checked uniformly.
    const inner = pre === "figures" ? "" : pre.slice("figures/".length);
    const clean = assertSafeFigurePath(where, "image `src`", inner, "figures/");
    const out = resolveFigureAsset(clean);
    assertUrlInsideTree(out, "figures/", where);
    return { src: out, rel: clean };
  }
  const clean = assertSafeFigurePath(where, "image `src`", src, "figures/");
  const out = resolveFigureAsset(clean);
  assertUrlInsideTree(out, "figures/", where);
  return { src: out, rel: clean };
}

const IMAGE_RE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;

function hasGazetteMeta(node) {
  return (
    node.type === "code" &&
    String(node.meta || "")
      .trim()
      .split(/\s+/)
      .includes("gazette")
  );
}

export function remarkFigures() {
  return (tree, file) => {
    const islands = (file.data.islands ||= []);
    const figuresBySlug = (file.data.figuresBySlug ||= new Map());
    // Referenced local files, collected so the build/snapshot step can confirm on
    // disk that each one exists and stays inside its tree (see src/assets/paths.js
    // resolveInside). `figures` holds figures-relative paths (component, image,
    // stylesheet, Markdown block images); `data` holds data-relative paths.
    const assets = (file.data.assets ||= { figures: [], data: [] });
    const seenSlugs = new Set();
    let counter = 0;

    visit(tree, (n) => n.type === "containerDirective" && n.name === "figure", (node) => {
      counter++;
      const attrs = node.attributes || {};
      const slug = String(attrs.id || "").replace(/^fig:/, "");
      const figId = `fig-${slug}`;
      const mountId = `gazette-mount-${counter}`;
      const where = `figure #fig:${slug}`;

      // Validate the slug: it becomes the element id (`fig-<slug>`), the fallback
      // path (`figures/<slug>.png`) and the cross-reference target, so it must be
      // a safe, unique token. Reject anything but letters/digits/`-`/`_` (which
      // also closes the slug path-traversal hole), the reserved name `trigger`
      // (so `[@fig:trigger]` can never collide with a real trigger directive),
      // and any slug already used by an earlier figure (which would produce
      // duplicate ids and a shared fallback path).
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(slug)) {
        throw new Error(
          `${where}: slug must be letters, digits, "-" or "_" and start with a letter or digit (got ${JSON.stringify(slug)})`
        );
      }
      if (slug === "trigger") {
        throw new Error(`${where}: "trigger" is a reserved slug — choose another name`);
      }
      if (seenSlugs.has(slug)) {
        throw new Error(`${where}: duplicate figure slug — every #fig:slug must be unique within the document`);
      }
      seenSlugs.add(slug);

      // Pull out and parse the `yaml gazette` config block.
      const blockIndex = node.children.findIndex(hasGazetteMeta);
      if (blockIndex < 0) {
        throw new Error(`${where}: missing a \`\`\`yaml gazette config block`);
      }
      let config;
      try {
        config = yaml.load(node.children[blockIndex].value, { schema: yaml.JSON_SCHEMA }) || {};
      } catch (err) {
        throw new Error(`${where}: invalid gazette YAML block — ${err.message}`);
      }
      node.children.splice(blockIndex, 1);

      // A figure is either INTERACTIVE (`component:` — a .js island hydrated over
      // a static fallback) or STATIC (`image:` — a plain image, no island/mount).
      // Exactly one of the two keys must be set.
      const hasComponent = typeof config.component === "string" && config.component;
      const hasImage = typeof config.image === "string" && config.image;
      if (hasComponent && hasImage) {
        throw new Error(`${where}: set either \`component\` (interactive) or \`image\` (static), not both`);
      }
      if (!hasComponent && !hasImage) {
        throw new Error(`${where}: gazette block must set \`component\` (interactive) or \`image\` (static)`);
      }

      figuresBySlug.set(slug, { number: counter, figId });

      // Caption: whatever prose remains after the config block is removed. Shared
      // by both figure kinds.
      const caption = node.children;
      const label = {
        type: "gazetteLabel",
        data: { hName: "span", hProperties: { className: ["gazette-figure-label"] } },
        children: [{ type: "text", value: `Figure ${counter}.` }],
      };
      if (caption[0] && caption[0].type === "paragraph") {
        caption[0].children.unshift(label, { type: "text", value: " " });
      } else {
        caption.unshift({ type: "paragraph", children: [label, { type: "text", value: " " }] });
      }
      const figcaption = { type: "gazetteCaption", data: { hName: "figcaption" }, children: caption };

      // Optional breakout width (`max-width=90vw`) applies to either kind: it lets
      // a figure grow wider than the text column (up to that fraction of the
      // rendering surface), staying centered and leaving surrounding content
      // untouched. Only vw values are accepted; the magnitude is emitted unit-less
      // (--gazette-fig-vw) and the stylesheet binds it to the viewport (vw).
      const figProps = { id: figId, className: ["gazette-figure"] };
      const rawMaxWidth = attrs["max-width"];
      if (rawMaxWidth != null && String(rawMaxWidth).trim() !== "") {
        const m = String(rawMaxWidth).trim().match(/^(\d+(?:\.\d+)?)vw$/);
        if (!m) {
          throw new Error(
            `${where}: max-width must be a vw value like 90vw (got ${JSON.stringify(rawMaxWidth)})`
          );
        }
        figProps.className.push("gazette-figure--wide");
        figProps.style = `--gazette-fig-vw: ${m[1]}`;
      }
      node.data = { hName: "figure", hProperties: figProps };

      // --- Static figure: one <img>, no mount, no island, no hydration. ---
      if (hasImage) {
        if (!IMAGE_RE.test(config.image)) {
          throw new Error(
            `${where}: \`image\` must be an image file (png/jpg/jpeg/gif/webp/avif/svg; got "${config.image}")`
          );
        }
        const cleanImage = assertSafeFigurePath(where, "`image`", config.image, "figures/");
        const imageSrc = resolveFigureAsset(cleanImage);
        assertUrlInsideTree(imageSrc, "figures/", `${where} image`);
        assets.figures.push({ rel: cleanImage, where: `${where} \`image\`` });
        const image = {
          type: "gazetteImage",
          data: {
            hName: "img",
            hProperties: { className: ["gazette-figure-img"], src: imageSrc, alt: "" },
          },
          children: [],
        };
        node.children = [image, figcaption];
        return;
      }

      // --- Interactive figure: a component island over a static fallback. ---
      const component = config.component;
      if (!component.endsWith(".js")) {
        throw new Error(`${where}: \`component\` must end in .js (got "${component}")`);
      }
      const cleanComponent = assertSafeFigurePath(where, "`component`", component, "figures/");
      assertUrlInsideTree(resolveFigureAsset(cleanComponent), "figures/", `${where} component`);
      assets.figures.push({ rel: cleanComponent, where: `${where} \`component\`` });

      // data: { key: <.json file> } → render receives { key: parsedJson }.
      const dataConfig = config.data && typeof config.data === "object" ? config.data : {};
      const data = {};
      for (const [key, value] of Object.entries(dataConfig)) {
        if (typeof value !== "string") {
          throw new Error(`${where}: data["${key}"] must be a string — a .json file or an https URL (got ${JSON.stringify(value)})`);
        }
        if (/^https:\/\//i.test(value)) {
          // Remote dataset: fetched and cached at build/dev time, then served
          // from a derived relative path like a local file. See
          // src/assets/remote-data.js. `remote` carries the source URL for that
          // build-time step; `path` is what the browser fetches. A URL need not
          // end in .json — a JSON endpoint may have no extension; the response is
          // validated as JSON when it is fetched.
          const remotePath = `data/${remoteCacheName(value)}`;
          assertUrlInsideTree(remotePath, "data/", `${where} data["${key}"] (remote)`);
          data[key] = { name: value, path: remotePath, remote: value };
        } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith("//")) {
          throw new Error(`${where}: data["${key}"] remote dataset must use https (got ${JSON.stringify(value)})`);
        } else {
          // Local file: must be a .json under data/.
          if (!value.endsWith(".json")) {
            throw new Error(`${where}: data["${key}"] must be a .json file (got ${JSON.stringify(value)})`);
          }
          const cleanData = assertSafeFigurePath(where, `data["${key}"]`, value, "data/");
          const dataPath = resolveDataPath(cleanData);
          assertUrlInsideTree(dataPath, "data/", `${where} data["${key}"]`);
          assets.data.push({ rel: cleanData, where: `${where} data["${key}"]` });
          data[key] = { name: cleanData, path: dataPath };
        }
      }

      const opts = config.opts && typeof config.opts === "object" ? config.opts : {};

      // Optional author stylesheet: `stylesheet: foo.css` → figures/foo.css. The
      // static target and the snapshot harness inline its contents into a
      // `<style>` scoped (via native @scope) to this figure's mount, so its rules
      // style this figure's content and nothing else — selectors are written
      // relative to the mount (e.g. `.chip { … }`). Must be a local .css under
      // figures/ (the same path rules as `component`/`data`/`image`).
      let stylesheet = null;
      let stylesheetPath = null;
      if (config.stylesheet != null && config.stylesheet !== "") {
        if (typeof config.stylesheet !== "string") {
          throw new Error(
            `${where}: \`stylesheet\` must be a string naming a .css file under figures/ (got ${JSON.stringify(config.stylesheet)})`
          );
        }
        if (!config.stylesheet.endsWith(".css")) {
          throw new Error(`${where}: \`stylesheet\` must be a .css file (got "${config.stylesheet}")`);
        }
        const cleanStylesheet = assertSafeFigurePath(where, "`stylesheet`", config.stylesheet, "figures/");
        assets.figures.push({ rel: cleanStylesheet, where: `${where} \`stylesheet\`` });
        stylesheet = cleanStylesheet;
        stylesheetPath = resolveFigureAsset(cleanStylesheet);
      }

      // `standalone: true` marks this island's mount as a style-isolation boundary
      // (the `.gazette-mount--standalone` class): gazette's reset, bare-element
      // rules and inherited typography are confined to a donut `@scope` that stops
      // at the mount, so an embedded app (e.g. a whole SPA that brings its own CSS)
      // renders without the paper's cascade bleeding in. See assets/css/gazette.css.
      const standalone = config.standalone === true;

      islands.push({
        figId,
        slug,
        mountId,
        component: cleanComponent,
        modulePath: resolveFigureAsset(cleanComponent),
        data,
        fallback: `_gazette/fallbacks/${slug}.png`,
        opts,
        stylesheet,
        stylesheetPath,
      });

      const mountClasses = standalone ? ["gazette-mount", "gazette-mount--standalone"] : ["gazette-mount"];
      const mount = {
        type: "gazetteMount",
        data: { hName: "div", hProperties: { id: mountId, className: mountClasses } },
        children: [],
      };
      const fallbackSrc = `_gazette/fallbacks/${slug}.png`;
      // The slug is already strictly validated, but keep the fallback URL under
      // the same emitted-URL guarantee as everything else (see assertUrlInsideTree).
      assertUrlInsideTree(fallbackSrc, "_gazette/", `${where} fallback`);
      const img = {
        type: "gazetteFallback",
        data: { hName: "img", hProperties: { className: ["gazette-static-fallback"], src: fallbackSrc, alt: "" } },
        children: [],
      };
      const hydration = {
        type: "gazetteHydration",
        data: { hName: "gazette-hydration", hProperties: { "data-mount": mountId } },
        children: [],
      };
      node.children = [mount, img, figcaption, hydration];
    });
  };
}

// Non-whitespace children of a node: text nodes that are only whitespace (the
// blank lines/indentation around a block image) don't count toward "the
// paragraph is nothing but an image".
function significantChildren(node) {
  return (node.children || []).filter(
    (c) => !(c.type === "text" && String(c.value || "").trim() === "")
  );
}

// If `node` is an image, or a link wrapping a single image, return
// { image, link } (link present only when the wrapper has a non-empty href).
// Otherwise return null.
function asFigureImage(node) {
  if (!node) return null;
  if (node.type === "image") return { image: node, link: null };
  if (node.type === "link") {
    const inner = significantChildren(node);
    if (inner.length === 1 && inner[0].type === "image") {
      const href = String(node.url || "").trim();
      return { image: inner[0], link: href ? node : null };
    }
  }
  return null;
}

// Lower a plain Markdown block image into a bare <figure> — no figcaption,
// number, or cross-reference identity (those belong to `:::figure` directives).
//
// A paragraph whose only content is a single image, bare or wrapped in a link,
// becomes a figure:
//
//   ![Filter on all metadata](filter-on-metadata.png)
//   [![Filter on all metadata](filter-on-metadata.png)]()          → src figures/…
//   [![Filter on all metadata](filter-on-metadata.png)](https://…) → clickable
//
// Output HTML:
//   <figure class="gazette-figure">
//     <img class="gazette-figure-img" src="figures/filter-on-metadata.png" alt="Filter on all metadata">
//   </figure>
//
// The image's `src` resolves into figures/ exactly as a static figure's `image:`
// does (absolute URLs pass through). An empty-href link wrapper (`[…]()`) is a
// figure marker and is dropped; a real href keeps the image clickable. The alt
// text is preserved verbatim — with no figcaption it is the figure's only
// accessible description. Paragraphs that mix an image with other text, or hold
// more than one image, are left as ordinary inline content.
export function remarkMarkdownFigures() {
  return (tree, file) => {
    const assets = (file.data.assets ||= { figures: [], data: [] });
    visit(tree, "paragraph", (node) => {
      const kids = significantChildren(node);
      if (kids.length !== 1) return;
      const found = asFigureImage(kids[0]);
      if (!found) return;

      const { image, link } = found;
      const { src, rel } = resolveImageSrc(image.url, "Markdown image");
      image.url = src;
      if (rel) assets.figures.push({ rel, where: `Markdown image ${JSON.stringify(image.url)}` });
      image.data = image.data || {};
      image.data.hProperties = {
        ...(image.data.hProperties || {}),
        className: ["gazette-figure-img"],
      };

      node.data = { hName: "figure", hProperties: { className: ["gazette-figure"] } };
      node.children = [link || image];
    });
  };
}
