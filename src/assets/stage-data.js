// Stage local JSON datasets into a target's output data/ dir.
//
// Unlike figures/ — which is copied wholesale, because components import their
// own helpers from it and gazette can't know what they need — data/ is published
// selectively: only the local JSON files actually named in some figure's `data:`
// block are copied. That keeps unreferenced datasets (e.g. unpublished data under
// data/raw/) and dotfiles out of the built page.
//
// Remote (https) datasets are staged separately by stageRemoteData into the same
// data/ dir; this module handles only the local ones (`!d.remote`).
import fs from "node:fs";
import path from "node:path";
import { resolveInside } from "./paths.js";

// The unique local datasets referenced across the given islands, each with the
// figures-relative name (e.g. "shared/palette.json") and the author context for
// error messages.
function localDatasets(islands) {
  const seen = new Map();
  for (const island of islands || []) {
    for (const d of Object.values(island.data || {})) {
      if (d.remote || seen.has(d.name)) continue;
      seen.set(d.name, { name: d.name, where: `figure #fig:${island.slug}` });
    }
  }
  return [...seen.values()];
}

// Count .json files under data/ that no referenced dataset names — reported (not
// listed, so no possibly-sensitive names leak) so a missing file isn't a mystery.
function countUnreferencedJson(dataDir, referencedNames) {
  if (!fs.existsSync(dataDir)) return 0;
  let count = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && /\.json$/i.test(entry.name)) {
        const rel = path.relative(dataDir, abs).split(path.sep).join("/");
        if (!referencedNames.has(rel)) count++;
      }
    }
  };
  walk(dataDir);
  return count;
}

// Copy each referenced local dataset to <outDir>/data/<same relative path>,
// creating subdirectories. Resolves each through resolveInside so a missing file
// is a clear build error and a symlink escaping data/ is refused; copyFile copies
// the file's bytes, never a symlink. Returns the staged items. `log` (optional)
// is called once with the number of unreferenced .json files left uncopied.
export async function stageLocalData(config, islands, outDir, { log } = {}) {
  const items = localDatasets(islands);
  const referenced = new Set(items.map((it) => it.name));
  if (log) {
    const n = countUnreferencedJson(config.dataDir, referenced);
    if (n) log(n);
  }
  if (!items.length) return [];
  for (const it of items) {
    const real = resolveInside(config.dataDir, it.name, `${it.where} dataset`);
    const dest = path.join(outDir, "data", it.name);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.copyFile(real, dest);
  }
  return items;
}
