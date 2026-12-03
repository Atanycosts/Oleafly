import {
  buildNumberingIndex,
  buildStyleCascadeTable,
  cascadeParagraphFormatting,
  cascadeRunProperties,
  enumerateDocumentSectionsBounded,
  geometryOfSection,
  isValidStyleId,
  parseSectionProperties,
  paragraphBreaksBefore,
  parseRefInstruction,
  readTableStructure,
  resolveParagraphLayoutInputs,
  resolveRunStyle,
  resolveStoryListItems,
  storyBlocks,
  type ParagraphLayoutInputs,
  type SectionProperties,
  type StyleCascadeTable,
  type TableCellStyleFormatting,
} from "@docx-editor.dev/core/layout";
import {
  openHeadlessDocument,
  bookmarkNameKey,
  listBookmarks,
  paraIdOf,
  paragraphOffsetIndex,
  readOoxmlPart,
  relationshipsOf,
  resolveContentTypeOf,
  resolveRelationship,
  type BookmarkRecord,
  type OoxmlElement,
  type OoxmlNode,
  type OoxmlProperty,
} from "@docx-editor.dev/core/store";
import corePackage from "@docx-editor.dev/core/package.json";
import type { DocxNodeAddress } from "@oleafly/ai-tools";
import { directFormatEvidence, numberingBindingEvidence } from "./docx-format-evidence";
import { missingAlternateContentBranch, projectDocxMarkupCompatibility } from "./docx-markup-compatibility";
import { readDocxStoryFields, readPlainBookmarkText } from "./docx-story-fields";
import type {
  DocxEmbeddedReadGap,
  DocxExportField,
  DocxFormatFacts,
  DocxFormatJson,
  DocxFormatObject,
  DocxFormatProperties,
  DocxFormatQueryRequest,
  DocxFormatQueryResult,
  DocxFormatRegionRole,
  DocxFormatRole,
  DocxFormatRoleBasis,
  DocxFormatSnapshotV1,
  DocxFormatStyleDefinition,
  DocxFormatTableContext,
} from "./docx-format-types";

export type * from "./docx-format-types";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const OFFICE = "urn:schemas-microsoft-com:office:office";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const METHOD_VERSION = "docx-core-format-snapshot-1.4.0";
const NODE_ADDRESS_VERSION = "xml-element-path-1";
const STORY_NAMES = new Set(["document", "hdr", "ftr", "footnote", "endnote"]);
const STRUCTURAL_NAMES = new Set(["tbl", "tr", "tc", "sectPr", "drawing", "pict", "object", "sdt", "txbxContent", "footnotes", "endnotes", "comment"]);

function clean(value: unknown): DocxFormatJson {
  return JSON.parse(JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Map ? Object.fromEntries(item) : item,
  )) as DocxFormatJson;
}

function record(value: unknown): DocxFormatProperties {
  return clean(value) as DocxFormatProperties;
}

function child(node: OoxmlElement, name: string): OoxmlElement | undefined {
  for (const candidate of node.children) {
    if (candidate.kind !== "textValue" && candidate.namespaceUri === W && candidate.localName === name) return candidate;
  }
  return undefined;
}

function attr(node: OoxmlElement | undefined, name: string): string | undefined {
  return node?.attributes.find((attribute) => attribute.namespaceUri === W && attribute.localName === name)?.value;
}

function onOff(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value !== "0" && value !== "false" && value !== "off";
}

function properties(container: OoxmlElement | undefined): readonly OoxmlProperty[] {
  return container?.children.flatMap((node) => node.kind === "textValue" || node.namespaceUri !== W ? [] : [{
    localName: node.localName,
    attributes: Object.fromEntries(node.attributes.map((attribute) => [attribute.localName, attribute.value])),
  }]) ?? [];
}

function effectiveParagraphFlags(props: readonly OoxmlProperty[]): DocxFormatProperties {
  const toggle = (name: string, fallback: boolean): boolean => {
    let value = fallback;
    for (const prop of props) if (prop.localName === name) value = onOff(prop.attributes?.val, true);
    return value;
  };
  return {
    keepNext: toggle("keepNext", false),
    keepLines: toggle("keepLines", false),
    widowControl: toggle("widowControl", true),
    pageBreakBefore: paragraphBreaksBefore(props),
    framePresent: props.some((prop) => prop.localName === "framePr"),
  };
}

function paragraphEvidenceValues(layout: ParagraphLayoutInputs): DocxFormatProperties {
  const { alignment, spacing, lineSpacing, indent, outlineLevel, contextualSpacing, borders, shading, tabStops } = layout;
  const { framePresent, ...flow } = effectiveParagraphFlags(layout.props);
  return record({ paragraph: { alignment, spacing, lineSpacing, indent, outlineLevel, contextualSpacing, borders, shading, tabStops,
    ...flow, frame: { present: framePresent, ...effectiveFrame(layout.props) } } });
}

function effectiveFrame(props: readonly OoxmlProperty[]): DocxFormatProperties | null {
  const attributes: Record<string, string> = {};
  let present = false;
  for (const prop of props) {
    if (prop.localName !== "framePr") continue;
    present = true;
    Object.assign(attributes, prop.attributes);
  }
  if (!present) return null;
  const twips = (name: string, absent: number | null = null): number | null => {
    const raw = attributes[name];
    if (raw === undefined) return absent;
    if (!/^-?\d+$/.test(raw)) return null;
    return Number(raw) / 20;
  };
  const width = twips("w");
  const heightRule = attributes.hRule ??
    (attributes.h !== undefined && twips("h") !== 0 ? "atLeast" : "auto");
  const hAnchor = attributes.hAnchor ?? "text";
  const vAnchor = attributes.vAnchor ?? "text";
  const xAlign = attributes.xAlign ?? null;
  const yAlign = vAnchor === "text" ? null : attributes.yAlign ?? null;
  const wrap = attributes.wrap ?? "around";
  return {
    // Word uses zero to mean an automatically sized frame width.
    widthPt: width === 0 ? null : width,
    // Layout ignores an authored height when hRule is auto.
    heightPt: heightRule === "auto" ? null : twips("h"),
    heightRule,
    xPt: xAlign === null ? twips("x", 0) : 0,
    yPt: yAlign === null ? twips("y", 0) : 0,
    hSpacePt: wrap === "around" || wrap === "auto" ? twips("hSpace", 0) : 0,
    vSpacePt: twips("vSpace", 0),
    hAnchor,
    vAnchor,
    xAlign,
    yAlign,
    wrap,
    anchorLock: attributes.anchorLock === undefined ? false : onOff(attributes.anchorLock, false),
    dropCap: attributes.dropCap ?? null,
    lines: attributes.lines === undefined || !/^\d+$/.test(attributes.lines) ? null : Number(attributes.lines),
  };
}

const TABLE_CONDITION_ORDER = [
  "band1Vert", "band2Vert", "band1Horz", "band2Horz",
  "firstCol", "lastCol", "firstRow", "lastRow",
  "nwCell", "neCell", "swCell", "seCell",
] as const;

const CNF_STYLE_BITS = [
  "firstRow", "lastRow", "firstCol", "lastCol",
  "band1Vert", "band2Vert", "band1Horz", "band2Horz",
  "nwCell", "neCell", "swCell", "seCell",
] as const;

const CNF_STYLE_ATTRIBUTES = [
  "firstRow", "lastRow", "firstColumn", "lastColumn",
  "oddVBand", "evenVBand", "oddHBand", "evenHBand",
  "firstRowFirstColumn", "firstRowLastColumn", "lastRowFirstColumn", "lastRowLastColumn",
] as const;

