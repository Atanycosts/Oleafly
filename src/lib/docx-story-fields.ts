import {
  WML_NAMESPACE_URI,
  findNode,
  fldCharType,
  fldSimpleInstr,
  instrTextValue,
  paragraphOffsetIndex,
  type BookmarkRecord,
  type OoxmlElement,
  type OoxmlNode,
  type OoxmlPart,
  type OoxmlParagraphNode,
  type TreeDocOp,
} from "@docx-editor.dev/core/store";
import type { TreeDocxSessionView } from "@docx-editor.dev/core/editor";
import { projectDocxLiveBranches } from "./docx-markup-compatibility";

const INDEPENDENT_STORIES = new Set(["txbxContent", "footnote", "endnote", "comment"]);
const TEXT_RANGE_MARKERS = new Set(["bookmarkStart", "bookmarkEnd", "proofErr", "commentRangeStart", "commentRangeEnd"]);
const BIBLIOGRAPHY = /^(?:BIBLIOGRAPHY(?:\s|$)|ADDIN\s+(?:EN\.REFLIST|ZOTERO_BIBL|CSL_BIBLIOGRAPHY)(?:\s|$))/i;
export const bibliographyEditRefusal = "This text belongs to a bibliography field. Update it with the reference manager.";

export const isDocxBibliography = (code: string) => BIBLIOGRAPHY.test(code.trim());

function isTextRangeMarker(node: OoxmlNode): boolean {
  return node.kind !== "textValue" && node.namespaceUri === WML_NAMESPACE_URI && TEXT_RANGE_MARKERS.has(node.localName);
}

export function readPlainBookmarkText(paragraph: OoxmlElement | undefined, bookmark: BookmarkRecord): string | undefined {
  if (paragraph?.kind !== "paragraph" || bookmark.end.paragraphId !== paragraph.id) return;
  const first = paragraph.children.findIndex((node) => node.id === bookmark.startNodeId);
  const last = paragraph.children.findIndex((node) => node.id === bookmark.endNodeId);
  if (first < 0 || last <= first) return;
  const marker = paragraph.children[first];
  if (marker.kind !== "bookmarkStart" || marker.attributes.some(({ namespaceUri, localName }) =>
    namespaceUri === WML_NAMESPACE_URI && (localName === "colFirst" || localName === "colLast"))) return;

  const text: string[] = [];
  for (const node of paragraph.children.slice(first + 1, last)) {
    if (isTextRangeMarker(node)) continue;
    if (node.kind !== "run") return;
    for (const child of node.children) {
      if (child.kind === "runProperties") continue;
      if (child.kind !== "text") return;
      for (const value of child.children) text.push(value.value);
    }
  }
  // A field can start before the bookmark and swallow its text into a single model atom.
  const value = text.join("");
  return value.length && value.length === bookmark.end.offset - bookmark.start.offset ? value : undefined;
}

export interface DocxStoryField {
  readonly begin: OoxmlElement;
  readonly end?: OoxmlElement;
  readonly firstParagraph?: OoxmlParagraphNode;
  readonly lastParagraph?: OoxmlParagraphNode;
  readonly paragraphCount: number;
  readonly simple: boolean;
  readonly instruction: string;
  readonly cachedResult?: string;
  readonly plainTextCache: boolean;
}

interface FieldSpan {
  readonly start: number;
  readonly end: number;
}

interface OpenField {
  readonly begin: OoxmlElement;
  readonly first: number;
  readonly simple: boolean;
  readonly instruction: string[];
  readonly deletedInstruction: string[];
  plainText: boolean;
  result?: string[];
}

interface StoryFields {
  readonly fields: readonly DocxStoryField[];
  readonly bibliographyRanges: ReadonlyMap<string, readonly FieldSpan[]>;
}

const scans = new WeakMap<OoxmlElement, StoryFields>();

