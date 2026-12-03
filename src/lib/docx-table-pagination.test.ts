import { readOoxmlPackage, writeOoxmlPackage } from "@docx-editor.dev/core/store";
import { strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { openDocxFormatFacts } from "./docx-format";
import type { DocxRenderTable } from "./docx-render";
import {
  applyDocxTablePagination,
  planRenderedDocxHeaderRepairs,
  planRenderedDocxRowRepairs,
  verifyDocxTablePagination,
} from "./docx-table-pagination";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

function docx(
  body: string,
  styles?: string,
  section = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>',
): Uint8Array {
  const parts: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      (styles ? '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' : "") +
      "</Types>",
    ),
    "_rels/.rels": strToU8(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="doc" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/document.xml": strToU8(
      `<w:document xmlns:w="${W}"><w:body>${body}${section}</w:body></w:document>`,
    ),
  };
  if (styles) {
    parts["word/_rels/document.xml.rels"] = strToU8(
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
    );
    parts["word/styles.xml"] = strToU8(`<w:styles xmlns:w="${W}">${styles}</w:styles>`);
  }
  return zipSync(parts);
}

const textCell = (text: string, properties = "") =>
  `<w:tc>${properties ? `<w:tcPr>${properties}</w:tcPr>` : ""}<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
const row = (text: string, properties = "", cell = textCell("42")) =>
  `<w:tr>${properties ? `<w:trPr>${properties}</w:trPr>` : ""}${textCell(text)}${cell}</w:tr>`;
const table = (rows: string, styleId?: string, properties = "") =>
  `<w:tbl><w:tblPr>${styleId ? `<w:tblStyle w:val="${styleId}"/>` : ""}${properties}</w:tblPr>` +
  `<w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>${rows}</w:tbl>`;
const firstRowLook = '<w:tblLook w:firstRow="1"/>';
const caption = "<w:p><w:r><w:t>Table 2: Response and explanatory variables</w:t></w:r></w:p>";
const headerRow = row("Variables", "", textCell("Data type"));
const bodyRows = row("School location", "", textCell("Categorical")) + row("Class size", "", textCell("Numeric"));
const templateHeader = { object_id: "template-header", location: "Variables" };
const template = [{ column_count: 2, rows: [templateHeader] }];
const missingHeader = {
  row_count: 1, continuation_pages: [12], verified_pages: [], missing_pages: [12], repairable: true,
} satisfies NonNullable<DocxRenderTable["header"]>;
const continuedTable = {
  part: "/word/document.xml", path: [0, 0, 1], table: 1, row_count: 3, pages: [11, 12],
} satisfies DocxRenderTable;

describe("DOCX table pagination", () => {
  it("resolves a measured multipart equation row without rewriting an opted-out or merged row", async () => {
    const equation = '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x</m:t></m:r></m:oMath>';
    const compound = `<w:tc><w:p>${equation}</w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:tc>`;
    const merged = '<w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p/></w:tc>';
    const facts = await openDocxFormatFacts(docx(table(
      row("Heading", "<w:tblHeader/>") + row("Measured", "", compound) +
      row("Opted out", '<w:cantSplit w:val="0"/>', compound) + row("Merged", "", merged) +
      row("Merge continuation", "", merged.replace(' w:val="restart"', "")),
    )));
    const rows = facts.snapshot.objects.filter((item) => item.kind === "tr");
    const targets = rows.map((item, index) => ({ part: item.part, path: item.node_address!.path, table: 1, row: index + 1 }));

    expect(planRenderedDocxRowRepairs(facts, [...targets, { ...targets[1], table: 2 }])).toMatchObject([
      { target: targets[1], change: { flag: "cantSplit", row: 2, tableNumber: 1, basis: "rendered_split" } },
    ]);
  });

  it("honors split constraints inherited through named and default table styles", async () => {
    const facts = await openDocxFormatFacts(docx(
      table(row("Named header") + row("Named body"), "HeaderRows") +
      table(row("Default header") + row("Default body"), "MissingStyle"),
      '<w:docDefaults/><w:style w:type="paragraph" w:styleId="Body"/>' +
      '<w:style w:type="table" w:styleId="Base" w:default="1"><w:trPr><w:cantSplit/></w:trPr></w:style>' +
      '<w:style w:type="table" w:styleId="HeaderRows"><w:basedOn w:val="Base"/><w:tblStylePr w:type="firstRow">' +
      '<w:trPr><w:tblHeader/></w:trPr></w:tblStylePr></w:style>',
    ));

    const rows = facts.snapshot.objects.filter((item) => item.kind === "tr");
    const targets = [rows[1], rows[3]].map(({ part, path }, index) => ({
      part, path, table: index + 1, row: 2,
    }));
    expect(planRenderedDocxRowRepairs(facts, targets)).toEqual([]);
  });

  it("leaves fixed-height, hidden, and exceptional rows on their authored pagination", async () => {
    const twoParagraphs = `<w:tc><w:p><w:r><w:t>One</w:t></w:r></w:p><w:p><w:r><w:t>Two</w:t></w:r></w:p></w:tc>`;
    const facts = await openDocxFormatFacts(docx(table(
      row("Heading", "<w:tblHeader/>") +
      row("Short", '<w:trHeight w:val="320" w:hRule="atLeast"/>') +
      row("Exact", '<w:trHeight w:val="4000" w:hRule="exact"/>') +
      row("Hidden", "<w:hidden/>") +
      row("Compound", "", twoParagraphs) +
      `<w:tr><w:tblPrEx><w:tblBorders/></w:tblPrEx>${textCell("Properties")}${textCell("42")}</w:tr>`,
    )));

    const targets = facts.snapshot.objects.filter((item) => item.kind === "tr").map(({ part, path }, index) => ({
      part, path, table: 1, row: index + 1,
    }));
    expect(planRenderedDocxRowRepairs(facts, targets).map(({ change }) => change.row)).toEqual([2, 5]);
  });

  it("adds one repeat-header flag for a located continuation and confirms it after saving", async () => {
    const bytes = docx(caption + table(headerRow + bodyRows, undefined, firstRowLook));
    const facts = await openDocxFormatFacts(bytes);
    const target = { ...continuedTable, header: missingHeader };
    const repairs = planRenderedDocxHeaderRepairs(facts, [target], template);
    expect(repairs).toMatchObject([{
      target,
      change: {
        flag: "tblHeader", property: "row.isHeader", row: 1, tableNumber: 1,
        basis: "rendered_header", templateRow: templateHeader,
      },
    }]);
    const [{ change }] = repairs;
    const opened = readOoxmlPackage(bytes);
    if (!opened.ok) throw new Error(`The synthetic DOCX did not open: ${opened.reason}`);
    const part = opened.package.parts.get(facts.documentPart.name);
    if (!part) throw new Error("Expected the document part.");
    const savedBytes = writeOoxmlPackage({
      ...opened.package,
      parts: new Map(opened.package.parts).set(part.name, applyDocxTablePagination(part, [change])),
    });
    const saved = await openDocxFormatFacts(savedBytes);
    const savedXml = new TextDecoder().decode(unzipSync(savedBytes)["word/document.xml"]);
    expect(savedXml.match(/<w:tblHeader\/>/g)).toEqual(["<w:tblHeader/>"]);
    expect(verifyDocxTablePagination(saved, [change])).toMatchObject([
      { confirmed: true, actual: true, text: "Variables" },
    ]);
    expect(planRenderedDocxHeaderRepairs(saved, [target], template)).toEqual([]);
  });

  it("requires a unique missing-header observation for the same table", async () => {
    const facts = await openDocxFormatFacts(docx(caption + table(headerRow + bodyRows, undefined, firstRowLook)));
    const ambiguous = { ...missingHeader, missing_pages: [], repairable: false };
    const alreadyRepeated = { ...ambiguous, verified_pages: [12] };
    const targets: DocxRenderTable[] = [
      { ...continuedTable, pages: [11] },
      { ...continuedTable, header: ambiguous },
      { ...continuedTable, header: alreadyRepeated },
      { ...continuedTable, path: [0, 0, 0], header: missingHeader },
    ];
    expect(planRenderedDocxHeaderRepairs(facts, [], template)).toEqual([]);
    expect(planRenderedDocxHeaderRepairs(facts, targets, template)).toEqual([]);
  });

  it("preserves a repeat header explicitly disabled in the manuscript", async () => {
    const disabled = row("Variables", '<w:tblHeader w:val="0"/>', textCell("Data type"));
    const facts = await openDocxFormatFacts(docx(caption + table(disabled + bodyRows, undefined, firstRowLook)));
    expect(planRenderedDocxHeaderRepairs(facts, [{ ...continuedTable, header: missingHeader }], template)).toEqual([]);
  });

  it.each([
    [
      "vertical merges",
      row("Variables", "", textCell("Data type", '<w:vMerge w:val="restart"/>')) +
        row("School location", "", textCell("", "<w:vMerge/>")) + row("Class size", "", textCell("Numeric")),
    ],
    [
      "horizontal merges",
      `<w:tr>${textCell("Variables and data types", '<w:hMerge w:val="restart"/>')}${textCell("", "<w:hMerge/>")}</w:tr>` +
        bodyRows,
    ],
    ["spanning cells", `<w:tr>${textCell("Variables and data types", '<w:gridSpan w:val="2"/>')}</w:tr>` + bodyRows],
    [
      "compound cells",
      row("Variables", "", "<w:tc><w:p><w:r><w:t>Data</w:t></w:r></w:p><w:p><w:r><w:t>type</w:t></w:r></w:p></w:tc>") +
        bodyRows,
    ],
  ])("excludes a leading row containing %s from header repair", async (_, rows) => {
    const facts = await openDocxFormatFacts(docx(caption + table(rows, undefined, firstRowLook)));
    expect(planRenderedDocxHeaderRepairs(facts, [{ ...continuedTable, header: missingHeader }], template)).toEqual([]);
  });

  it("does not add a keep-together flag to an unmeasured body row", async () => {
    const spaced = `<w:tc><w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/>` +
      '<w:rPr><w:sz w:val="40"/></w:rPr></w:pPr><w:r><w:rPr><w:sz w:val="40"/></w:rPr>' +
      "<w:t>Spaced</w:t></w:r></w:p></w:tc>";
    const facts = await openDocxFormatFacts(docx(table(
      row("Heading", "<w:tblHeader/>") + row("Spaced", "", spaced),
    )));

    expect(planRenderedDocxRowRepairs(facts, [])).toEqual([]);
  });

  it("does not add body-row pagination to single-row or all-header tables", async () => {
    const [single, headers] = await Promise.all([
      openDocxFormatFacts(docx(table(row("Only")))),
      openDocxFormatFacts(docx(table(
        row("Header one", "<w:tblHeader/>") + row("Header two", "<w:tblHeader/>"),
      ))),
    ]);

    for (const facts of [single, headers]) {
      const targets = facts.snapshot.objects.filter((item) => item.kind === "tr").map(({ part, path }, index) => ({
        part, path, table: 1, row: index + 1,
      }));
      expect(planRenderedDocxRowRepairs(facts, targets)).toEqual([]);
    }
  });

  it("keeps table-property exclusions in schema order and verifies only rows present in the saved snapshot", async () => {
    const bytes = docx(table(
      `<w:tr><w:tblPrEx><w:tblBorders/></w:tblPrEx>${textCell("Properties")}${textCell("42")}</w:tr>` +
      row("Header", "<w:tblHeader/>") +
      row("Plain") +
      row("Retained", '<w:jc w:val="center"/>'),
    ));
    const facts = await openDocxFormatFacts(bytes);
    const rows = facts.snapshot.objects.filter(
      ({ kind, table_context }) => kind === "tr" && table_context?.table_object_id,
    );
    const changes = rows.map((rowObject, index) => ({
      flag: index === 3 ? "tblHeader" as const : "cantSplit" as const,
      property: index === 3 ? "row.isHeader" as const : "row.cantSplit" as const,
      rowId: rowObject.object_id,
      row: index + 1,
      tableNumber: 1,
    }));
    const firstChange = changes[0];
    if (!firstChange) throw new Error("Expected the first pagination change.");
    const opened = readOoxmlPackage(bytes);
    if (!opened.ok) throw new Error(`The synthetic DOCX did not open: ${opened.reason}`);
    const part = opened.package.parts.get(facts.documentPart.name);
    if (!part) throw new Error("Expected the document part.");

    const applied = applyDocxTablePagination(part, changes);
    const savedBytes = writeOoxmlPackage({
      ...opened.package,
      parts: new Map(opened.package.parts).set(part.name, applied),
    });
    const saved = await openDocxFormatFacts(savedBytes);
    const savedXml = new TextDecoder().decode(unzipSync(savedBytes)["word/document.xml"]);

    expect(savedXml).toMatch(
      /<w:tr><w:tblPrEx><w:tblBorders\/><\/w:tblPrEx><w:trPr><w:cantSplit\/><\/w:trPr><w:tc>/,
    );
    expect(savedXml).toMatch(/<w:trPr><w:cantSplit\/><w:tblHeader\/><\/w:trPr>/);
    expect(savedXml).toMatch(/<w:tr><w:trPr><w:cantSplit\/><\/w:trPr><w:tc>/);
    expect(savedXml).toMatch(/<w:tblHeader\/><w:jc w:val="center"\/>/);
    expect(verifyDocxTablePagination(saved, changes)).toMatchObject([
      { confirmed: true, actual: true, text: "Properties" },
      { confirmed: true, actual: true, text: "Header" },
      { confirmed: true, actual: true, text: "Plain" },
      { confirmed: true, actual: true, text: "Retained" },
    ]);
    expect(verifyDocxTablePagination(saved, [{ ...firstChange, tableNumber: 99 }])).toMatchObject([
      { confirmed: false, id: "table-99-row-1" },
    ]);
    expect(() => applyDocxTablePagination(applied, changes)).toThrow(
      "The planned DOCX table row no longer matches.",
    );
    expect(() => applyDocxTablePagination(part, [{ ...firstChange, rowId: "missing" }])).toThrow(
      "The planned DOCX table row is missing from the edit tree.",
    );
  });
});