function tableLook(tableNode: OoxmlElement): {
  firstRow: boolean;
  lastRow: boolean;
  firstColumn: boolean;
  lastColumn: boolean;
  rowBanding: boolean;
  columnBanding: boolean;
} {
  const tableProperties = child(tableNode, "tblPr");
  const look = tableProperties && child(tableProperties, "tblLook");
  if (!look) return { firstRow: false, lastRow: false, firstColumn: false, lastColumn: false, rowBanding: true, columnBanding: true };
  const value = attr(look, "val");
  const bits = value && /^[0-9A-Fa-f]{1,4}$/.test(value) ? Number.parseInt(value, 16) : 0;
  return {
    firstRow: onOff(attr(look, "firstRow"), (bits & 0x20) !== 0),
    lastRow: onOff(attr(look, "lastRow"), (bits & 0x40) !== 0),
    firstColumn: onOff(attr(look, "firstColumn"), (bits & 0x80) !== 0),
    lastColumn: onOff(attr(look, "lastColumn"), (bits & 0x100) !== 0),
    rowBanding: attr(look, "noHBand") === undefined ? (bits & 0x200) === 0 : !onOff(attr(look, "noHBand"), false),
    columnBanding: attr(look, "noVBand") === undefined ? (bits & 0x400) === 0 : !onOff(attr(look, "noVBand"), false),
  };
}

function hasUnsupportedTableBandSize(node: OoxmlElement, table: StyleCascadeTable): boolean {
  const direct = child(node, "tblPr");
  const named = attr(direct && child(direct, "tblStyle"), "val");
  const containers = [direct];
  const visited = new Set<string>();
  let current = named && isValidStyleId(named) && table.styles.get(named)?.type === "table" ? named : table.defaultTableStyleId;
  while (current && !visited.has(current)) {
    visited.add(current);
    const style = table.styles.get(current);
    if (style?.type !== "table") break;
    containers.push(style.tablePropertiesNode);
    current = style.basedOn;
  }
  return ["tblStyleRowBandSize", "tblStyleColBandSize"].some((name) => {
    for (const container of containers) {
      const value = attr(container && child(container, name), "val");
      if (value !== undefined) return /^\d+$/.test(value) && Number(value) > 1;
    }
    return false;
  });
}

function cnfConditions(container: OoxmlElement | undefined, target: Set<string>): void {
  const cnf = container && child(container, "cnfStyle");
  if (!cnf) return;
  const value = attr(cnf, "val");
  if (value && /^[01]{1,12}$/.test(value)) {
    const padded = value.padStart(12, "0");
    for (let index = 0; index < padded.length; index++) {
      if (padded[index] === "1") target.add(CNF_STYLE_BITS[index]);
    }
  }
  for (let index = 0; index < CNF_STYLE_ATTRIBUTES.length; index++) {
    if (onOff(attr(cnf, CNF_STYLE_ATTRIBUTES[index]), false)) target.add(CNF_STYLE_BITS[index]);
  }
}

function tableConditions(
  tableNode: OoxmlElement,
  row: OoxmlElement,
  cell: OoxmlElement,
  rowIndex: number,
  rowCount: number,
  columnIndex: number,
  columnSpan: number,
  columnCount: number,
): string[] {
  const conditions = new Set<string>();
  cnfConditions(child(row, "trPr"), conditions);
  cnfConditions(child(cell, "tcPr"), conditions);
  const look = tableLook(tableNode);
  const firstRow = conditions.has("firstRow") || (look.firstRow && rowIndex === 0);
  const lastRow = conditions.has("lastRow") || (look.lastRow && rowIndex === rowCount - 1);
  const firstCol = conditions.has("firstCol") || (look.firstColumn && columnIndex === 0);
  const lastCol = conditions.has("lastCol") || (look.lastColumn && columnIndex + columnSpan >= columnCount);
  if (!conditions.has("band1Vert") && !conditions.has("band2Vert") && look.columnBanding && !firstCol && !lastCol) {
    const band = columnIndex - (look.firstColumn ? 1 : 0);
    conditions.add(band % 2 === 0 ? "band1Vert" : "band2Vert");
  }
  if (!conditions.has("band1Horz") && !conditions.has("band2Horz") && look.rowBanding && !firstRow && !lastRow) {
    const band = rowIndex - (look.firstRow ? 1 : 0);
    conditions.add(band % 2 === 0 ? "band1Horz" : "band2Horz");
  }
  if (firstCol) conditions.add("firstCol");
  if (lastCol) conditions.add("lastCol");
  if (firstRow) conditions.add("firstRow");
  if (lastRow) conditions.add("lastRow");
  if (firstRow && firstCol) conditions.add("nwCell");
  if (firstRow && lastCol) conditions.add("neCell");
  if (lastRow && firstCol) conditions.add("swCell");
  if (lastRow && lastCol) conditions.add("seCell");
  return TABLE_CONDITION_ORDER.filter((condition) => conditions.has(condition));
}

function rowConditions(
  tableNode: OoxmlElement,
  row: OoxmlElement,
  rowIndex: number,
  rowCount: number,
): string[] {
  const conditions = new Set<string>();
  cnfConditions(child(row, "trPr"), conditions);
  const look = tableLook(tableNode);
  const firstRow = conditions.has("firstRow") || (look.firstRow && rowIndex === 0);
  const lastRow = conditions.has("lastRow") || (look.lastRow && rowIndex === rowCount - 1);
  if (!conditions.has("band1Horz") && !conditions.has("band2Horz") && look.rowBanding && !firstRow && !lastRow) {
    const band = rowIndex - (look.firstRow ? 1 : 0);
    conditions.add(band % 2 === 0 ? "band1Horz" : "band2Horz");
  }
  if (firstRow) conditions.add("firstRow");
  if (lastRow) conditions.add("lastRow");
  return TABLE_CONDITION_ORDER.filter((condition) => conditions.has(condition));
}

function declared(node: OoxmlElement): DocxFormatProperties {
  return record({
    namespace_uri: node.namespaceUri,
    local_name: node.localName,
    attributes: node.attributes,
    namespace_bindings: node.namespaceBindings,
    properties: node.children.filter((candidate) => candidate.kind !== "textValue" && candidate.namespaceUri === W &&
      ["pPr", "rPr", "tblPr", "trPr", "tcPr", "tblGrid"].includes(candidate.localName)),
  });
}

function textOf(node: OoxmlNode): string {
  if (node.kind === "textValue") return node.value;
  if (node.namespaceUri === W && ["tab", "br", "cr"].includes(node.localName)) return node.localName === "tab" ? "\t" : "\n";
  if (node.namespaceUri === W && ["pPr", "rPr", "tblPr", "trPr", "tcPr", "instrText"].includes(node.localName)) return "";
  return node.children.map(textOf).join("");
}

function scriptUsage(text: string): DocxFormatProperties {
  return {
    latin: /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}0-9]/u.test(text),
    east_asian: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u.test(text),
    complex: /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Thai}\p{Script=Tamil}]/u.test(text),
    other: /[^\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Thai}\p{Script=Tamil}\p{Script=Common}\p{Script=Inherited}]/u.test(text),
  };
}

function styleChain(table: StyleCascadeTable, id: string | null): DocxFormatProperties[] {
  const result: DocxFormatProperties[] = [];
  const seen = new Set<string>();
  for (let current = id; current && !seen.has(current);) {
    seen.add(current);
    const style = table.styles.get(current);
    if (!style) break;
    result.push(record({ style_id: current, name: style.name, based_on: style.basedOn, type: style.type }));
    current = style.basedOn;
  }
  return result;
}

