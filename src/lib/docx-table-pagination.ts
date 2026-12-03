import {
  createNodeIdAllocator, WML_NAMESPACE_URI, type OoxmlElement, type OoxmlGenericElementNode,
  type OoxmlNode, type OoxmlPart,
} from "@docx-editor.dev/core/store";
import type { DocxFormatFacts, DocxFormatJson } from "./docx-format-types";
import type { DocxRenderRow, DocxRenderTable } from "./docx-render";

export interface DocxTableHeaderTemplate {
  column_count: number;
  rows: readonly { object_id: string; location: string }[];
}

const flags = { cantSplit: "row.cantSplit", tblHeader: "row.isHeader" } as const;
type RowFlag = keyof typeof flags;

export interface DocxTablePaginationChange {
  flag: RowFlag;
  property: typeof flags[RowFlag];
  rowId: string;
  row: number;
  tableNumber: number;
  templateRow?: DocxTableHeaderTemplate["rows"][number];
  basis?: "rendered_split" | "rendered_header";
}

const isWord = <Name extends string>(node: OoxmlNode | undefined, name: Name): node is OoxmlElement & { localName: Name } =>
  !!node && node.kind !== "textValue" && node.namespaceUri === WML_NAMESPACE_URI && node.localName === name;
function child(node: OoxmlElement | undefined, name: string): OoxmlElement | undefined {
  for (const entry of node?.children ?? []) if (isWord(entry, name)) return entry;
}
const attribute = (node: OoxmlElement | undefined, name: string) =>
  node?.attributes.find((entry) => entry.namespaceUri === WML_NAMESPACE_URI && entry.localName === name)?.value;
const fields = (value: DocxFormatJson | undefined) =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
const MATH_NAMESPACE_URI = "http://schemas.openxmlformats.org/officeDocument/2006/math";

function elementAt(root: OoxmlElement, path: readonly number[]) {
  let element = root;
  for (const index of path.slice(1)) {
    const node = element.children[index];
    if (!node || node.kind === "textValue") return;
    element = node;
  }
  return element;
}

function tableStyleFlags(styles: OoxmlElement | null) {
  const byId = new Map<string, OoxmlElement>();
  let defaultId: string | undefined;
  for (const node of styles?.children ?? []) {
    if (!isWord(node, "style") || attribute(node, "type") !== "table") continue;
    const id = attribute(node, "styleId");
    if (!id) continue;
    byId.set(id, node);
    if (["1", "true", "on"].includes(attribute(node, "default") ?? "")) defaultId = id;
  }
  return (table: OoxmlElement) => {
    const result = new Set<RowFlag>();
    const seen = new Set<string>();
    const namedId = attribute(child(child(table, "tblPr"), "tblStyle"), "val");
    let id = namedId && byId.has(namedId) ? namedId : defaultId;
    while (id && !seen.has(id)) {
      seen.add(id);
      const style = byId.get(id);
      for (const container of style?.children ?? []) {
        const properties = isWord(container, "trPr") ? container :
          isWord(container, "tblStylePr") ? child(container, "trPr") : undefined;
        for (const flag of ["cantSplit", "tblHeader"] as const) {
          if (child(properties, flag)) result.add(flag);
        }
      }
      id = attribute(child(style, "basedOn"), "val");
    }
    return result;
  };
}

function editableRow(row: OoxmlElement, properties: ReturnType<typeof fields>) {
  const direct = child(row, "trPr");
  return !properties?.revisionKind && !child(direct, "trPrChange") &&
    !direct?.children.some((entry) => entry.kind !== "textValue" && entry.localName === "AlternateContent");
}

