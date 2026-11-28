import type { DocxNodeAddress } from "@oleafly/ai-tools";
import type {
  DocxFormatFacts,
  DocxFormatObject,
  DocxFormatQueryResult,
  DocxFormatRole,
} from "./docx-format-types";
import type { DocxInlineAtom, DocxParagraph } from "./docx-session";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const CAPTION_NUMBER =
  /^\s*(figure|fig\.?|table|图|表)\s*([0-9]+(?:[.-][0-9]+)*|[一二三四五六七八九十百]+|[IVXLCDM]+)(?=\s|[.:：—–-]|$)/i;
const STORY_PART: ReadonlyArray<[RegExp, Exclude<ReviewStory, "body" | "textbox" | "other">]> = [
  [/\/word\/header\d*\.xml$/i, "header"],
  [/\/word\/footer\d*\.xml$/i, "footer"],
  [/\/word\/footnotes\.xml$/i, "footnote"],
  [/\/word\/endnotes\.xml$/i, "endnote"],
  [/\/word\/comments\.xml$/i, "comment"],
];

type ReviewStory = "body" | "header" | "footer" | "footnote" | "endnote" | "comment" | "textbox" | "other";
type QueryNode = Extract<DocxFormatQueryResult, { kind: "nodes" }>["nodes"][number];
type NodeQuery = Extract<Parameters<DocxFormatFacts["query"]>[0], { kind: "nodes" }>;

export interface DocxFormatReviewBodyParagraph {
  readonly paragraph: DocxParagraph;
  readonly object?: DocxFormatObject;
  readonly atoms: readonly DocxInlineAtom[];
}

export interface DocxFormatReviewOptions {
  readonly facts: DocxFormatFacts;
  readonly revision: number;
  readonly bodyParagraphs: readonly DocxFormatReviewBodyParagraph[];
  readonly sessionId?: string;
  readonly readVersion?: string;
}

export interface DocxFormatReviewRecord {
  readonly [key: string]: unknown;
  readonly object_id: string;
  readonly kind: "field" | "caption";
  readonly category: "reference" | "numbering" | "toc" | "page" | "field" | "caption";
  readonly part?: string;
  readonly path?: number[];
  readonly story: ReviewStory;
  readonly role?: DocxFormatRole;
  readonly paragraph_ref?: string;
  readonly field_kind?: string;
  readonly target?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly numbering?: Record<string, unknown>;
  readonly caption?: Record<string, unknown>;
  readonly support: "supported" | "unsupported";
  readonly read_status: string;
  readonly review: Record<string, unknown>;
  readonly read?: Record<string, unknown>;
  readonly limitations: string[];
}

interface FieldInput {
  readonly story: ReviewStory;
  readonly support: "supported" | "unsupported";
  readonly readStatus: string;
  readonly code?: string;
  readonly result?: string;
  readonly object?: DocxFormatObject;
  readonly paragraph?: DocxParagraph;
  readonly atom?: DocxInlineAtom;
  readonly node?: QueryNode;
}

function preview(value: string, limit = 300) {
  const normalized = value.replace(/\s+/g, " ").trim();
  return { text: normalized.slice(0, limit), length: normalized.length, truncated: normalized.length > limit };
}

