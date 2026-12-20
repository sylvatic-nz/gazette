// Assert that every element id in the document is unique.
//
// Ids come from several sources that don't know about each other: a figure's
// `#fig:slug` becomes `id="fig-slug"`, rehype-slug derives heading ids from their
// text, and interactive mounts get `gazette-mount-N`. A heading titled "Fig a"
// and a figure `#fig:a` both want `fig-a`; `getElementById` then returns
// whichever comes first in the DOM, so a trigger silently does nothing and a
// cross-reference jumps to the wrong place. Fail the build instead, naming both
// colliding elements so the author knows what to rename.
//
// Runs right after rehype-slug (so heading ids exist) and before the reference
// list is appended (its ids are generated and guaranteed unique).
import { visit } from "unist-util-visit";

function textOf(node) {
  let s = "";
  visit(node, "text", (t) => {
    s += t.value;
  });
  return s.trim();
}

// A human-readable description of the element that carries an id, so the error
// names the actual source of each colliding id.
function describe(node) {
  const tag = node.tagName;
  const id = String((node.properties && node.properties.id) || "");
  const cls = node.properties && node.properties.className;
  const classes = Array.isArray(cls) ? cls.map(String) : cls ? [String(cls)] : [];

  if (tag === "figure" && classes.includes("gazette-figure") && id.startsWith("fig-")) {
    return `figure #fig:${id.slice(4)}`;
  }
  if (/^h[1-6]$/.test(tag)) {
    const t = textOf(node);
    return t ? `heading "${t}"` : `<${tag}> heading`;
  }
  return `<${tag}> element`;
}

export function rehypeAssertUniqueIds() {
  return (tree) => {
    const seen = new Map(); // id -> first element that used it
    visit(tree, "element", (node) => {
      const id = node.properties && node.properties.id;
      if (id == null || id === "") return;
      const key = String(id);
      const first = seen.get(key);
      if (first) {
        throw new Error(
          `${describe(node)} has id "${key}", which collides with ${describe(first)} — ` +
            `rename one of them so every element id is unique`
        );
      }
      seen.set(key, node);
    });
  };
}