export function planRenderedDocxHeaderRepairs(
  facts: DocxFormatFacts,
  targets: readonly DocxRenderTable[],
  templates: readonly DocxTableHeaderTemplate[] = [],
) {
  if (!targets.length) return [];
  const { root, name } = facts.documentPart;
  const { objects, source_sha256: source } = facts.snapshot;
  const tables = objects.filter(({ kind }) => kind === "table");
  const objectsById = new Map(objects.map((object) => [object.object_id, object]));
  const styleFlags = tableStyleFlags(facts.stylesRoot);
  const templatesByWidth = new Map(templates.map((template) => [template.column_count, template.rows]));
  const changes = new Map<string, { target: DocxRenderTable; change: DocxTablePaginationChange }>();
  for (const target of targets) {
    const table = tables[target.table - 1];
    const header = target.header;
    if (!header?.repairable || header.row_count !== 1 || !header.continuation_pages.length ||
      target.part !== name || !table || table.part !== name || table.path.length !== 3 ||
      table.path.join(".") !== target.path.join(".") || table.evidence.top_level_body !== true) continue;
    const tableNode = elementAt(root, table.path);
    const layout = fields(table.properties.table);
    const widths = layout?.columnWidthsPt;
    if (!isWord(tableNode, "tbl") || layout?.float || !Array.isArray(widths) || widths.length < 2 ||
      styleFlags(tableNode).has("tblHeader") || tableNode.children.some((node) => node.kind !== "textValue" &&
        !isWord(node, "tblPr") && !isWord(node, "tblGrid") && !isWord(node, "tr"))) continue;
    const rows = tableNode.children.flatMap((node, at) => isWord(node, "tr") ? [{ node, at }] : []);
    if (rows.length < 2 || rows.length !== target.row_count || rows.some(({ node }) => child(child(node, "trPr"), "tblHeader"))) continue;
    const { node: first, at } = rows[0];
    const rowPath = [...table.path, at].join(".");
    const row = objectsById.get(`${name}#${rowPath}`);
    const context = row?.table_context;
    const properties = fields(row?.properties.row);
    const direct = child(first, "trPr");
    if (!row?.node_address || row.node_address.source_sha256 !== source || context?.row_index !== 0 ||
      context.table_object_id !== table.object_id || !context.conditions.includes("firstRow") || properties?.isHeader !== false ||
      !editableRow(first, properties) || child(first, "tblPrEx") || child(direct, "hidden") ||
      first.children.some((node) => node.kind !== "textValue" && !isWord(node, "trPr") && !isWord(node, "tc"))) continue;
    const cells = first.children.flatMap((node) => isWord(node, "tc") ? [node] : []);
    if (cells.length !== widths.length || cells.some((cell) => {
      const cellProperties = child(cell, "tcPr");
      const paragraphs = cell.children.flatMap((node) => isWord(node, "p") ? [node] : []);
      return child(cellProperties, "vMerge") || child(cellProperties, "hMerge") ||
        (attribute(child(cellProperties, "gridSpan"), "val") ?? "1") !== "1" ||
        paragraphs.length !== 1 || cell.children.some((node) => node.kind !== "textValue" &&
        !isWord(node, "tcPr") && !isWord(node, "p")) || paragraphs[0].children.some((node) =>
        node.kind !== "textValue" && !isWord(node, "pPr") && !(isWord(node, "r") &&
          node.children.every((leaf) => isWord(leaf, "rPr") || isWord(leaf, "t"))));
    })) continue;
    const template = templatesByWidth.get(widths.length);
    if (template && template.length !== 1) continue;
    changes.set(first.id, { target, change: {
      rowId: first.id, row: 1, tableNumber: target.table, flag: "tblHeader", property: flags.tblHeader,
      basis: "rendered_header", ...(template ? { templateRow: template[0] } : {}),
    } });
  }
  return [...changes.values()];
}