function roleFor(
  table: StyleCascadeTable,
  styleId: string | null,
  layout: ParagraphLayoutInputs,
  text: string,
  story: DocxFormatRole,
): { role: DocxFormatRole; basis: DocxFormatRoleBasis[] } {
  const name = styleId ? table.styles.get(styleId)?.name : undefined;
  const basis: DocxFormatRoleBasis[] = [];
  if (styleId) basis.push({ source: "style_id", value: styleId, certainty: "uncertain" });
  if (name) basis.push({ source: "style_name", value: name, certainty: "uncertain" });
  if (["header", "footer", "footnote", "endnote"].includes(story)) {
    return { role: story, basis: [...basis, { source: "story", value: story, certainty: "explicit" }] };
  }
  const content = text.trim();
  const fromContent = (role: DocxFormatRole, value: string) => ({
    role, basis: [...basis, { source: "content" as const, value, certainty: "inferred" as const }],
  });
  if (/^(abstract|摘要)\s*[:：—–-]?$/i.test(content)) return fromContent("abstract_heading", content);
  if (/^(abstract|摘要)\s*[:：—–-]\s*\S/i.test(content)) return fromContent("abstract", content.slice(0, 60));
  if (/^(key\s*words?|index\s*terms|关键词|关键字)\s*[:：—–-]/i.test(content)) return fromContent("keywords", content.slice(0, 60));
  if (/^(references?|bibliography|参考文献|appendix(?:\s+[A-Z0-9]+)?|appendices|acknowledg(?:e)?ments?|附录|致谢)\s*[:：]?$/i.test(content)) return fromContent("heading", content);
  if (/^\[?affiliations?(?:\(s\))?\]?\s*[:：]?$/i.test(content) ||
      /^(?:corresponding\s+author|e-?mail|通讯作者|通信作者|作者单位|单位)\s*[:：]/i.test(content) ||
      /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(content) ||
      /^(?:department|school|faculty|institute|university|laboratory|college)\s+(?:of\s+)?/i.test(content)) return fromContent("affiliation", content.slice(0, 80));
  if (layout.outlineLevel !== null) {
    return { role: "heading", basis: [...basis, { source: "outline_level", value: String(layout.outlineLevel), certainty: "explicit" }] };
  }
  if (/^(figure|fig\.|table|图|表)\s*(?:\d+|[一二三四五六七八九十]+|[IVXLCDM]+)(?:\s*[.:：—–-]\s*\S|\.?\s*$)/i.test(content)) return fromContent("caption", content.slice(0, 60));
  const labels = [styleId, name].filter((label): label is string => !!label)
    .map((label) => label.replace(/^ijam[ _-]*/i, "").replace(/[ _-]/g, "").toLowerCase());
  const matching: [RegExp, DocxFormatRole][] = [
    [/^(?:(?:figure|table)(?:caption|title)|caption|图题|表题|题注)$/, "caption"],
    [/^(?:title|documenttitle|papertitle|articletitle|论文标题|文章标题|标题)$/, "document_title"],
    [/^(?:affiliations?|institutions?|address|单位|机构)$/, "affiliation"],
    [/^(?:authors?|作者)$/, "author"],
    [/^(?:abstract(?:heading|title)|摘要标题)$/, "abstract_heading"],
    [/^(?:abstract|摘要)$/, "abstract"],
    [/^(?:keywords?|indexterms|关键词|关键字)$/, "keywords"],
    [/^(?:referencehead(?:ing)?|bibliographyhead(?:ing)?)$/, "heading"],
    [/^(?:bibliography|references?|参考文献)$/, "reference"],
    [/^(?:(?:heading|head)[1-9]?|标题[1-9一二三四五六七八九])$/, "heading"],
    [/^(?:normal|body|bodytext|text|正文)$/, "body"],
  ];
  for (const [pattern, role] of matching) {
    if (labels.some((label) => pattern.test(label))) return { role, basis: basis.map((entry) => ({ ...entry, certainty: "inferred" })) };
  }
  return { role: "unknown", basis: [...basis, { source: "context", value: "No supported semantic role evidence", certainty: "uncertain" }] };
}

function styleDefinitions(
  table: StyleCascadeTable,
  stylesRoot: OoxmlElement | null,
  part: string,
  sourceOf: (part: string, node: OoxmlElement) => Pick<DocxFormatStyleDefinition, "object_id" | "part" | "path" | "node_address">,
  declarationOf: (node: OoxmlElement) => DocxFormatProperties,
): DocxFormatStyleDefinition[] {
  const definitions: DocxFormatStyleDefinition[] = [];
  const escaped = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  const styleNodes = new Map<string, OoxmlElement>();
  for (const node of stylesRoot?.children ?? []) {
    if (node.kind === "textValue" || node.namespaceUri !== W || node.localName !== "style") continue;
    const styleId = attr(node, "styleId");
    if (styleId) styleNodes.set(styleId, node);
  }
  for (const [styleId, sourceNode] of styleNodes) {
    const style = table.styles.get(styleId);
    if (style?.type !== "paragraph") {
      const isCharacter = style?.type === "character";
      const run = isCharacter ? cascadeRunProperties([], [{ localName: "rStyle", attributes: { val: styleId } }], table) : null;
      definitions.push({
        ...sourceOf(part, sourceNode),
        style_id: styleId, name: style?.name ?? attr(child(sourceNode, "name"), "val") ?? null,
        type: style?.type ?? attr(sourceNode, "type") ?? "unknown",
        based_on: style?.basedOn ?? attr(child(sourceNode, "basedOn"), "val") ?? null,
        role: "unknown", role_basis: [], declared: declarationOf(sourceNode),
        effective_status: isCharacter ? "run" : "declaration_only",
        properties: { paragraph: {}, run: run ? record(resolveRunStyle(run, table.themeFonts)) : {},
          script_usage: { latin: true, east_asian: true, complex: true, other: true } },
      });
      continue;
    }
    const parsed = readOoxmlPart(
      `<w:document xmlns:w="${W}"><w:body><w:p><w:pPr><w:pStyle w:val="${escaped(style.styleId)}"/></w:pPr></w:p></w:body></w:document>`,
      { name: "/word/document.xml", contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml" },
    );
    if (!parsed.ok) continue;
    const paragraph = parsed.part.root.children[0]?.kind !== "textValue" ? parsed.part.root.children[0]?.children[0] : undefined;
    if (!paragraph || paragraph.kind === "textValue") continue;
    const cascade = cascadeParagraphFormatting(table, child(paragraph, "pPr"));
    const layout = resolveParagraphLayoutInputs(paragraph, 0, table);
    const role = roleFor(table, style.styleId, layout, "", "unknown");
    definitions.push({
      ...sourceOf(part, sourceNode),
      style_id: style.styleId,
      name: style.name ?? null,
      type: style.type,
      based_on: style.basedOn,
      role: role.role,
      role_basis: role.basis,
      declared: declarationOf(sourceNode),
      effective_status: "paragraph_and_run",
      properties: {
        paragraph: record({ ...layout, ...effectiveParagraphFlags(layout.props), frame: effectiveFrame(layout.props) }),
        run: record(resolveRunStyle(cascade.runProperties, table.themeFonts)),
        script_usage: { latin: true, east_asian: true, complex: true, other: true },
      },
    });
  }
  return definitions;
}

function refineBodyRoles(objects: DocxFormatObject[], mainPart: string): void {
  const paragraphs = objects.filter((object) => object.kind === "paragraph" && object.part === mainPart &&
    object.evidence.top_level_body === true && /[\p{L}\p{N}]/u.test(object.text ?? ""));
  const runsByParagraph = new Map<string, DocxFormatObject[]>();
  for (const object of objects) {
    if (object.kind !== "run") continue;
    const paragraphId = object.evidence.paragraph_object_id as string;
    const runs = runsByParagraph.get(paragraphId) ?? [];
    runs.push(object);
    runsByParagraph.set(paragraphId, runs);
  }
  const assign = (paragraph: DocxFormatObject, role: DocxFormatRole, evidence: string) => {
    paragraph.role = role;
    paragraph.role_basis = [...paragraph.role_basis, { source: "context", value: evidence, certainty: "inferred" }];
  };
  const presentation = (paragraph: DocxFormatObject) => {
    const runs = (runsByParagraph.get(paragraph.object_id) ?? []).filter((run) => /[\p{L}\p{N}]/u.test(run.text ?? ""));
    const length = runs.reduce((sum, run) => sum + (run.text?.length ?? 0), 0);
    return {
      size: length ? runs.reduce((sum, run) => sum + ((run.properties.run as DocxFormatProperties).fontSizePt as number) * (run.text?.length ?? 0), 0) / length : 0,
      bold: length ? runs.reduce((sum, run) => sum + ((run.properties.run as DocxFormatProperties).bold ? run.text?.length ?? 0 : 0), 0) / length > 0.8 : false,
      centered: (paragraph.properties.paragraph as DocxFormatProperties).alignment === "center",
    };
  };
  let reachedBody = false;
  let abstractBody = false;
  let references = false;
  for (let index = 0; index < paragraphs.length; index++) {
    const paragraph = paragraphs[index];
    const text = paragraph.text?.trim() ?? "";
    const props = paragraph.properties.paragraph as DocxFormatProperties;
    const next = paragraphs[index + 1];
    const upcoming = paragraphs.slice(index + 1, index + 5);
    const abstractAhead = upcoming.find((candidate) => candidate.role === "abstract" || candidate.role === "abstract_heading");
    if (!reachedBody && abstractAhead && ["body", "unknown", "heading"].includes(paragraph.role) && props.outlineLevel === null && text.length <= 240) {
      const display = presentation(paragraph);
      const abstractDisplay = presentation(abstractAhead);
      const frontMatterChain = upcoming.slice(0, upcoming.indexOf(abstractAhead)).every((candidate) =>
        ["author", "affiliation"].includes(candidate.role));
      const authorAhead = upcoming.some((candidate) => candidate.role === "author");
      const isUnnumberedHeading = paragraph.role === "heading" && paragraph.role_basis.some((entry) =>
        (entry.source === "style_name" || entry.source === "style_id") && /^(?:ijam[ _-]*)?heading$/i.test(entry.value));
      const emphasized = display.centered && (display.size > abstractDisplay.size * 1.15 || display.bold && !abstractDisplay.bold);
      if (frontMatterChain && (index === 0 || next === abstractAhead) &&
          (emphasized || isUnnumberedHeading && authorAhead)) assign(paragraph, "document_title", "Short front-matter paragraph before author/abstract sequence with distinct title presentation");
    }
    if (references && ["body", "unknown"].includes(paragraph.role) &&
        /(?:\b(?:19|20)\d{2}\b|https?:\/\/|\bdoi\b|\[[JMCNDR]\])/i.test(text)) {
      assign(paragraph, "reference", "Bibliographic entry following an explicit references heading");
    }
    if (abstractBody && ["body", "unknown"].includes(paragraph.role)) {
      assign(paragraph, "abstract", "Prose following an explicit abstract heading before keywords or a section heading");
    }
    if (paragraph.role === "abstract_heading") abstractBody = true;
    else if (["keywords", "heading", "document_title", "author", "affiliation"].includes(paragraph.role)) abstractBody = false;
    if (paragraph.role === "heading") {
      references = /^(?:references?|bibliography|参考文献)\s*[:：]?$/i.test(text);
      if (!references) reachedBody = true;
    } else if (paragraph.role === "body" || paragraph.role === "unknown") reachedBody = true;
  }
  for (const paragraph of paragraphs) {
    for (const run of runsByParagraph.get(paragraph.object_id) ?? []) {
      run.role = paragraph.role;
      run.role_basis = paragraph.role_basis;
    }
  }
}

type RegionCategory = Exclude<DocxFormatRegionRole, "mixed" | "unknown">;
type SpecialRegion = Extract<RegionCategory, "references" | "appendix">;

function preview(object: DocxFormatObject): string {
  const text = (object.text ?? "").trim().replace(/\s+/g, " ");
  if (text.length > 80) return `${text.slice(0, 77)}...`;
  return text || object.kind;
}

function specialHeading(object: DocxFormatObject): SpecialRegion | null {
  const text = object.text?.trim() ?? "";
  if (object.role !== "heading") return null;
  if (/^(?:\d+(?:\.\d+)*[.)]?\s*)?(?:appendix(?:\s+[A-Z0-9]+)?|appendices|附录(?:\s*[A-Z0-9一二三四五六七八九十]+)?)(?:\s*[:：]\s*.*)?$/i.test(text)) {
    return "appendix";
  }
  if (/^(?:\d+(?:\.\d+)*[.)]?\s*)?(?:references?|bibliography|参考文献)\s*[:：]?$/i.test(text)) {
    return "references";
  }
  return null;
}

