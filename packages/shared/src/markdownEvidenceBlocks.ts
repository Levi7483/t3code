import type { Heading, ListItem, Paragraph, PhrasingContent, Root, RootContent } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { splitMarkdown } from "./markdownChunks.ts";

const CHUNK_TARGET_CHARS = 4_096;
const MAX_PARSE_CHUNK_CHARS = 16_384;
const QUESTION_END = /[?？؟⸮]["')\]*_）」』»]*$/;
const PROSE_CHAR = /[\p{L}\p{N}]/u;
const RAW_HTML = /<!--|<!\[CDATA\[|<\?|<!\[?[A-Za-z]|<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)/;

const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkFriendly)
  .use(remarkCjkFriendlyGfmStrikethrough)
  .freeze();

const normalizePlainText = (text: string) =>
  text
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[\s\u0085]+/g, " ")
    .trim();

/** Linear backtick-span stripper so `<tag>` inside inline code does not trigger raw-HTML stops. */
const withoutInlineCode = (line: string) => {
  if (!line.includes("`")) return line;
  const runs = Array.from(line.matchAll(/`+/g), ({ 0: { length }, index }) => ({ index, length }));
  const lastOfLength = new Map(runs.map(({ length }, position) => [length, position]));
  let prose = "";
  let end = 0;
  for (let opening = 0; opening < runs.length; opening += 1) {
    const { index, length } = runs[opening]!;
    let slashes = 0;
    while (line[index - slashes - 1] === "\\") slashes += 1;
    const escaped = slashes % 2;
    const openLength = length - escaped;
    if (openLength === 0 || (lastOfLength.get(openLength) ?? -1) <= opening) continue;
    let closing = opening + 1;
    while (closing < runs.length && runs[closing]!.length !== openLength) closing += 1;
    if (closing >= runs.length) continue;
    prose += `${line.slice(end, index + escaped)} `;
    end = runs[closing]!.index + openLength;
    opening = closing;
  }
  return prose + line.slice(end);
};

const hasRawHtmlOutsideFences = (text: string) => {
  if (!text.includes("<")) return false;
  let fence: string | null = null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (fence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
      if (close !== undefined && close[0] === fence[0] && close.length >= fence.length) {
        fence = null;
      }
      continue;
    }
    const open = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (open !== null) {
      const [, marks = "", rest = ""] = open;
      if (!(marks.startsWith("`") && rest.includes("`"))) {
        fence = marks;
        continue;
      }
    }
    if (line.includes("<") && RAW_HTML.test(withoutInlineCode(line))) return true;
  }
  return false;
};

const containsHtmlNode = (node: RootContent | PhrasingContent): boolean => {
  if (node.type === "html") return true;
  if ("children" in node) {
    for (const child of node.children) {
      if (containsHtmlNode(child)) return true;
    }
  }
  return false;
};

type PhrasingOutcome =
  | { readonly kind: "ok"; readonly text: string; readonly hasProse: boolean }
  | { readonly kind: "reject" }
  | { readonly kind: "html" };

const extractPhrasing = (children: ReadonlyArray<PhrasingContent>): PhrasingOutcome => {
  let text = "";
  let hasProse = false;
  let rejected = false;
  for (const node of children) {
    if (node.type === "html") return { kind: "html" };
    if (node.type === "delete") {
      if (containsHtmlNode(node)) return { kind: "html" };
      rejected = true;
      continue;
    }
    if (node.type === "text") {
      text += node.value;
      if (!hasProse && PROSE_CHAR.test(node.value)) hasProse = true;
      continue;
    }
    if (node.type === "inlineCode") {
      text += node.value;
      continue;
    }
    if (node.type === "break") {
      text += " ";
      continue;
    }
    if (node.type === "image" || node.type === "imageReference") {
      continue;
    }
    if (
      node.type === "strong" ||
      node.type === "emphasis" ||
      node.type === "link" ||
      node.type === "linkReference"
    ) {
      const inner = extractPhrasing(node.children);
      if (inner.kind === "html") return inner;
      if (inner.kind === "reject") rejected = true;
      else {
        text += inner.text;
        hasProse ||= inner.hasProse;
      }
      continue;
    }
    if (containsHtmlNode(node)) return { kind: "html" };
    rejected = true;
  }
  return rejected ? { kind: "reject" } : { kind: "ok", text, hasProse };
};

type BlockOutcome =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "reject" }
  | { readonly kind: "html" };

const extractTextBlock = (node: Paragraph | Heading): BlockOutcome => {
  const phrased = extractPhrasing(node.children);
  if (phrased.kind !== "ok") return phrased;
  if (!phrased.hasProse) return { kind: "reject" };
  const plain = normalizePlainText(phrased.text);
  if (
    plain === "" ||
    QUESTION_END.test(plain) ||
    (node.type === "paragraph" && plain.startsWith("|"))
  ) {
    return { kind: "reject" };
  }
  return { kind: "ok", text: plain };
};

const extractListItem = (item: ListItem): BlockOutcome => {
  let rejected = item.checked === false;
  const parts: Array<string> = [];
  for (const child of item.children) {
    if (child.type === "html") return { kind: "html" };
    if (child.type === "paragraph" || child.type === "heading") {
      const outcome = extractTextBlock(child);
      if (outcome.kind === "html") return outcome;
      if (outcome.kind === "reject") {
        rejected = true;
      } else {
        parts.push(outcome.text);
      }
      continue;
    }
    if (child.type === "list") {
      for (const nested of child.children) {
        const outcome = extractListItem(nested);
        if (outcome.kind === "html") return outcome;
        if (outcome.kind === "reject") rejected = true;
        else parts.push(outcome.text);
      }
      continue;
    }
    if (containsHtmlNode(child)) return { kind: "html" };
    rejected = true;
  }
  return rejected || parts.length === 0
    ? { kind: "reject" }
    : { kind: "ok", text: parts.join(" ") };
};

const appendTreeBlocks = (tree: Root, blocks: Array<string | null>): boolean => {
  for (const node of tree.children as ReadonlyArray<RootContent>) {
    if (node.type === "html") {
      blocks.push(null);
      return true;
    }
    if (node.type === "paragraph" || node.type === "heading") {
      const outcome = extractTextBlock(node);
      if (outcome.kind === "html") {
        blocks.push(null);
        return true;
      }
      blocks.push(outcome.kind === "ok" ? outcome.text : null);
      continue;
    }
    if (node.type === "list") {
      for (const item of node.children) {
        const outcome = extractListItem(item);
        if (outcome.kind === "html") {
          blocks.push(null);
          return true;
        }
        blocks.push(outcome.kind === "ok" ? outcome.text : null);
      }
      continue;
    }
    blocks.push(null);
    if (containsHtmlNode(node)) return true;
  }
  return false;
};

/**
 * Extracts normalized complete top-level Markdown blocks (paragraphs, headings, and complete list
 * items including nested or indented content) eligible to serve as evidence that a shown question
 * was settled. Ineligible blocks become `null`, and raw HTML stops reading the rest of the text.
 */
export function markdownEvidenceBlocks(
  markdown: string,
  options?: { readonly maxTailChars?: number },
): ReadonlyArray<string | null> {
  const blocks: Array<string | null> = [];
  if (markdown.length <= CHUNK_TARGET_CHARS) {
    try {
      appendTreeBlocks(parser.parse(markdown), blocks);
    } catch {
      blocks.push(null);
    }
    return blocks;
  }

  const { chunks } = splitMarkdown(markdown, CHUNK_TARGET_CHARS, { math: false });
  const tailStart =
    options?.maxTailChars !== undefined && markdown.length > MAX_PARSE_CHUNK_CHARS
      ? markdown.length - options.maxTailChars
      : 0;
  let offset = 0;
  let skippedPrefix = false;

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]!;
    const end = offset + chunk.text.length;
    offset = end + (index + 1 < chunks.length ? 1 : 0);

    if (end <= tailStart) {
      if (hasRawHtmlOutsideFences(chunk.text)) return [null];
      skippedPrefix = true;
      continue;
    }
    if (skippedPrefix) {
      blocks.push(null);
      skippedPrefix = false;
    }
    if (chunk.text.length > MAX_PARSE_CHUNK_CHARS) {
      blocks.push(null);
      if (hasRawHtmlOutsideFences(chunk.text)) return blocks;
      continue;
    }
    let tree: Root;
    try {
      tree = parser.parse(chunk.text);
    } catch {
      blocks.push(null);
      continue;
    }
    if (appendTreeBlocks(tree, blocks)) return blocks;
  }
  return blocks;
}