export function planRenderedDocxRowRepairs(facts: DocxFormatFacts, targets: readonly DocxRenderRow[]) {
  if (!targets.length) return [];
  const { root, name } = facts.documentPart;
  const { objects, source_sha256: source } = facts.snapshot;
  const byId = new Map(objects.map((object) => [object.object_id, object]));
  const tables = objects.filter(({ kind }) => kind === "table");
  const rows = new Map(objects.flatMap((object) => {
    const address = object.node_address;
    return object.kind === "tr" && address?.part === name && address.source_sha256 === source
      ? [[address.path.join("."), object] as const] : [];
  }));
  const authorFlags = tableStyleFlags(facts.stylesRoot);
  const changes = new Map<string, { target: DocxRenderRow; change: DocxTablePaginationChange }>();
  const simpleMath = (node: OoxmlNode): boolean => node.kind !== "textValue" && node.namespaceUri === MATH_NAMESPACE_URI &&
    (node.localName === "oMath" || node.localName === "oMathPara");
  for (const target of targets) {
    if (target.part !== name || target.row < 2) continue;
    const row = rows.get(target.path.join("."));
    const context = row?.table_context;
    const table = tables[target.table - 1];
    if (!row || !context || !table || table.part !== name || table.path.length !== 3 || table.evidence.top_level_body !== true ||
      context.table_object_id !== table.object_id || context.row_index !== target.row - 1 ||
      context.conditions.includes("firstRow") || !table.region) continue;
    const layout = fields(table.properties.table);
    const widths = layout?.columnWidthsPt;
    const tbl = elementAt(root, table.path);
    const tr = elementAt(root, row.path);
    const properties = fields(row.properties.row);
    const direct = child(tr, "trPr");
    if (!isWord(tbl, "tbl") || !isWord(tr, "tr") || layout?.float || !Array.isArray(widths) || widths.length < 2 ||
      properties?.isHeader !== false || properties.cantSplit !== false || fields(properties.height)?.rule === "exact" ||
      !editableRow(tr, properties) || child(direct, "cantSplit") || child(direct, "tblHeader") || child(direct, "hidden") ||
      child(tr, "tblPrEx") || authorFlags(tbl).has("cantSplit") ||
      tbl.children.some((node) => node.kind !== "textValue" && !isWord(node, "tblPr") && !isWord(node, "tblGrid") && !isWord(node, "tr"))) continue;
    const directRows = tbl.children.filter((node) => isWord(node, "tr"));
    if (directRows.length !== context.row_count || directRows[context.row_index] !== tr) continue;
    const cells = tr.children.flatMap((node, at) => isWord(node, "tc") ? [{ node, at }] : []);
    if (cells.length !== widths.length || tr.children.some((node) => node.kind !== "textValue" && !isWord(node, "trPr") && !isWord(node, "tc"))) continue;
    const rowContentSupported = cells.every(({ node, at }) => {
      const cell = fields(byId.get(`${row.object_id}.${at}`)?.properties.cell);
      if (cell?.gridSpan !== 1 || cell.vMergeContinue || cell.headsVerticalMerge || cell.textDirection !== "horizontal" ||
        child(child(node, "tcPr"), "hMerge")) return false;
      return node.children.every((paragraph, index) => {
        if (paragraph.kind === "textValue" || isWord(paragraph, "tcPr")) return true;
        if (!isWord(paragraph, "p")) return false;
        const format = fields(byId.get(`${row.object_id}.${at}.${index}`)?.properties.paragraph);
        return !!format && !format.framePresent && !format.pageBreakBefore && !format.listItem &&
          paragraph.children.every((entry) => entry.kind === "textValue" || isWord(entry, "pPr") || simpleMath(entry) ||
            (isWord(entry, "r") && entry.children.every((leaf) => isWord(leaf, "rPr") || isWord(leaf, "t"))));
      });
    });
    if (rowContentSupported) changes.set(tr.id, { target, change: {
      rowId: tr.id, row: target.row, tableNumber: target.table, flag: "cantSplit", property: flags.cantSplit, basis: "rendered_split",
    } });
  }
  return [...changes.values()];
}