function headingLevel(object: DocxFormatObject): number | null {
  const paragraph = object.properties.paragraph as DocxFormatProperties | undefined;
  return typeof paragraph?.outlineLevel === "number" ? paragraph.outlineLevel : null;
}

function inferSectionRegions(objects: DocxFormatObject[]): void {
  const evidenceBySection = new Map<string, Map<RegionCategory, string>>();
  let currentSectionId: string | undefined;
  let specialContext: { role: SpecialRegion; level: number | null } | undefined;
  for (const object of objects) {
    if (!object.region) continue;
    const sectionId = object.region.section_object_id;
    if (sectionId !== currentSectionId) {
      currentSectionId = sectionId;
      specialContext = undefined;
    }
    if (object.evidence.top_level_body !== true || !["paragraph", "table"].includes(object.kind)) continue;
    const text = object.text?.trim() ?? "";
    if (object.kind === "paragraph" && !/[\p{L}\p{N}]/u.test(text)) continue;
    let category: RegionCategory | null = null;
    if (["document_title", "author", "affiliation", "abstract_heading", "abstract", "keywords"].includes(object.role)) {
      category = "front_matter";
      specialContext = undefined;
    } else {
      const explicitRegion = specialHeading(object);
      if (explicitRegion) {
        category = explicitRegion;
        specialContext = { role: explicitRegion, level: headingLevel(object) };
      } else if (object.role === "reference") {
        category = "references";
        specialContext = { role: "references", level: headingLevel(object) };
      } else if (object.role === "heading" && specialContext) {
        const level = headingLevel(object);
        if (level === null || specialContext.level === null || level <= specialContext.level) {
          specialContext = undefined;
          category = "body";
        } else {
          category = specialContext.role;
        }
      } else if (specialContext && ["body", "heading", "caption", "table", "unknown"].includes(object.role)) {
        category = specialContext.role;
      } else if (["body", "heading", "caption", "table"].includes(object.role)) {
        category = "body";
      }
    }
    if (!category) continue;
    const evidence = evidenceBySection.get(sectionId) ?? new Map<RegionCategory, string>();
    if (!evidence.has(category)) evidence.set(category, `${category}: ${object.role}: ${preview(object)}`);
    evidenceBySection.set(sectionId, evidence);
  }
  const inferenceBySection = new Map<string, Pick<NonNullable<DocxFormatObject["region"]>, "role" | "role_basis">>();
  for (const object of objects) {
    if (!object.region) continue;
    const evidence = evidenceBySection.get(object.region.section_object_id);
    if (!evidence || evidence.size === 0) {
      inferenceBySection.set(object.region.section_object_id, {
        role: "unknown",
        role_basis: [{ source: "context", value: "unknown: no supported semantic category evidence in section", certainty: "uncertain" }],
      });
      continue;
    }
    const role_basis = Array.from(evidence.values(), (value) => ({ source: "context" as const, value, certainty: "inferred" as const }));
    if (evidence.size === 1) {
      const role = evidence.keys().next().value as RegionCategory;
      inferenceBySection.set(object.region.section_object_id, { role, role_basis });
      continue;
    }
    inferenceBySection.set(object.region.section_object_id, {
      role: "mixed",
      role_basis: [
        ...role_basis,
        { source: "context", value: `mixed: ${Array.from(evidence.keys()).join(", ")}`, certainty: "uncertain" },
      ],
    });
  }
  for (const object of objects) {
    if (!object.region) continue;
    const inferred = inferenceBySection.get(object.region.section_object_id);
    if (inferred) object.region = { section_object_id: object.region.section_object_id, role: inferred.role, role_basis: inferred.role_basis };
  }
}

