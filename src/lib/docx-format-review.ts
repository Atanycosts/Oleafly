import type { DocxNodeAddress } from "@oleafly/ai-tools";
import { openDocxFormatFacts } from "./docx-format";
import type {
  DocxExportField,
  DocxFormatFacts,
  DocxFormatObject,
  DocxFormatQueryResult,
  DocxFormatRole,
} from "./docx-format-types";
import type { DocxInlineAtom, DocxParagraph } from "./docx-session";
import { isDocxBibliography } from "./docx-story-fields";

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
  readonly category: "reference" | "bibliography" | "numbering" | "toc" | "page" | "field" | "caption";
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
  readonly source?: DocxExportField;
}

function preview(value: string, limit = 300) {
  const normalized = value.replace(/\s+/g, " ").trim();
  return { text: normalized.slice(0, limit), length: normalized.length, truncated: normalized.length > limit };
}

function literalPreview(value: string) {
  return value.length <= 300 ? value : `${value.slice(0, 300).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

function cachedFieldResult(value: string | undefined, bookmark: DocxExportField["bookmark"]) {
  if (value === undefined) return { status: "cannot_determine" as const, detail: "No cached result read." };
  if (value.length && bookmark?.expected_text !== undefined) {
    return {
      status: value === bookmark.expected_text ? "text_cache_matches" as const : "stale_text_cache" as const,
      text_preview: literalPreview(value),
      expected_text: literalPreview(bookmark.expected_text),
    };
  }
  const result = preview(value);
  if (!result.length) return { status: "not_present" as const };
  const expectedNumber = bookmark?.expected_number;
  if (expectedNumber !== undefined && !result.truncated &&
      (expectedNumber.startsWith("[") ? /^\[\d+\]$/ : /^\d+$/).test(result.text)) {
    return {
      status: result.text === expectedNumber ? "number_cache_matches" as const : "stale_number_cache" as const,
      text_preview: result.text,
      expected_text: expectedNumber,
    };
  }
  return { status: "cached_not_recalculated" as const, text_preview: result.text };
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

function targetOf(kind: string, instruction: string, bookmark?: DocxExportField["bookmark"]): Record<string, unknown> {
  const name = bookmark?.name ?? tokens(instruction).slice(1).find((value) => !value.startsWith("\\"));
  if (["REF", "PAGEREF", "NOTEREF"].includes(kind)) {
    return { kind: "bookmark", status: bookmark?.status ?? "cannot_determine", ...(name ? { name } : {}),
      ...(bookmark?.paragraph ? { paragraph: bookmark.paragraph } : {}) };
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
  return `field:${part ?? "unknown"}#${(input.source?.path ?? path ?? []).join(".")}`;
}

