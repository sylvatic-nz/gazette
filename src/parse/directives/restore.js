// Restore unknown directives to literal text.
//
// remark-directive reads any `:word` (and `::word`, `:::word`) as directive
// syntax. gazette only *uses* a `:trigger[…]` text directive and a `:::figure`
// container directive; every other directive the author never meant as a
// directive — above all the colon-in-prose that is ubiquitous in genomics, like
// the gene:mutation notation `S:N501Y` or a `Note:see` — would otherwise be
// lowered into an empty element and the text silently lost.
//
// This plugin runs immediately after `remarkDirective`, before the figure and
// trigger plugins claim their own directives. It replaces every *unknown*
// directive with a `text` node holding the directive's ORIGINAL source text
// (sliced from the vfile), then merges adjacent text nodes so a construct split
// across text + directive + text — e.g. `[@Smith` + `:Nature` + `]` — becomes a
// single text node again, which the downstream citation/cross-reference resolver
// can match.
//
// The source text is sliced rather than rebuilt from the node, because attribute
// quoting and `[label]` content don't round-trip through the mdast directive
// node. The plugin therefore needs the parsed source available as `file.value`
// (pass the markdown as a VFile when using `processor.parse()`).
import { visit } from "unist-util-visit";

// A directive gazette genuinely handles — kept for its own plugin to lower.
function isKnown(node) {
  if (node.type === "textDirective") return node.name === "trigger";
  if (node.type === "containerDirective") return node.name === "figure";
  return false; // every leafDirective (`::name`) is unknown — gazette uses none
}

function isDirective(node) {
  return (
    node.type === "textDirective" ||
    node.type === "leafDirective" ||
    node.type === "containerDirective"
  );
}

// The authored marker for a directive, for a readable warning.
function marker(node) {
  if (node.type === "containerDirective") return ":::";
  if (node.type === "leafDirective") return "::";
  return ":";
}

export function remarkRestoreUnknownDirectives(options = {}) {
  const { warnings = [] } = options;

  return (tree, file) => {
    const source = String(file.value ?? "");
    const warned = new Set();

    const sourceText = (node) => {
      const start = node.position && node.position.start && node.position.start.offset;
      const end = node.position && node.position.end && node.position.end.offset;
      if (typeof start === "number" && typeof end === "number") {
        return source.slice(start, end);
      }
      // Position/offsets unavailable (shouldn't happen with remark-parse): fall
      // back to the bare marker + name so no text is dropped outright.
      return `${marker(node)}${node.name || ""}`;
    };

    const maybeWarn = (node) => {
      // A plain `:word` in prose (no label, no attributes) is almost always
      // ordinary text (e.g. `S:N501Y`) — restore it silently. Warn only when the
      // syntax was clearly meant as a directive: a `[label]`, an `{attrs}` block,
      // or a leaf/container directive (`::name` / `:::name`).
      const hadLabel = Array.isArray(node.children) && node.children.length > 0;
      const hadAttrs = node.attributes && Object.keys(node.attributes).length > 0;
      const isLeafOrContainer = node.type !== "textDirective";
      if (!(hadLabel || hadAttrs || isLeafOrContainer)) return;
      const key = `${marker(node)}${node.name}`;
      if (warned.has(key)) return;
      warned.add(key);
      warnings.push(`unknown directive ${key} — rendered as literal text`);
    };

    // Recursively rebuild each parent's children: unknown directives become
    // literal text, known directives are kept (and recursed into, so an unknown
    // directive nested in a figure caption or trigger label is restored too).
    const walk = (node) => {
      if (!node.children || !node.children.length) return;
      const out = [];
      for (const child of node.children) {
        if (isDirective(child) && !isKnown(child)) {
          maybeWarn(child);
          out.push({ type: "text", value: sourceText(child) });
        } else {
          walk(child);
          out.push(child);
        }
      }
      // Merge adjacent text nodes so a split construct (text + restored directive
      // + text) is reassembled into one node for the ref resolver.
      node.children = mergeAdjacentText(out);
    };

    walk(tree);
  };
}

function mergeAdjacentText(nodes) {
  const out = [];
  for (const node of nodes) {
    const last = out[out.length - 1];
    if (node.type === "text" && last && last.type === "text") {
      last.value += node.value;
      // Extend the merged node's position so later passes still have offsets.
      if (last.position && node.position) last.position.end = node.position.end;
    } else {
      out.push(node);
    }
  }
  return out;
}