function storyRole(node: OoxmlElement, inherited: DocxFormatRole): DocxFormatRole {
  if (node.namespaceUri !== W) return inherited;
  return ({ hdr: "header", ftr: "footer", footnote: "footnote", endnote: "endnote" } as const)[node.localName as "hdr" | "ftr" | "footnote" | "endnote"] ?? inherited;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes).buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function openDocxFormatFacts(sourceBytes: Uint8Array): Promise<DocxFormatFacts> {
  const bytes = new Uint8Array(sourceBytes);
  const sourcePaths = new Map<string, Map<string, readonly number[]>>();
  const onElementSource = (part: string, nodeId: string, path: readonly number[]) => {
    let paths = sourcePaths.get(part);
    if (!paths) sourcePaths.set(part, paths = new Map());
    paths.set(nodeId, path);
  };
  const opened = openHeadlessDocument(bytes, onElementSource);
  if (!opened.ok) throw new Error(`DOCX facts could not open package: ${opened.reason}${opened.detail ? ` (${opened.detail})` : ""}`);
  const view = opened.view;
  const pkg = view.currentPackage();
  const sourceSha256 = await sha256(bytes);
  const trees = new Map(pkg.parts);
  for (const [name, partBytes] of pkg.partBytes) {
    if (trees.has(name)) continue;
    const contentType = resolveContentTypeOf(pkg, name);
    if (name.endsWith(".xml") || name.endsWith(".rels") || contentType?.includes("xml")) {
      const parsed = readOoxmlPart(new TextDecoder().decode(partBytes), { name, contentType: contentType ?? "application/xml", onElementSource });
      if (parsed.ok) trees.set(name, parsed.part);
    }
  }
  const locatorOf = (part: string, node: OoxmlElement, path: number[]) => {
    const physicalPath = sourcePaths.get(part)?.get(node.id);
    const address: DocxNodeAddress | undefined = physicalPath && {
      version: NODE_ADDRESS_VERSION, source_sha256: sourceSha256, part, path: physicalPath,
    };
    return { part, path, ...(address ? { node_address: address } : {}) };
  };
  const nodes: (ReturnType<typeof locatorOf> & { node: OoxmlElement })[] = [];
  const nodesById = new Map<string, OoxmlElement>();
  const nodePaths = new Map<string, number[]>();
  const paragraphNodesByParaId = new Map<string, OoxmlElement | null>();
  const indexNode = (part: string, node: OoxmlNode, path: number[]): void => {
    if (node.kind === "textValue") return;
    const key = `${part}\0${node.id}`;
    nodePaths.set(key, path);
    nodesById.set(key, node);
    if (node.kind === "paragraph") {
      const paraId = paraIdOf(node);
      if (paraId) {
        const paragraphKey = `${part}\0${paraId}`;
        paragraphNodesByParaId.set(paragraphKey, paragraphNodesByParaId.has(paragraphKey) ? null : node);
      }
    }
    nodes.push({ ...locatorOf(part, node, path), node });
    node.children.forEach((nested, index) => { indexNode(part, nested, [...path, index]); });
  };
  for (const [name, part] of trees) indexNode(name, part.root, [0]);
  const idOf = (part: string, node: OoxmlNode) => `${part}#${nodePaths.get(`${part}\0${node.id}`)?.join(".") ?? "synthetic"}`;
  const sourceOf = (part: string, node: OoxmlElement) => ({
    object_id: idOf(part, node), ...locatorOf(part, node, nodePaths.get(`${part}\0${node.id}`)!),
  });
  const objects: DocxFormatObject[] = [];
  const paragraphsByNode = new Map<string, DocxFormatObject>();
  const listMarkers = new Map<string, NonNullable<ParagraphLayoutInputs["listItem"]>>();
  const storyParts: typeof pkg.parts extends ReadonlyMap<string, infer T> ? T[] : never = [];
  const embeddedGaps: DocxEmbeddedReadGap[] = [];
  const unsupported: DocxFormatSnapshotV1["unsupported"] = [];
  const noteUnsupported = (code: string, detail: string, objectId: string) => {
    const existing = unsupported.find((entry) => entry.code === code);
    if (existing) existing.object_ids.push(objectId);
    else unsupported.push({ code, detail, object_ids: [objectId] });
  };
  const branchDependentParagraphs = new WeakSet<OoxmlElement>();
  const addressableParagraphIds = new Map<string, string>();
  const projectedRoots = new Map<OoxmlElement, OoxmlElement>();
  const partByRoot = new Map([...trees].map(([name, { root }]) => [root, name] as const));
  const project = (part: string, root: OoxmlElement): OoxmlElement => {
    const cached = projectedRoots.get(root);
    if (cached) return cached;
    const projected = projectDocxMarkupCompatibility(root, (node) => {
      const source = sourceOf(part, node);
      noteUnsupported(missingAlternateContentBranch.code, missingAlternateContentBranch.detail, source.object_id);
      objects.push({ ...source, kind: "unsupported_node", role: "unknown", role_basis: [],
        properties: {}, declared: declared(node), evidence: {} });
    }, branchDependentParagraphs);
    projectedRoots.set(root, projected);
    return projected;
  };
  const projectRoot = (root: OoxmlElement | null): OoxmlElement | null =>
    root ? project(partByRoot.get(root)!, root) : null;
  const rawStyleRoot = view.stylesRoot();
  const styleRoot = projectRoot(rawStyleRoot);
  const table = buildStyleCascadeTable(styleRoot, view.documentThemeFonts(), projectRoot(view.settingsRoot()));
  const numbering = buildNumberingIndex(projectRoot(view.numberingRoot()));
  const stylesName = rawStyleRoot ? partByRoot.get(rawStyleRoot)! : "/word/styles.xml";
  const paragraphStyleByPropertiesId = new Map([...table.styles.values()].flatMap((style) =>
    style.paragraphPropertiesNode ? [[style.paragraphPropertiesNode.id, style.styleId] as const] : []));
  const styleSnapshots = styleDefinitions(table, styleRoot, stylesName, sourceOf,
    (node) => record(nodesById.get(`${stylesName}\0${node.id}`)));
  const rawMainDocumentPart = view.part();
  const mainDocumentPart = { ...rawMainDocumentPart, root: project(rawMainDocumentPart.name, rawMainDocumentPart.root) };
  const sectionEnumeration = enumerateDocumentSectionsBounded(mainDocumentPart);
  const bodyBlocks = storyBlocks(mainDocumentPart);
  const bodyBlockIds = new Set(bodyBlocks.map((block) => block.id));
  type SectionBinding = {
    index: number;
    properties: SectionProperties;
    blockStart: number;
    blockEndExclusive: number;
    boundary: "paragraph_properties" | "body_section" | "implicit";
    boundaryNode?: OoxmlElement;
    objectId: string;
  };
  const bodyNode = child(mainDocumentPart.root, "body");
  const bodySectionNode = bodyNode && child(bodyNode, "sectPr");
  const finalSectionIndex = sectionEnumeration.sections.at(-1)?.index;
  const sectionBindings: SectionBinding[] = sectionEnumeration.sections.map((section) => {
    const terminal = section.blockStart < section.blockEndExclusive ? bodyBlocks[section.blockEndExclusive - 1] : undefined;
    const paragraphProperties = terminal?.kind === "paragraph" ? child(terminal, "pPr") : undefined;
    const paragraphSectPr = paragraphProperties ? child(paragraphProperties, "sectPr") : undefined;
    const boundaryNode = paragraphSectPr ?? (
      section.index === finalSectionIndex && !sectionEnumeration.truncated ? bodySectionNode : undefined
    );
    const boundary = paragraphSectPr ? "paragraph_properties" as const :
      boundaryNode ? "body_section" as const : "implicit" as const;
    return {
      ...section,
      boundary,
      boundaryNode,
      objectId: boundaryNode ? idOf(mainDocumentPart.name, boundaryNode) : `${mainDocumentPart.name}#implicit-section-${section.index}`,
    };
  });
  const sectionsByBlockId = new Map<string, SectionBinding>();
  const sectionsByBoundaryNodeId = new Map<string, SectionBinding>();
  for (const binding of sectionBindings) {
    for (const block of bodyBlocks.slice(binding.blockStart, binding.blockEndExclusive)) sectionsByBlockId.set(block.id, binding);
    if (binding.boundaryNode) sectionsByBoundaryNodeId.set(binding.boundaryNode.id, binding);
  }
  const defaultSection = parseSectionProperties(undefined);
  type Context = {
    story: DocxFormatRole;
    section: SectionProperties;
    sectionBinding?: SectionBinding;
    width: number;
    paragraph?: { object: DocxFormatObject; layout: ParagraphLayoutInputs };
    cellStyle?: TableCellStyleFormatting;
    inCell: boolean;
    tableDepth: number;
    tableContext?: DocxFormatTableContext;
    storyContent: boolean;
  };
  const makeObject = (part: string, node: OoxmlElement, kind: string, role: DocxFormatRole): DocxFormatObject => ({
    ...sourceOf(part, node), kind,
    role, role_basis: [], properties: {}, declared: declared(nodesById.get(`${part}\0${node.id}`)!), evidence: {},
  });
  const bindToSection = (object: DocxFormatObject, binding: SectionBinding): void => {
    object.region = { section_object_id: binding.objectId, role: "unknown", role_basis: [] };
    object.evidence.core_section = record({
      index: binding.index,
      block_start: binding.blockStart,
      block_end_exclusive: binding.blockEndExclusive,
      boundary: binding.boundary,
      membership: "enumerateDocumentSectionsBounded",
    });
  };
  for (const [partName, rawPart] of trees) {
    const rootIsStory = rawPart.root.namespaceUri === W && ["document", "hdr", "ftr", "footnotes", "endnotes", "comments"].includes(rawPart.root.localName);
    if (!rootIsStory) continue;
    const part = { ...rawPart, root: project(partName, rawPart.root) };
    storyParts.push(part);
    const blocks = storyBlocks(part);
    const listItems = resolveStoryListItems(blocks, numbering, table);
    const cellContexts = new Map<string, {
      style: TableCellStyleFormatting;
      width: number;
      properties: DocxFormatProperties;
      tableContext: DocxFormatTableContext;
    }>();
    const rowProperties = new Map<string, { properties: DocxFormatProperties; tableContext: DocxFormatTableContext }>();
    const walk = (node: OoxmlNode, incoming: Context) => {
      if (node.kind === "textValue") return;
      const directSectionBinding = partName === mainDocumentPart.name ?
        sectionsByBoundaryNodeId.get(node.id) ?? sectionsByBlockId.get(node.id) :
        undefined;
      const sectionBinding = directSectionBinding ?? incoming.sectionBinding;
      const section = sectionBinding?.properties ?? incoming.section;
      const geometry = geometryOfSection(section);
      const fullWidth = geometry.width - geometry.margin.left - geometry.margin.right;
      const columnWidths = section.columns.definitions?.map((column) => column.widthTwips / 20);
      const sectionWidth = columnWidths?.[0] ?? (fullWidth - (section.columns.count - 1) * section.columns.gapTwips / 20) / section.columns.count;
      const context: Context = {
        ...incoming,
        tableContext: node.namespaceUri === W && node.localName === "tbl" ? undefined : incoming.tableContext,
        story: storyRole(node, incoming.story), section, sectionBinding,
        width: directSectionBinding && !incoming.inCell ? sectionWidth : incoming.width,
        storyContent: incoming.storyContent || STORY_NAMES.has(node.localName),
      };
      const cell = cellContexts.get(node.id);
      if (cell) Object.assign(context, { cellStyle: cell.style, width: cell.width, inCell: true, tableContext: cell.tableContext });
      const row = rowProperties.get(node.id);
      if (row) context.tableContext = row.tableContext;
      const gapKind = node.namespaceUri === W && node.localName === "altChunk" ? "alt_chunk"
        : (node.namespaceUri === OFFICE && node.localName === "OLEObject") ||
          (node.namespaceUri === W && ["objectEmbed", "objectLink"].includes(node.localName)) ? "ole" : undefined;
      if (context.storyContent && gapKind) {
        const object = makeObject(partName, node, gapKind, context.story);
        if (context.paragraph) object.evidence.paragraph_object_id = context.paragraph.object.object_id;
        const relationshipId = node.attributes.find((attribute) =>
          attribute.localName === "id" && attribute.namespaceUri === REL)?.value;
        const relationship = relationshipsOf(pkg, partName).find((entry) => entry.id === relationshipId);
        const target = relationship && resolveRelationship(relationship);
        embeddedGaps.push({ ...object, kind: gapKind, read_gap: {
          code: gapKind === "alt_chunk" ? "alt_chunk_not_expanded" : "ole_payload_not_read",
          detail: gapKind === "alt_chunk" ? "The alternate-format part is not expanded into the document text."
            : "The OLE payload is not opened, executed or semantically parsed.",
          ...(relationshipId ? { relationship_id: relationshipId } : {}),
          ...(target?.mode === "Internal" && target.target.ok ? { related_part: target.target.partName } : {}),
        } });
      }
      let object: DocxFormatObject | undefined;
      if (node.namespaceUri === W && node.localName === "p" && context.storyContent) {
        const pPr = child(node, "pPr");
        const cascade = cascadeParagraphFormatting(table, pPr, context.cellStyle);
        const gridPitch = section.gridLinePitchTwips === undefined ? undefined : section.gridLinePitchTwips / 20;
        const layoutFor = (paragraph: OoxmlElement, item: ParagraphLayoutInputs["listItem"]) =>
          resolveParagraphLayoutInputs(paragraph, context.width, table, item, context.cellStyle, context.inCell, gridPitch);
        const layout = layoutFor(node, listItems.get(node.id));
        const text = textOf(node);
        const role = roleFor(table, cascade.styleId, layout, text, context.story);
        object = makeObject(partName, node, "paragraph", role.role);
        object.role_basis = role.basis;
        object.text = text;
        paragraphsByNode.set(`${partName}\0${node.id}`, object);
        if (layout.listItem) listMarkers.set(`${partName}\0${node.id}`, layout.listItem);
        if (cascade.styleId) object.style_id = cascade.styleId;
        const paragraphMark = (resolved: typeof cascade) => record({
          paragraph_mark: resolveRunStyle(resolved.markRunProperties, table.themeFonts),
        });
        const mark = paragraphMark(cascade);
        object.properties = record({
          paragraph: { ...layout, ...effectiveParagraphFlags(layout.props), frame: effectiveFrame(layout.props) },
          ...mark,
          script_usage: scriptUsage(text),
        });
        const direct = pPr && directFormatEvidence(pPr, paragraphEvidenceValues(layout), (filtered, removed) => {
          const paragraph = { ...node, children: node.children.map((entry) => entry === pPr ? filtered : entry) } as OoxmlElement;
          // List indents already include direct indentation and direction. Recompute just that
          // paragraph's list geometry when either input is removed. Its counter is not read here.
          const listItem = layout.listItem && (removed.has("ind") || removed.has("bidi"))
            ? resolveStoryListItems([paragraph], numbering, table).get(paragraph.id)
            : layout.listItem;
          return paragraphEvidenceValues(layoutFor(paragraph, listItem));
        }, (item) => sourceOf(partName, item));
        const markProperties = pPr && child(pPr, "rPr");
        const directMark = pPr && directFormatEvidence(markProperties, mark, (filtered) => {
          const paragraphProperties = { ...pPr, children: pPr.children.map((entry) => entry === markProperties ? filtered : entry) } as OoxmlElement;
          return paragraphMark(cascadeParagraphFormatting(table, paragraphProperties, context.cellStyle));
        }, (item) => sourceOf(partName, item));
        const binding = layout.listItem && numberingBindingEvidence(layout.listItem,
          (context.cellStyle ? cascadeParagraphFormatting(table, pPr) : cascade).paragraphPropertyNodes,
          (tier, item) => {
            if (tier === pPr) return { kind: "direct", ...sourceOf(partName, item) };
            const styleId = paragraphStyleByPropertiesId.get(tier.id);
            return { kind: styleId ? "paragraph_style" : "document_defaults", style_id: styleId, ...sourceOf(stylesName, item) };
          });
        object.evidence = record({ style_chain: styleChain(table, cascade.styleId), doc_defaults: true, theme: table.themeFonts,
          in_table_cell: context.inCell, top_level_body: partName === pkg.mainDocumentPart && bodyBlockIds.has(node.id),
          container_width_pt: context.width, direct_formatting: direct || directMark ? { ...direct, ...directMark } : undefined,
          numbering_binding: binding });
        const source = nodesById.get(`${partName}\0${node.id}`)!;
        const paraId = node.kind === "paragraph" ? paraIdOf(node) : null;
        if (paraId && paragraphNodesByParaId.get(`${partName}\0${paraId}`) === source && !branchDependentParagraphs.has(source)) {
          addressableParagraphIds.set(object.object_id, paraId);
        }
        context.paragraph = { object, layout };
      } else if (node.namespaceUri === W && node.localName === "r" && context.paragraph) {
        const inherited = context.paragraph.layout.inheritedRunProperties;
        const rPr = child(node, "rPr");
        const runProperties = cascadeRunProperties(inherited, properties(rPr), table);
        object = makeObject(partName, node, "run", context.paragraph.object.role);
        object.role_basis = context.paragraph.object.role_basis;
        object.text = textOf(node);
        const characterStyle = attr(rPr && child(rPr, "rStyle"), "val") ?? table.defaultCharacterStyleId;
        if (characterStyle) object.style_id = characterStyle;
        const run = resolveRunStyle(runProperties, table.themeFonts);
        object.properties = record({ run, run_properties: runProperties, script_usage: scriptUsage(object.text) });
        const direct = rPr && directFormatEvidence(rPr, record({ run }), (filtered) => record({
          run: resolveRunStyle(cascadeRunProperties(inherited, properties(filtered), table), table.themeFonts),
        }), (item) => sourceOf(partName, item));
        object.evidence = record({ paragraph_object_id: context.paragraph.object.object_id, character_style_chain: styleChain(table, characterStyle), paragraph_style_id: context.paragraph.layout.styleId, direct_formatting: direct });
      } else if (node.namespaceUri === W && node.localName === "tbl" && context.storyContent) {
        object = makeObject(partName, node, "table", "table");
        object.role_basis = [{ source: "context", value: "w:tbl", certainty: "explicit" }];
        object.evidence = record({ top_level_body: partName === pkg.mainDocumentPart && bodyBlockIds.has(node.id) });
        if (hasUnsupportedTableBandSize(node, table)) noteUnsupported("table_band_size_unsupported", "The pinned core computes one-row and one-column table bands. Authored larger band sizes are retained in XML; dependent table-internal format comparisons are uncertain.", object.object_id);
        const structure = readTableStructure(node, context.width, context.tableDepth, table);
        if (structure) {
          const { rows, ...tableProps } = structure;
          object.properties = record({ table: tableProps });
          const rowNodes = new Map(node.children.flatMap((candidate) =>
            candidate.kind !== "textValue" && candidate.namespaceUri === W && candidate.localName === "tr" ? [[candidate.id, candidate] as const] : []));
          const cellNodes = new Map<string, OoxmlElement>();
          for (const candidate of node.children) {
            if (candidate.kind === "textValue" || candidate.namespaceUri !== W || candidate.localName !== "tr") continue;
            for (const nested of candidate.children) {
              if (nested.kind !== "textValue" && nested.namespaceUri === W && nested.localName === "tc") cellNodes.set(nested.id, nested);
            }
          }
          for (const [rowIndex, row] of rows.entries()) {
            const { cells, ...rowProps } = row;
            const rowNode = rowNodes.get(row.id);
            const rowContext: DocxFormatTableContext = {
              table_object_id: object.object_id,
              row_index: rowIndex,
              row_count: rows.length,
              conditions: rowNode ? rowConditions(node, rowNode, rowIndex, rows.length) : [],
            };
            rowProperties.set(row.id, { properties: record({ row: rowProps }), tableContext: rowContext });
            for (const resolvedCell of cells) {
              const { blocks: _blocks, styleFormatting, ...cellProps } = resolvedCell;
              const width = structure.columnWidthsPt.slice(resolvedCell.gridColumn, resolvedCell.gridColumn + resolvedCell.gridSpan).reduce((sum, value) => sum + value, 0) - resolvedCell.margins.left - resolvedCell.margins.right;
              const cellNode = cellNodes.get(resolvedCell.id);
              const tableContext: DocxFormatTableContext = {
                ...rowContext,
                column_index: resolvedCell.gridColumn,
                column_count: structure.columnWidthsPt.length,
                conditions: cellNode ? tableConditions(node, rowNode ?? node, cellNode, rowIndex, rows.length, resolvedCell.gridColumn, resolvedCell.gridSpan, structure.columnWidthsPt.length) : rowContext.conditions,
              };
              cellContexts.set(resolvedCell.id, { style: styleFormatting, width, properties: record({ cell: cellProps, table_style: styleFormatting }), tableContext });
            }
          }
        } else noteUnsupported("table_structure_unresolved", "Core did not resolve this table structure. Declared XML remains queryable.", object.object_id);
        context.tableDepth++;
      } else if (node.namespaceUri === W && node.localName === "sectPr" && context.storyContent &&
          (partName !== mainDocumentPart.name || sectionBinding?.boundaryNode?.id === node.id)) {
        object = makeObject(partName, node, "section", "unknown");
        object.properties = record({ section: parseSectionProperties(node) });
        object.declared = record({ node: nodesById.get(`${partName}\0${node.id}`) });
      } else if (STORY_NAMES.has(node.localName) && node.namespaceUri === W) {
        object = makeObject(partName, node, "story", context.story);
        object.role_basis = [{ source: "story", value: node.localName, certainty: "explicit" }];
      } else if (context.storyContent && ((node.namespaceUri !== W) || STRUCTURAL_NAMES.has(node.localName))) {
        object = makeObject(partName, node, node.namespaceUri === W ? node.localName : "unsupported_node", context.story);
        object.properties = cell?.properties ?? rowProperties.get(node.id)?.properties ?? {};
        object.declared = record({ namespace_uri: node.namespaceUri, local_name: node.localName, attributes: node.attributes, namespace_bindings: node.namespaceBindings });
        if (node.namespaceUri !== W || ["drawing", "pict", "object"].includes(node.localName)) noteUnsupported("structural_only", "Structural facts are retained. This adapter does not compute drawing, equation, or extension rendering.", object.object_id);
      }
      if (object) {
        if (context.tableContext) object.table_context = { ...context.tableContext, conditions: [...context.tableContext.conditions] };
        if (partName === mainDocumentPart.name && sectionBinding) bindToSection(object, sectionBinding);
        objects.push(object);
      }
      for (const nested of node.children) walk(nested, context);
    };
    const geometry = geometryOfSection(defaultSection);
    walk(part.root, { story: "unknown", section: defaultSection, width: geometry.width - geometry.margin.left - geometry.margin.right, inCell: false, tableDepth: 0, storyContent: rootIsStory });
  }
  refineBodyRoles(objects, pkg.mainDocumentPart);
  if (sectionEnumeration.truncated) unsupported.push({ code: "section_limit", detail: "Core section enumeration reached its documented bound.", object_ids: [] });
  for (const binding of sectionBindings) {
    if (binding.boundaryNode || objects.some((object) => object.kind === "section" && object.region?.section_object_id === binding.objectId)) continue;
    const object: DocxFormatObject = {
      object_id: binding.objectId,
      part: mainDocumentPart.name,
      path: [],
      kind: "section",
      role: "unknown",
      role_basis: [],
      properties: record({ section: binding.properties }),
      declared: {},
      evidence: { implicit: true },
    };
    bindToSection(object, binding);
    objects.push(object);
  }
  inferSectionRegions(objects);
  const parts = await Promise.all(Array.from(pkg.partBytes, async ([name, partBytes]) => {
    const parsed = trees.get(name);
    const type = resolveContentTypeOf(pkg, name);
    const xml = !!parsed || name.endsWith(".xml") || name.endsWith(".rels") || !!type?.includes("xml");
    return { name, content_type: type, byte_length: partBytes.byteLength, sha256: await sha256(partBytes), xml, status: parsed ? "parsed" as const : xml ? "unparsed" as const : "binary" as const, node_count: nodes.filter((entry) => entry.part === name).length };
  }));
  const snapshot: DocxFormatSnapshotV1 = {
    method_version: METHOD_VERSION, schema_version: 1, source_sha256: sourceSha256,
    engine: { name: "@docx-editor.dev/core", version: corePackage.version }, parts, style_definitions: styleSnapshots, objects,
    capabilities: { package_entries: "all", raw_part_bytes: true, xml_tree_query: true, relationship_query: true, effective_paragraphs: true, effective_runs: true, effective_sections: true, effective_tables: "semantic_structure", role_assignment: "evidence_with_uncertainty", rendered_pagination: false, journal_compliance: false, path_addressing: "canonical_tree_child_indices" },
    unsupported,
  };
  const query = (request: DocxFormatQueryRequest): DocxFormatQueryResult => {
    const bound = { schema_version: 1 as const, source_sha256: sourceSha256 };
    if (request.kind === "part") {
      const partBytes = pkg.partBytes.get(request.part);
      if (!partBytes) throw new Error(`Unknown DOCX part: ${request.part}`);
      if (request.format === "bytes") return { ...bound, kind: "part", part: request.part, format: "bytes", data: new Uint8Array(partBytes) };
      if (request.format === "text") return { ...bound, kind: "part", part: request.part, format: "text", data: new TextDecoder().decode(partBytes) };
      const part = trees.get(request.part);
      if (!part) throw new Error(`DOCX part has no parsed XML tree: ${request.part}`);
      return { ...bound, kind: "part", part: request.part, format: "tree", data: clean(part.root) };
    }
    if (request.kind === "relationships") {
      return { ...bound, kind: "relationships", relationships: Array.from(pkg.relationships).filter(([part]) => !request.part || part === request.part).flatMap(([, relationships]) => relationships.map(record)) };
    }
    if ("path" in request) throw new Error("A legacy path cannot locate a DOCX node. Re-read the part and use node_address.");
    const address = request.node_address;
    if (address !== undefined) {
      if (request.part !== undefined) throw new Error("node_address cannot be combined with part.");
      if (!address || address.version !== NODE_ADDRESS_VERSION) throw new Error("Unsupported DOCX node_address version.");
      if (address.source_sha256 !== sourceSha256) throw new Error("Node address was recorded for different DOCX bytes. Read the requested version again.");
      if (typeof address.part !== "string" || !address.part || !Array.isArray(address.path) || address.path[0] !== 0 ||
          address.path.some((index) => !Number.isSafeInteger(index) || index < 0)) {
        throw new Error("A DOCX node_address needs a part and a path of non-negative integers starting at 0.");
      }
    }
    const part = address?.part ?? request.part;
    const requestedAttribute = request.attribute;
    const matches = nodes.filter((entry) =>
      (!part || entry.part === part) &&
      (!address || entry.node_address?.path.length === address.path.length && address.path.every((index, position) => entry.node_address?.path[position] === index)) &&
      (!request.namespace_uri || entry.node.namespaceUri === request.namespace_uri) &&
      (!request.local_name || entry.node.localName === request.local_name) &&
      (!requestedAttribute || entry.node.attributes.some((attribute) => attribute.localName === requestedAttribute.local_name &&
        (!requestedAttribute.namespace_uri || attribute.namespaceUri === requestedAttribute.namespace_uri) &&
        (requestedAttribute.value === undefined || attribute.value === requestedAttribute.value))),
    );
    if (address && matches.length !== 1) throw new Error("Node address did not match one element in this DOCX format view. Read the original package for its physical XML.");
    const offset = Math.max(0, Math.trunc(request.offset ?? 0));
    const limit = Math.max(1, Math.min(1000, Math.trunc(request.limit ?? 100)));
    return { ...bound, kind: "nodes", nodes: matches.slice(offset, offset + limit).map(({ node, ...locator }) => ({ ...locator, path: [...locator.path], node: record(node) })), total: matches.length, next_offset: offset + limit < matches.length ? offset + limit : null };
  };
  let exportedFields: DocxExportField[] | undefined;
  const storyFields = () => {
    if (exportedFields) return exportedFields;
    const bookmarks = new Map<string, { status: "present" | "ambiguous"; part: string; bookmark: BookmarkRecord }>();
    for (const part of storyParts) {
      for (const bookmark of listBookmarks(part)) {
        const key = bookmarkNameKey(bookmark.name);
        bookmarks.set(key, {
          status: bookmarks.has(key) || bookmark.copies > 1 ? "ambiguous" : "present",
          part: part.name,
          bookmark,
        });
      }
    }
    exportedFields = storyParts.flatMap((part) => readDocxStoryFields(part.root).fields.map((field): DocxExportField => {
      const owner = field.firstParagraph;
      const fieldAddress = sourceOf(part.name, field.begin);
      const span = owner && field.paragraphCount === 1 ? paragraphOffsetIndex(owner).spanOf(field.begin) : null;
      const reference = /^\s*(REF|PAGEREF|NOTEREF)\s+(?:"([^"]+)"|([^\s"\\]+))/i.exec(field.instruction);
      const target = reference?.[2] ?? reference?.[3];
      let bookmark: DocxExportField["bookmark"];
      if (target && target.length <= 256) {
        const link = bookmarks.get(bookmarkNameKey(target));
        if (!link || link.status === "ambiguous") bookmark = { name: target, status: link?.status ?? "missing" };
        else {
          const targetKey = `${link.part}\0${link.bookmark.start.paragraphId}`;
          const paragraph = paragraphsByNode.get(targetKey);
          const item = listMarkers.get(targetKey);
          const ref = reference?.[1].toUpperCase() === "REF" ? parseRefInstruction(field.instruction) : null;
          const sameParagraph = link.bookmark.start.paragraphId === link.bookmark.end.paragraphId;
          const supportedMarker = sameParagraph && ref?.numberSwitch && item?.numFmt === "decimal" && item.ilvl === 0 &&
            /^(?:\[\d+\]|\d+\.?)$/.test(item.markerText);
          const ownerKey = owner && `${part.name}\0${owner.id}`;
          const rawOwner = ownerKey ? nodesById.get(ownerKey) : undefined;
          const expectedText = field.plainTextCache && ref?.bookmark === target &&
            reference?.[0] === field.instruction && rawOwner && !branchDependentParagraphs.has(rawOwner)
            ? readPlainBookmarkText(nodesById.get(targetKey), link.bookmark) : undefined;
          bookmark = {
            name: target,
            status: "present",
            ...(paragraph ? { paragraph: {
              object_id: paragraph.object_id, part: paragraph.part, path: paragraph.path, node_address: paragraph.node_address,
            } } : {}),
            ...(supportedMarker ? { expected_number: item.markerText.replace(/\.$/, "") } : {}),
            ...(expectedText !== undefined ? { expected_text: expectedText } : {}),
          };
        }
      }
      return {
        part: fieldAddress.part, path: fieldAddress.path, node_address: fieldAddress.node_address,
        ...(owner ? { paragraph_object_id: idOf(part.name, owner) } : {}),
        ...(span && span.start < span.end ? { model_offset: span.start } : {}),
        ...(field.end ? { end: sourceOf(part.name, field.end) } : {}),
        paragraph_count: field.paragraphCount, simple: field.simple, instruction: field.instruction,
        cached_result: field.cachedResult, bookmark,
      };
    }));
    return exportedFields;
  };
  return { snapshot, documentPart: rawMainDocumentPart, stylesRoot: styleRoot, query, addressableParagraphIds, embeddedGaps, storyFields };
}