export function readDocxStoryFields(root: OoxmlElement): StoryFields {
  const cached = scans.get(root);
  if (cached) return cached;
  const fields: DocxStoryField[] = [];
  const bibliographyRanges = new Map<string, FieldSpan[]>();
  function readStory(story: OoxmlElement) {
    const stack: OpenField[] = [];
    const paragraphs: OoxmlParagraphNode[] = [];
    let paragraphIndex = -1;

    function finish(frame: OpenField, end?: OoxmlElement) {
      const instruction = (frame.instruction.length ? frame.instruction : frame.deletedInstruction).join("").trim();
      const firstParagraph = paragraphs[frame.first];
      const lastParagraph = paragraphs[paragraphIndex];
      fields.push({ begin: frame.begin, end, firstParagraph, lastParagraph, simple: frame.simple, instruction,
        paragraphCount: firstParagraph && lastParagraph ? paragraphIndex - frame.first + 1 : 0,
        cachedResult: frame.result?.join(""),
        plainTextCache: !!(end && frame.result && frame.plainText && firstParagraph && firstParagraph === lastParagraph) });
      if (!firstParagraph || !lastParagraph || !isDocxBibliography(instruction)) return;
      for (let index = frame.first; index <= paragraphIndex; index += 1) {
        const paragraph = paragraphs[index];
        const offsets = paragraphOffsetIndex(paragraph);
        const span = {
          start: index === frame.first ? offsets.spanOf(frame.begin)?.start ?? 0 : 0,
          end: index === paragraphIndex && end ? offsets.spanOf(end)?.end ?? offsets.length : offsets.length,
        };
        const ranges = bibliographyRanges.get(paragraph.id);
        if (ranges) ranges.push(span);
        else bibliographyRanges.set(paragraph.id, [span]);
      }
    }

    function visit(node: OoxmlNode, inRevision = false) {
      if (node.kind === "textValue") return;
      const name = node.namespaceUri === WML_NAMESPACE_URI ? node.localName : "";
      const current = stack.at(-1);
      if (node !== story && INDEPENDENT_STORIES.has(name)) {
        if (current) current.plainText = false;
        readStory(node);
        return;
      }
      if (name === "pPr" || name === "rPr" || name === "sdtPr") return;
      if (node.kind === "paragraph") {
        paragraphIndex = paragraphs.push(node) - 1;
        addResult("\n");
      }
      if (name === "fldSimple") {
        if (current) current.plainText = false;
        const frame: OpenField = { begin: node, first: paragraphIndex, simple: true,
          instruction: [fldSimpleInstr(node) ?? ""], deletedInstruction: [], plainText: !current && !inRevision, result: [] };
        const depth = stack.length;
        stack.push(frame);
        for (const child of node.children) visit(child, inRevision);
        while (stack.length > depth + 1) finish(stack.pop()!);
        finish(stack.pop()!, node);
        return;
      }
      if (name === "fldChar") {
        const marker = fldCharType(node);
        if (marker === "begin") {
          if (current) current.plainText = false;
          stack.push({ begin: node, first: paragraphIndex, simple: false,
            instruction: [], deletedInstruction: [], plainText: !current && !inRevision });
        } else if (current && !current.simple && marker === "separate" && !current.result) {
          current.result = [];
        } else if (current && !current.simple && marker === "end") {
          finish(stack.pop()!, node);
        } else if (current) {
          current.plainText = false;
        }
        return;
      }
      if (name === "instrText" || name === "delInstrText") {
        if (current && (name === "delInstrText" || current.result)) current.plainText = false;
        if (current && !current.result) {
          (name === "instrText" ? current.instruction : current.deletedInstruction).push(instrTextValue(node));
        }
        return;
      }
      if (current) {
        if (node.kind !== "run" && node.kind !== "text" && !isTextRangeMarker(node)) current.plainText = false;
        if (name === "t" || name === "delText") {
          addResult(node.children.flatMap((child) => child.kind === "textValue" ? [child.value] : []).join(""));
          return;
        }
        if (name === "tab") addResult("\t");
        else if (name === "br" || name === "cr") addResult("\n");
        else if (name === "noBreakHyphen") addResult("\u2011");
        else if (name === "softHyphen") addResult("\u00ad");
      }
      const revised = inRevision || name === "ins" || name === "del" || name === "moveFrom" || name === "moveTo";
      for (const child of node.children) visit(child, revised);
    }

    function addResult(text: string) {
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        const result = stack[index].result;
        if (!result) break;
        result.push(text);
      }
    }

    visit(story);
    while (stack.length) finish(stack.pop()!);
  }

  readStory(projectDocxLiveBranches(root));
  const facts = { fields, bibliographyRanges };
  scans.set(root, facts);
  return facts;
}