function tokens(instruction: string): string[] {
  const result: string[] = [];
  let current = "";
  let quoted = false;
  for (const character of instruction) {
    if (character === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/u.test(character)) {
      if (current) result.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (current) result.push(current);
  return result;
}

function fieldKindOf(instruction: string): string {
  return tokens(instruction)[0]?.toUpperCase() ?? "UNKNOWN";
}

function categoryOf(kind: string): DocxFormatReviewRecord["category"] {
  if (["REF", "PAGEREF", "NOTEREF", "STYLEREF"].includes(kind)) return "reference";
  if (kind === "SEQ") return "numbering";
  if (kind === "TOC") return "toc";
  if (["PAGE", "NUMPAGES", "SECTIONPAGES"].includes(kind)) return "page";
  return "field";
}

function targetOf(kind: string, instruction: string): Record<string, unknown> {
  const name = tokens(instruction).slice(1).find((value) => !value.startsWith("\\"));
  if (["REF", "PAGEREF", "NOTEREF"].includes(kind)) {
    return { kind: "bookmark", status: "cannot_determine", ...(name ? { name } : {}),
      reason: "Bookmark target and displayed result not verified." };
  }
  if (kind === "STYLEREF") {
    return { kind: "style", status: "cannot_determine", ...(name ? { name } : {}),
      reason: "A style name does not verify the reference target." };
  }
  if (kind === "SEQ") {
    return { kind: "identifier", status: "present", ...(name ? { name } : {}),
      reason: "Identifier from the instruction; sequence order and value not recalculated." };
  }
  return { kind: "none", status: "not_applicable", reason: "No cross-reference target." };
}

function fieldCode(atom: DocxInlineAtom): string | undefined {
  const payload = atom.payload;
  if (!payload || typeof payload !== "object" || !("code" in payload)) return undefined;
  return typeof payload.code === "string" ? payload.code : undefined;
}

function nodeRead(address: DocxNodeAddress | undefined, revision: number) {
  return address ? { kind: "nodes", node_address: address, offset: 0, limit: 1, expected_revision: revision } : undefined;
}

function paragraphRoute(
  paragraph: DocxParagraph | undefined,
  revision: number,
  sessionId: string | undefined,
  readVersion: string | undefined,
) {
  if (!paragraph) return {};
  return {
    paragraph_read: { kind: "paragraphs", paragraph_ref: paragraph.handle.ref, offset: 0, limit: 1, expected_revision: revision },
    ...(readVersion ? { live_read: { tool: "read_docx_document", arguments: {
      ...(sessionId ? { session_id: sessionId } : {}),
      paragraph_ref: paragraph.handle.ref,
      read_version: readVersion,
      offset: 0,
      limit: 1,
      expected_revision: revision,
    } } } : {}),
  };
}

function fieldReview() {
  return {
    code: "word_wps_field_review_not_performed",
    status: "not_performed",
    applications: ["Microsoft Word", "WPS Office"],
    detail: "Open the saved DOCX in Word or WPS. Update fields and verify the result at this location.",
  };
}

function fieldReviewId(input: FieldInput, part: string | undefined, path: readonly number[] | undefined): string {
  if (input.object && input.atom) return `field:${input.object.object_id}:${input.atom.modelRange.start}`;
  if (input.atom) return `field:${input.atom.objectRef}`;
  return `field:${part ?? "unknown"}#${(path ?? []).join(".")}`;
}

function fieldRecord(input: FieldInput, options: DocxFormatReviewOptions): DocxFormatReviewRecord {
  const code = input.code;
  const kind = code ? fieldKindOf(code) : "UNKNOWN";
  const result = input.result === undefined ? undefined : preview(input.result);
  const target = code
    ? targetOf(kind, code)
    : { kind: "none", status: "cannot_determine", reason: "Field instruction unavailable at this location." };
  const address = input.object?.node_address ?? input.node?.node_address;
  const part = input.object?.part ?? input.node?.part;
  const path = input.object?.path ?? input.node?.path;
  const route = nodeRead(address, options.revision);
  const paragraph = input.paragraph;
  return {
    object_id: fieldReviewId(input, part, path),
    kind: "field",
    category: categoryOf(kind),
    ...(part !== undefined ? { part } : {}),
    ...(path ? { path: [...path] } : {}),
    story: input.story,
    ...(input.object?.role ? { role: input.object.role } : {}),
    ...(paragraph && input.atom ? {
      paragraph_ref: paragraph.handle.ref,
      atom_object_ref: input.atom.objectRef,
      model_range: { ...input.atom.modelRange },
    } : {}),
    live_addressing: paragraph ? "paragraphRef" : "unavailable",
    ...paragraphRoute(paragraph, options.revision, options.sessionId, options.readVersion),
    field_kind: kind,
    ...(code ? { instruction_preview: preview(code).text } : {}),
    target,
    result: result === undefined
      ? { status: "cannot_determine", detail: "No cached result read." }
      : result.length
        ? { status: "cached_not_recalculated", text_preview: result.text }
        : { status: "not_present" },
    ...(kind === "SEQ" && result?.length ? {
      numbering: {
        status: "not_recalculated",
        evidence: "seq_field",
        ...(typeof target.name === "string" ? { identifier: target.name } : {}),
        cached_value: result.text,
        detail: "Cached SEQ result only.",
      },
    } : {}),
    support: input.support,
    read_status: input.readStatus,
    review: fieldReview(),
    ...(route ? { read: route } : {}),
    limitations: [
      "Live field atom or export XML only; no field reconstruction or target resolution.",
      "Evidence locators are not write ranges.",
    ],
  };
}

function captionNumber(text: string) {
  const match = CAPTION_NUMBER.exec(text);
  if (!match) return undefined;
  return {
    label: match[1].toLowerCase().startsWith("fig") || match[1] === "图" ? "figure" as const : "table" as const,
    number: match[2],
  };
}

function captionRecord(
  object: DocxFormatObject,
  body: DocxFormatReviewBodyParagraph | undefined,
  options: DocxFormatReviewOptions,
  story: ReviewStory,
): DocxFormatReviewRecord | undefined {
  const number = captionNumber(object.text ?? "");
  if (!number) return undefined;
  const seq = body?.atoms.find((atom) => {
    const code = fieldCode(atom);
    return code !== undefined && fieldKindOf(code) === "SEQ";
  });
  const seqCode = seq ? fieldCode(seq) : undefined;
  const seqTarget = seqCode ? targetOf("SEQ", seqCode) : undefined;
  const seqResult = seq ? preview(seq.displayText) : undefined;
  const numbering = seq ? {
    status: "not_recalculated",
    evidence: "seq_field",
    ...(typeof seqTarget?.name === "string" ? { identifier: seqTarget.name } : {}),
    ...(seqResult?.length ? { cached_value: seqResult.text } : {}),
    detail: "Cached SEQ result only.",
  } : {
    status: "not_validated",
    evidence: "manual_text",
    detail: "Literal text, not a verified field or sequence value.",
  };
  const route = nodeRead(object.node_address, options.revision);
  return {
    object_id: `caption:${object.object_id}`,
    kind: "caption",
    category: "caption",
    part: object.part,
    path: [...object.path],
    story,
    role: object.role,
    ...(body ? { paragraph_ref: body.paragraph.handle.ref } : {}),
    live_addressing: body ? "paragraphRef" : "unavailable",
    ...paragraphRoute(body?.paragraph, options.revision, options.sessionId, options.readVersion),
    caption: {
      role_evidence: object.role_basis,
      role_evidence_scope: "style_evidence_not_constraint",
      ...(object.style_id ? { style_id: object.style_id } : {}),
      label: number.label,
      number_text: number.number,
      text_preview: preview(object.text ?? "").text,
      numbering,
    },
    numbering,
    support: "supported",
    read_status: body ? "live_paragraph_fact" : "export_paragraph_fact",
    review: {
      code: "word_wps_caption_review_not_performed",
      status: "not_performed",
      applications: ["Microsoft Word", "WPS Office"],
      detail: "Update fields in the saved DOCX in Word or WPS, then verify caption text, numbering, order and cross-references.",
    },
    ...(route ? { read: route } : {}),
    limitations: [
      "Caption role reflects style or content, not a template or journal rule.",
      "Numbering, cross-references and pagination are not recalculated.",
    ],
  };
}

function pathStartsWith(path: readonly number[], prefix: readonly number[]): boolean {
  return prefix.every((value, index) => path[index] === value);
}

function storyOf(part: string, path: readonly number[], mainPart: string, textboxes: readonly QueryNode[]): ReviewStory {
  if (textboxes.some((root) => root.part === part && pathStartsWith(path, root.path))) return "textbox";
  if (part === mainPart) return "body";
  return STORY_PART.find(([pattern]) => pattern.test(part))?.[1] ?? "other";
}

function allNodes(facts: DocxFormatFacts, request: Omit<NodeQuery, "offset" | "limit">): QueryNode[] {
  const result: QueryNode[] = [];
  let offset = 0;
  while (true) {
    const page = facts.query({ ...request, offset, limit: 1000 });
    if (page.kind !== "nodes") throw new Error("The format reader did not return nodes.");
    result.push(...page.nodes);
    if (page.next_offset === null) return result;
    offset = page.next_offset;
  }
}

function attribute(node: QueryNode, localName: string): string | undefined {
  const attributes = node.node.attributes;
  if (!Array.isArray(attributes)) return undefined;
  for (const item of attributes) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (record.localName === localName && typeof record.value === "string") return record.value;
  }
  return undefined;
}

function reviewablePart(part: string, mainPart: string): boolean {
  return part === mainPart || STORY_PART.some(([pattern]) => pattern.test(part));
}

export function buildDocxFormatReview(options: DocxFormatReviewOptions): DocxFormatReviewRecord[] {
  const { facts } = options;
  const mainPart = facts.documentPart.name;
  const textboxes = allNodes(facts, { kind: "nodes", local_name: "txbxContent" });
  const bodyByObject = new Map(options.bodyParagraphs.flatMap((entry) =>
    entry.object ? [[entry.object.object_id, entry] as const] : []));
  const records: DocxFormatReviewRecord[] = [];

  for (const entry of options.bodyParagraphs) {
    for (const atom of entry.atoms) {
      if (atom.kind !== "field") continue;
      const code = fieldCode(atom);
      records.push(fieldRecord({
        story: "body",
        support: code ? "supported" : "unsupported",
        readStatus: "live_field_atom",
        ...(code ? { code } : {}),
        result: atom.displayText,
        paragraph: entry.paragraph,
        atom,
        ...(entry.object ? { object: entry.object } : {}),
      }, options));
    }
  }

  for (const object of facts.snapshot.objects) {
    if (object.kind !== "paragraph" || object.role !== "caption") continue;
    const record = captionRecord(object, bodyByObject.get(object.object_id), options,
      storyOf(object.part, object.path, mainPart, textboxes));
    if (record) records.push(record);
  }

  const simpleFields = allNodes(facts, { kind: "nodes", namespace_uri: W, local_name: "fldSimple" });
  const complexFields = allNodes(facts, {
    kind: "nodes",
    namespace_uri: W,
    local_name: "fldChar",
    attribute: { namespace_uri: W, local_name: "fldCharType", value: "begin" },
  });
  const seen = new Set<string>();
  for (const [simple, nodes] of [[true, simpleFields], [false, complexFields]] as const) {
    for (const node of nodes) {
      if (!reviewablePart(node.part, mainPart)) continue;
      if (node.part === mainPart && !textboxes.some((root) =>
        root.part === node.part && pathStartsWith(node.path, root.path))) continue;
      const key = `${node.part}\0${node.path.join(".")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const code = simple ? attribute(node, "instr") : undefined;
      records.push(fieldRecord({
        story: storyOf(node.part, node.path, mainPart, textboxes),
        support: "unsupported",
        readStatus: simple ? "export_simple_field_node" : "export_field_boundary",
        node,
        ...(code ? { code } : {}),
      }, options));
    }
  }
  return records;
}
