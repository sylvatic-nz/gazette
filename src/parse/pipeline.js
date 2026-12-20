// The shared parse pipeline: one unified processor that turns the Markdown
// source into the article-body HTML plus the island/trigger/reference metadata
// collected on the vfile's `data`. Every target renders from this single IR.
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkDirective from "remark-directive";
import remarkRehype from "remark-rehype";
import rehypeSlug from "rehype-slug";
import rehypeKatex from "rehype-katex";
import rehypeStringify from "rehype-stringify";

import { remarkExtractFrontmatter } from "./frontmatter.js";
import { remarkFigures, remarkMarkdownFigures } from "./directives/figure.js";
import { remarkTriggers } from "./directives/trigger.js";
import { remarkRestoreUnknownDirectives } from "./directives/restore.js";
import { remarkAlerts } from "./alert.js";
import { rehypeResolveRefs, remarkCollectFootnoteDefs } from "./resolve-refs.js";
import { rehypeAssertUniqueIds } from "./assert-ids.js";

// Parse the document to the shared IR.
//
// Returns { html, data } where `html` is the serialized <article> body (without
// the frontmatter header, which each target builds from `data.frontmatter`) and
// `data` carries { frontmatter, islands, triggers, refsOrder, figuresBySlug }.
// `refsOrder` is the combined citation+footnote list in numbering order, each
// entry { kind: "cite"|"note", id }.
export async function parseDocument({ markdown, bib = {}, warnings = [] }) {
  const processor = unified()
    .use(remarkParse)
    .use(remarkFrontmatter, ["yaml"])
    .use(remarkExtractFrontmatter)
    .use(remarkGfm)
    .use(remarkMath)
    .use(remarkDirective)
    .use(remarkRestoreUnknownDirectives, { warnings })
    .use(remarkFigures)
    .use(remarkMarkdownFigures)
    .use(remarkTriggers)
    .use(remarkAlerts)
    .use(remarkCollectFootnoteDefs)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeSlug)
    .use(rehypeAssertUniqueIds)
    .use(rehypeKatex)
    .use(rehypeResolveRefs, { bib, warnings })
    .use(rehypeStringify, { allowDangerousHtml: true });

  const file = await processor.process(markdown);

  // Surface every unified message (e.g. KaTeX parse errors, which rehype-katex
  // reports through file.message rather than throwing) as a build warning.
  for (const msg of file.messages || []) {
    const pos = msg.line != null ? `${msg.line}:${msg.column ?? 0} ` : "";
    warnings.push(`${pos}${msg.reason || msg.message || String(msg)}`);
  }

  return { html: String(file), data: file.data };
}
