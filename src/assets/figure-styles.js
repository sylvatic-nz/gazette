// Author stylesheets for interactive figures. A figure's `stylesheet:` key names
// a .css file under the source figures/ tree (resolved by the figure directive);
// the static target and the snapshot harness read it here and inline its contents
// into a `<style>` scoped to the figure's mount (see render/document.js's
// scopedStyle). Unlike the component .js and data .json — which the browser
// fetches from the copied figures/ tree — the CSS is inlined, so the scope can be
// bound to the mount with native @scope without any selector rewriting.
import fs from "node:fs";
import path from "node:path";

// Read one island's author stylesheet from the source figures/ dir. Returns its
// CSS text, or null when the figure declares no stylesheet. Throws a build-time
// error (with guidance) if the file is declared but missing.
export function readIslandStylesheet(config, island) {
  if (!island.stylesheet) return null;
  const file = path.join(config.figuresDir, island.stylesheet);
  if (!fs.existsSync(file)) {
    throw new Error(
      `figure #fig:${island.slug}: stylesheet not found at ${path.relative(process.cwd(), file)}`
    );
  }
  return fs.readFileSync(file, "utf8");
}