function fieldRecord(input: FieldInput, options: DocxFormatReviewOptions): DocxFormatReviewRecord {
  const { source, paragraph, atom, object } = input;
  const code = input.code;
  const kind = code ? fieldKindOf(code) : "UNKNOWN";
  const bibliography = code !== undefined && isDocxBibliography(code);
  const result = cachedFieldResult(input.result, source?.bookmark);
  const target = code
    ? targetOf(kind, code, source?.bookmark)
    : { kind: "none", status: "cannot_determine", reason: "Field instruction unavailable at this location." };
  const location = object ?? source;
  const part = location?.part;
  const path = location?.path;
  const route = nodeRead(location?.node_address, options.revision);
  const sourceLocation = (location: Pick<DocxExportField, "part" | "path" | "node_address">) => ({
    part: location.part, path: location.path, node_address: location.node_address,
    read: nodeRead(location.node_address, options.revision),
  });
  return {
    object_id: fieldReviewId(input, part, path),
    kind: "field",
    category: bibliography ? "bibliography" : categoryOf(kind),
    ...(part !== undefined ? { part } : {}),
    ...(path ? { path: [...path] } : {}),
    story: input.story,
    ...(object?.role ? { role: object.role } : {}),
    ...(paragraph ? { paragraph_ref: paragraph.handle.ref } : {}),
    ...(atom ? {
      atom_object_ref: atom.objectRef,
      model_range: { ...atom.modelRange },
    } : {}),
    live_addressing: paragraph ? "paragraphRef" : "unavailable",
    ...paragraphRoute(paragraph, options.revision, options.sessionId, options.readVersion),
    ...(source ? {
      field_source: sourceLocation(source),
      field_span: { paragraph_count: source.paragraph_count, ...(source.end ? { end: sourceLocation(source.end) } : {}) },
    } : {}),
    field_kind: kind,
    ...(code ? { instruction_preview: preview(code).text } : {}),
    target,
    result,
    ...(kind === "SEQ" && result.text_preview ? {
      numbering: {
        status: "not_recalculated",
        evidence: "seq_field",
        ...(typeof target.name === "string" ? { identifier: target.name } : {}),
        cached_value: result.text_preview,
        detail: "Cached SEQ result only.",
      },
    } : {}),
    support: input.support,
    read_status: input.readStatus,
    review: fieldReview(),
    ...(route ? { read: route } : {}),
    limitations: [
      "Cache comparisons cover supported single-level decimal REF numbers and switch-free REF fields with plain text in a single-paragraph bookmark.",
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

type ReferenceWarning = {
  id: string;
  name: string;
  paraId?: string;
  excerpt?: string;
} & (
  | { kind: "missing" | "ambiguous"; saved?: string }
  | { kind: "stale" | "staleText"; saved: string; expected: string }
);

export async function inspectDocxReferences(bytes: Uint8Array): Promise<ReferenceWarning[]> {
  const facts = await openDocxFormatFacts(bytes);
  const paragraphs = new Map(facts.snapshot.objects.filter(({ kind }) => kind === "paragraph")
    .map((object) => [object.object_id, object] as const));
  const mainPart = facts.documentPart.name;
  const textboxes = allNodes(facts, { kind: "nodes", local_name: "txbxContent" });
  return facts.storyFields().flatMap((field): ReferenceWarning[] => {
    const bookmark = field.bookmark;
    if (!bookmark) return [];
    const result = cachedFieldResult(field.cached_result, bookmark);
    const stale = result.status === "stale_number_cache" || result.status === "stale_text_cache";
    if (bookmark.status === "present" && !stale) return [];
    const objectId = field.paragraph_object_id;
    const paragraph = objectId ? paragraphs.get(objectId) : undefined;
    const location = {
      id: `${field.part}#${field.path.join(".")}`,
      name: bookmark.name,
      paraId: objectId && storyOf(field.part, field.path, mainPart, textboxes) === "body"
        ? facts.addressableParagraphIds.get(objectId) : undefined,
      excerpt: paragraph?.text ? preview(paragraph.text, 120).text : undefined,
    };
    if (bookmark.status !== "present") return [{ ...location, kind: bookmark.status, saved: result.text_preview }];
    return stale
      ? [{ ...location, kind: result.status === "stale_text_cache" ? "staleText" : "stale", saved: result.text_preview, expected: result.expected_text }]
      : [];
  });
}

export function buildDocxFormatReview(options: DocxFormatReviewOptions): DocxFormatReviewRecord[] {
  const { facts } = options;
  const mainPart = facts.documentPart.name;
  const textboxes = allNodes(facts, { kind: "nodes", local_name: "txbxContent" });
  const bodyByObject = new Map(options.bodyParagraphs.flatMap((entry) =>
    entry.object ? [[entry.object.object_id, entry] as const] : []));
  const mainParagraphByParaId = new Map(facts.snapshot.objects.flatMap((object) => {
    const paraId = object.part === mainPart && facts.addressableParagraphIds.get(object.object_id);
    return paraId ? [[paraId, object.object_id] as const] : [];
  }));
  const sourceFields = facts.storyFields();
  const byModelStart = new Map(sourceFields.flatMap((field) =>
    field.paragraph_object_id && field.model_offset !== undefined
      ? [[`${field.paragraph_object_id}:${field.model_offset}`, field] as const] : []));
  const seen = new Set<DocxExportField>();
  const records: DocxFormatReviewRecord[] = [];

  for (const entry of options.bodyParagraphs) {
    // Both reads are bound to this revision. A unique exported w14:paraId is sufficient
    // to deduplicate an atom even when its live paragraph locator is unavailable.
    const paragraphId = entry.object?.object_id ?? (entry.paragraph.paraId && mainParagraphByParaId.get(entry.paragraph.paraId));
    for (const atom of entry.atoms) {
      if (atom.kind !== "field") continue;
      const source = paragraphId ? byModelStart.get(`${paragraphId}:${atom.modelRange.start}`) : undefined;
      if (source) seen.add(source);
      const code = source?.instruction || fieldCode(atom);
      records.push(fieldRecord({
        story: "body",
        support: code ? "supported" : "unsupported",
        readStatus: "live_field_atom",
        ...(code ? { code } : {}),
        result: source ? source.cached_result : atom.displayText,
        paragraph: entry.paragraph,
        atom,
        source,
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

  for (const source of sourceFields) {
    if (seen.has(source)) continue;
    const body = source.paragraph_object_id ? bodyByObject.get(source.paragraph_object_id) : undefined;
    records.push(fieldRecord({
      story: storyOf(source.part, source.path, mainPart, textboxes),
      support: source.instruction ? "supported" : "unsupported",
      readStatus: "export_story_field",
      source,
      object: body?.object,
      paragraph: body?.paragraph,
      code: source.instruction,
      result: source.cached_result,
    }, options));
  }
  return records;
}
