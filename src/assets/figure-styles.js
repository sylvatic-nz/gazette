// Author stylesheets for interactive figures. A figure's `stylesheet:` key names
// a .css file under the source figures/ tree (resolved by the figure directive);
// the static target and the snapshot harness read it here and inline its contents
// into a `<style>` scoped to the figure's mount (see render/document.js's
// scopedStyle). Unlike the component .js and data .json — which the browser
// fetches from the copied figures/ tree — the CSS is inlined, so the scope can be
// bound to the mount with native @scope without any selector rewriting.
import fs from "node:fs";
import path from "node:path";
import { resolveInside } from "./paths.js";

// Read one island's author stylesheet from the source figures/ dir. Returns its
// CSS text, or null when the figure declares no stylesheet. Throws a build-time
// error (with guidance) if the file is declared but missing or escapes figures/
// (resolveInside: catches a symlink pointing outside the tree), or if its braces
// don't balance (which would break out of the figure's @scope).
export function readIslandStylesheet(config, island) {
  if (!island.stylesheet) return null;
  const real = resolveInside(config.figuresDir, island.stylesheet, `figure #fig:${island.slug} \`stylesheet\``);
  const css = fs.readFileSync(real, "utf8");
  assertBalancedBraces(css, `figure #fig:${island.slug}`, path.relative(process.cwd(), real));
  return css;
}

// Each figure stylesheet is wrapped in `@scope (#mount) { … }`. A stray `}`
// closes that scope early, so everything after it would style the whole page; a
// stray `{` swallows the wrapper's closing brace. Scan the CSS and require `{`
// and `}` to balance with the depth never going negative. Comments (`/* … */`),
// single/double-quoted strings (honouring backslash escapes), and
// backslash-escaped braces are skipped, since braces there are not structural.
function assertBalancedBraces(css, where, file) {
  let depth = 0;
  let line = 1;
  const openLines = [];
  const n = css.length;
  let i = 0;
  while (i < n) {
    const c = css[i];
    if (c === "\n") {
      line++;
      i++;
    } else if (c === "/" && css[i + 1] === "*") {
      i += 2;
      while (i < n && !(css[i] === "*" && css[i + 1] === "/")) {
        if (css[i] === "\n") line++;
        i++;
      }
      i += 2; // consume the closing */
    } else if (c === '"' || c === "'") {
      const quote = c;
      i++;
      while (i < n && css[i] !== quote) {
        if (css[i] === "\\") {
          if (css[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (css[i] === "\n") line++;
        i++;
      }
      i++; // consume the closing quote (or run off the end)
    } else if (c === "\\") {
      if (css[i + 1] === "\n") line++;
      i += 2; // escaped char — e.g. an escaped brace, not structural
    } else if (c === "{") {
      depth++;
      openLines.push(line);
      i++;
    } else if (c === "}") {
      depth--;
      if (depth < 0) {
        throw new Error(`${where}: stylesheet ${file} has an unbalanced "}" at line ${line}`);
      }
      openLines.pop();
      i++;
    } else {
      i++;
    }
  }
  if (depth > 0) {
    const openLine = openLines[openLines.length - 1] || line;
    throw new Error(`${where}: stylesheet ${file} has an unbalanced "{" at line ${openLine}`);
  }
}