export function bibliographyOverlaps(ranges: readonly FieldSpan[] | undefined, start: number, end: number): boolean {
  return ranges?.some((span) => start < span.end && span.start < end) ?? false;
}

function bibliographyOpsRefused(part: OoxmlPart, ops: readonly TreeDocOp[]): boolean {
  const { bibliographyRanges } = readDocxStoryFields(part.root);
  if (!bibliographyRanges.size) return false;
  const at = (paragraphId: string, offset: number) => bibliographyRanges.get(paragraphId)?.some(({ start, end }) =>
    start <= offset && offset <= end) ?? false;
  const contains = (node: OoxmlNode) => {
    if (node.kind === "textValue") return false;
    return bibliographyRanges.has(node.id) || node.children.some(contains);
  };
  const subtreeContains = (nodeId: string) => {
    const node = findNode(part, nodeId);
    return node && contains(node);
  };
  return ops.some((op) => {
    switch (op.op) {
      case "deleteText":
        return bibliographyOverlaps(bibliographyRanges.get(op.paragraphId), op.start, op.end);
      case "insertText":
      case "insertTab":
      case "insertHardBreak":
      case "insertPageBreak":
      case "insertFragment":
      case "splitParagraph":
        return at(op.paragraphId, op.offset);
      case "splitParagraphMany":
        return op.offsets.some((offset) => at(op.paragraphId, offset));
      case "joinParagraphs":
        return bibliographyRanges.has(op.firstId) || bibliographyRanges.has(op.secondId);
      case "proposeParagraphMerge":
      case "setParagraphMarkRevision":
        return bibliographyRanges.has(op.paragraphId);
      case "deleteBlock":
        return subtreeContains(op.blockId);
      case "replaceStoryBlocks":
        return subtreeContains(op.storyRootId);
      default:
        return false;
    }
  });
}

export function guardDocxBibliography(tree: TreeDocxSessionView): () => void {
  const { applyTreeOps, applyFragmentPaste } = tree;
  const guardedOps: typeof applyTreeOps = (ops, before, after, scope, options) => {
    const part = !scope || scope.kind === "body" ? tree.part() : tree.partFor(scope);
    if (part && bibliographyOpsRefused(part, ops)) {
      return { committed: false, rejected: true, reason: bibliographyEditRefusal, opCount: 0 };
    }
    return applyTreeOps.call(tree, ops, before, after, scope, options);
  };
  const guardedPaste: typeof applyFragmentPaste = (scope, input) => {
    const part = scope.kind === "body" ? tree.part() : tree.partFor(scope);
    if (part && bibliographyOpsRefused(part, [
      ...(input.priorOps ?? []),
      { op: "insertFragment", paragraphId: input.paragraphId, offset: input.offset, blocks: [] },
    ])) {
      return { ok: false, reason: "invalid-range", detail: bibliographyEditRefusal };
    }
    return applyFragmentPaste.call(tree, scope, input);
  };
  tree.applyTreeOps = guardedOps;
  tree.applyFragmentPaste = guardedPaste;
  return () => {
    if (tree.applyTreeOps === guardedOps) tree.applyTreeOps = applyTreeOps;
    if (tree.applyFragmentPaste === guardedPaste) tree.applyFragmentPaste = applyFragmentPaste;
  };
}
