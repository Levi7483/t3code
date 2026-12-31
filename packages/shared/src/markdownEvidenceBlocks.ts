import type { Heading, ListItem, Paragraph, PhrasingContent, Root, RootContent } from "mdast";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import { splitMarkdown } from "./markdownChunks.ts";

const CHUNK_TARGET_CHARS = 4_096;
const MAX_PARSE_CHUNK_CHARS = 16_384;
const QUESTION_MARK = /[？؟⸮]|\?(?=[^ -~\s]|[)\]}"'”’»）」』*_~|>.,!:;]*(?:\s|$))/u;
const URL_QUERY_MARK = /(?<=^|[\s([{"'「『（])[^\s?]+\?(?=[\p{L}\p{N}_.~%&+-]+=)/gu;
const PROSE_CHAR = /[\p{L}\p{N}]/u;
const RAW_HTML = /<!--|<!\[CDATA\[|<\?|<!\[?[A-Za-z]|<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$)/;
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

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

const containsHtmlNode = (node: Root | RootContent | PhrasingContent): boolean => {
  if (node.type === "html") return true;
  if ("children" in node) {
    for (const child of node.children) {
      if (containsHtmlNode(child)) return true;
    }
  }
  return false;
};

/** Checks a skipped prefix chunk for real HTML using the GFM parser, failing closed past budget. */
const skippedChunkHasHtml = (text: string, budget: { remaining: number }): boolean => {
  if (!text.includes("<") || !RAW_HTML.test(text)) return false;
  if (text.length > MAX_PARSE_CHUNK_CHARS || text.length > budget.remaining) return true;
  budget.remaining -= text.length;
  try {
    return containsHtmlNode(parser.parse(text));
  } catch {
    return true;
  }
};

/**
 * Extracts a bounded tail of an oversized uninterrupted list chunk starting at a column-0
 * non-empty top-level list item boundary so complete trailing items remain parseable in linear time.
 */
const oversizedListTail = (text: string, minTailChars: number): string | null => {
  let afterBlank = true;
  let orderedDelimiter: string | null = null;
  let preferredCut: number | null = null;
  let fallbackCut: number | null = null;
  let offset = 0;

  while (offset < text.length) {
    let lineEnd = offset;
    while (lineEnd < text.length) {
      const code = text.charCodeAt(lineEnd);
      if (code === 10 || code === 13) break;
      lineEnd += 1;
    }
    const line = text.slice(offset, lineEnd);
    const nextOffset =
      lineEnd < text.length
        ? lineEnd + (text.charCodeAt(lineEnd) === 13 && text.charCodeAt(lineEnd + 1) === 10 ? 2 : 1)
        : text.length;

    if (/^[ \t]*$/.test(line)) {
      afterBlank = true;
      offset = nextOffset;
      continue;
    }

    // Stop cutting at any code fence opener so a fenced block can never hide a column-0 bullet.
    const fenceOpen = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceOpen !== null) {
      const marks = fenceOpen[1]!;
      const rest = line.slice(fenceOpen[0].length);
      if (!(marks.startsWith("`") && rest.includes("`"))) break;
    }

    const isUnordered = /^[-+*][ \t]+\S/.test(line) && !THEMATIC_BREAK.test(line);
    const ordered = /^(\d{1,9})([.)])[ \t]+\S/.exec(line);
    const isOrdered: boolean =
      ordered !== null && (ordered[1] === "1" || afterBlank || ordered[2] === orderedDelimiter);

    if (isUnordered || isOrdered) {
      orderedDelimiter = isOrdered ? ordered![2]! : null;
      const tailLen = text.length - offset;
      if (tailLen <= MAX_PARSE_CHUNK_CHARS) {
        if (tailLen >= minTailChars) preferredCut = offset;
        else fallbackCut ??= offset;
      }
    } else if (!/^[ \t]/.test(line)) {
      orderedDelimiter = null;
    }

    afterBlank = false;
    offset = nextOffset;
  }

  const cut = preferredCut ?? fallbackCut;
  return cut === null ? null : text.slice(cut);
};

type PhrasingOutcome =
  | {
      readonly kind: "ok";
      readonly text: string;
      readonly prose: string;
      readonly hasProse: boolean;
    }
  | { readonly kind: "reject" }
  | { readonly kind: "html" };

const isAutolinkText = (url: string, children: ReadonlyArray<PhrasingContent>) =>
  children.length === 1 &&
  children[0]?.type === "text" &&
  (children[0].value === url ||
    `http://${children[0].value}` === url ||
    `https://${children[0].value}` === url ||
    `mailto:${children[0].value}` === url);

const extractPhrasing = (children: ReadonlyArray<PhrasingContent>): PhrasingOutcome => {
  let text = "";
  let prose = "";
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
      prose += node.value;
      if (!hasProse && PROSE_CHAR.test(node.value)) hasProse = true;
      continue;
    }
    if (node.type === "inlineCode") {
      text += node.value;
      prose += " x ";
      continue;
    }
    if (node.type === "break") {
      text += " ";
      prose += " ";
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
        prose +=
          node.type === "link" && isAutolinkText(node.url, node.children) ? " x " : inner.prose;
        hasProse ||= inner.hasProse;
      }
      continue;
    }
    if (containsHtmlNode(node)) return { kind: "html" };
    rejected = true;
  }
  return rejected ? { kind: "reject" } : { kind: "ok", text, prose, hasProse };
};

type BlockOutcome =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "reject" }
  | { readonly kind: "html" };

const withoutUrlQueryMarks = (prose: string) =>
  prose.includes("?") && prose.includes("=")
    ? prose.replace(URL_QUERY_MARK, (match) =>
        match.includes("/") ? `${match.slice(0, -1)}x` : match,
      )
    : prose;

const extractTextBlock = (node: Paragraph | Heading): BlockOutcome => {
  const phrased = extractPhrasing(node.children);
  if (phrased.kind !== "ok") return phrased;
  if (!phrased.hasProse) return { kind: "reject" };
  const plain = normalizePlainText(phrased.text);
  const prose = withoutUrlQueryMarks(normalizePlainText(phrased.prose));
  if (
    plain === "" ||
    QUESTION_MARK.test(prose) ||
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
  const source = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const blocks: Array<string | null> = [];
  if (source.length <= CHUNK_TARGET_CHARS) {
    try {
      appendTreeBlocks(parser.parse(source), blocks);
    } catch {
      blocks.push(null);
    }
    return blocks;
  }

  const { chunks } = splitMarkdown(source, CHUNK_TARGET_CHARS, { math: false });
  const tailChars = options?.maxTailChars;
  const tailStart =
    tailChars !== undefined && source.length > MAX_PARSE_CHUNK_CHARS
      ? source.length - tailChars
      : 0;
  const htmlBudget = { remaining: MAX_PARSE_CHUNK_CHARS };
  let offset = 0;
  let skippedPrefix = false;

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]!;
    const end = offset + chunk.text.length;
    offset = end + (index + 1 < chunks.length ? 1 : 0);

    if (end <= tailStart) {
      if (skippedChunkHasHtml(chunk.text, htmlBudget)) return [null];
      skippedPrefix = true;
      continue;
    }
    if (skippedPrefix) {
      blocks.push(null);
      skippedPrefix = false;
    }
    let textToParse = chunk.text;
    if (chunk.text.length > MAX_PARSE_CHUNK_CHARS) {
      blocks.push(null);
      if (chunk.text.includes("<") && RAW_HTML.test(chunk.text)) return blocks;
      const tail = oversizedListTail(chunk.text, tailChars ?? CHUNK_TARGET_CHARS);
      if (tail === null) continue;
      textToParse = tail;
    }
    let tree: Root;
    try {
      tree = parser.parse(textToParse);
    } catch {
      blocks.push(null);
      continue;
    }
    if (appendTreeBlocks(tree, blocks)) return blocks;
  }
  return blocks;
}