const rowPropertiesOrder = ["cnfStyle", "divId", "gridBefore", "gridAfter", "wBefore", "wAfter", "cantSplit", "trHeight",
  "tblHeader", "tblCellSpacing", "jc", "hidden", "ins", "del", "trPrChange"];

export function applyDocxTablePagination(part: OoxmlPart, changes: readonly DocxTablePaginationChange[]): OoxmlPart {
  const requested = new Map(changes.map((change) => [change.rowId, change]));
  const mint = createNodeIdAllocator(part);
  const element = (localName: string, children: readonly OoxmlNode[] = []): OoxmlGenericElementNode =>
    ({ id: mint(), kind: "generic", namespaceUri: WML_NAMESPACE_URI, localName, prefix: "w", children, attributes: [], namespaceBindings: [] });
  const rewrite = (node: OoxmlElement): OoxmlElement => {
    const change = requested.get(node.id);
    if (change) {
      const direct = child(node, "trPr");
      if (!isWord(node, "tr") || child(direct, change.flag)) throw new Error("The planned DOCX table row no longer matches.");
      requested.delete(node.id);
      const properties = [...(direct?.children ?? [])];
      const rank = rowPropertiesOrder.indexOf(change.flag);
      const next = properties.findIndex((entry) => entry.kind !== "textValue" && entry.namespaceUri === WML_NAMESPACE_URI &&
        rowPropertiesOrder.indexOf(entry.localName) > rank);
      properties.splice(next < 0 ? properties.length : next, 0, element(change.flag));
      const children = direct ? node.children.map((entry) => entry === direct ? { ...direct, children: properties } : entry)
        : [...node.children.slice(0, isWord(node.children[0], "tblPrEx") ? 1 : 0), element("trPr", properties),
          ...node.children.slice(isWord(node.children[0], "tblPrEx") ? 1 : 0)];
      return { ...node, children } as OoxmlElement;
    }
    const children = node.children.map((entry) => entry.kind === "textValue" ? entry : rewrite(entry));
    return children.some((entry, index) => entry !== node.children[index]) ? { ...node, children } as OoxmlElement : node;
  };
  const root = rewrite(part.root);
  if (requested.size) throw new Error("The planned DOCX table row is missing from the edit tree.");
  return { ...part, root };
}

export function verifyDocxTablePagination(facts: DocxFormatFacts, changes: readonly DocxTablePaginationChange[]) {
  const { root, name } = facts.documentPart;
  const tables = facts.snapshot.objects.filter(({ kind }) => kind === "table");
  const rows = new Map<string, (typeof facts.snapshot.objects)[number]>();
  const anchors = new Map<string, (typeof facts.snapshot.objects)[number]>();
  const key = (tableId: string, index: number) => `${tableId}\0${index}`;
  for (const object of facts.snapshot.objects) {
    const context = object.table_context;
    if (object.part !== name || !context) continue;
    const rowKey = key(context.table_object_id, context.row_index);
    if (object.kind === "tr") rows.set(rowKey, object);
    if (object.kind === "paragraph" && object.text?.trim() && !anchors.has(rowKey)) anchors.set(rowKey, object);
  }
  return changes.map((change) => {
    const table = tables[change.tableNumber - 1];
    const rowKey = table?.part === name ? key(table.object_id, change.row - 1) : "";
    const object = rows.get(rowKey);
    const row = object && elementAt(root, object.path);
    const direct = child(child(row, "trPr"), change.flag);
    const property = change.flag === "tblHeader" ? "isHeader" : "cantSplit";
    const value = isWord(row, "tr") ? fields(object?.properties.row)?.[property] : undefined;
    const actual = typeof value === "boolean" ? value : undefined;
    const confirmed = actual === true && !!direct;
    const anchor = anchors.get(rowKey);
    return { change, id: object?.object_id ?? `table-${change.tableNumber}-row-${change.row}`, confirmed, actual, text: anchor?.text?.trim().slice(0, 80),
      paraId: anchor && facts.addressableParagraphIds.get(anchor.object_id) };
  });
}
