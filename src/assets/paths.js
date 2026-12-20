// Shared path safety for author-supplied figure/data references.
//
// A figure's `component`, `image`, `stylesheet`, local `data` values, and a
// plain Markdown block image's project-relative source all end up in a browser
// URL (an import(), a fetch(), an <img src>). They must resolve, in the browser,
// to a path that stays inside the output's figures/ or data/ tree. The browser
// decodes things a naive string check misses — WHATWG URL parsing treats
// `%2e%2e` as `..` — so the rule is a strict allowlist rather than a blocklist:
//
//   - only the characters [A-Za-z0-9._/-] (so `%`, `\`, `?`, `#`, `"`,
//     whitespace and any scheme `:` are rejected);
//   - split on `/`: no empty segment (a leading `/`, `//`, or trailing `/`) and
//     no `.` or `..` segment.
//
// A single leading `./` is stripped first (as the resolvers do). This closes the
// percent-encoded-`..` hole that `assertSafeRelPath` left open.
import fs from "node:fs";
import path from "node:path";

// Validate a project-relative figure/data path. `dirLabel` names the tree the
// path is relative to (e.g. "figures/" or "data/") for the error message.
// Returns the cleaned path (leading `./` removed).
export function assertSafeFigurePath(where, label, file, dirLabel) {
  const raw = String(file);
  const clean = raw.replace(/^\.\//, "");
  const tree = dirLabel || "its source dir";
  const detail =
    `${where}: ${label} must be a path inside ${tree} using only letters, digits, ` +
    `".", "_", "-" and "/" — no ".." segments (got ${JSON.stringify(raw)})`;
  if (!/^[A-Za-z0-9._/-]+$/.test(clean)) throw new Error(detail);
  for (const seg of clean.split("/")) {
    if (seg === "" || seg === "." || seg === "..") throw new Error(detail);
  }
  return clean;
}

// Defence in depth for a browser-facing URL that is about to be emitted into the
// page. The string allowlist above should already guarantee a project-relative
// path stays inside its tree, but that is a string rule; here we resolve the URL
// exactly the way a browser will (against a dummy page base) and assert the
// resulting pathname stays under the expected prefix. If the allowlist is right
// this never fires — it catches a future regression in the browser's own terms.
// `rel` is page-relative (e.g. "./figures/x.js" or "figures/x.png"); `prefix` is
// like "figures/" or "data/".
export function assertUrlInsideTree(rel, prefix, where) {
  const { pathname } = new URL(rel, "https://gazette.invalid/page/");
  if (!pathname.startsWith(`/page/${prefix}`)) {
    throw new Error(`gazette: refusing to emit URL outside ${prefix} (${where}): ${rel}`);
  }
}

// After the string check, confirm on disk that `rel` (a cleaned project-relative
// path) really resolves to a path inside `baseDir`. Resolving real paths catches
// a symlink *inside* the tree that points outside it, and a missing referenced
// file becomes a clear build-time error rather than a 404 in the browser.
// Returns the resolved real absolute path. `where` is author-facing context.
export function resolveInside(baseDir, rel, where) {
  let baseReal;
  try {
    baseReal = fs.realpathSync(baseDir);
  } catch {
    // The whole tree is absent, so nothing can resolve inside it.
    throw new Error(`${where}: file not found: ${rel}`);
  }
  const target = path.resolve(baseReal, rel);
  let real;
  try {
    real = fs.realpathSync(target);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw new Error(`${where}: file not found: ${rel}`);
    }
    throw err;
  }
  const relToBase = path.relative(baseReal, real);
  if (relToBase === "" || relToBase.startsWith("..") || path.isAbsolute(relToBase)) {
    throw new Error(
      `${where}: ${JSON.stringify(rel)} resolves outside ${path.basename(baseDir)}/ ` +
        `(a symlink escaping the tree?)`
    );
  }
  return real;
}
