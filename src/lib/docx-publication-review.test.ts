import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { expect, it } from "vitest";
import { inspectDocxPublicationReview, publicationFindingsForMode } from "./docx-publication-review";

const source = readFileSync(new URL("../../services/research-workbench/tests/fixtures/docx/normal/s1-regions-fields/s1-regions-fields.docx", import.meta.url));

it("reports review records and hidden text in the source package without exposing their values", () => {
  const hash = () => createHash("sha256").update(source).digest("hex");
  const before = hash();
  const findings = inspectDocxPublicationReview(source);
  expect(findings).toEqual(expect.arrayContaining([
    expect.objectContaining({ code: "docx_revisions", parts: ["/word/document.xml"] }),
    { code: "docx_comments", parts: ["/word/comments.xml", "/word/document.xml"] },
    { code: "docx_hidden_text", parts: ["/word/document.xml"] },
    expect.objectContaining({ code: "docx_author_metadata", parts: expect.arrayContaining(["/docProps/core.xml"]) }),
  ]));
  expect(publicationFindingsForMode(findings, false).map(({ code }) => code)).not.toContain("docx_author_metadata");
  expect(publicationFindingsForMode(findings, true)).toEqual(findings);
  expect(hash()).toBe(before);
});

it("locates XML markers and includes hidden-text styles in the same warning", () => {
  const entries = unzipSync(source);
  const styles = strFromU8(entries["word/styles.xml"]);
  entries["word/styles.xml"] = strToU8(styles.replace("</w:styles>",
    `<w:style w:type="character" w:styleId="Private"><w:rPr><w:vanish/></w:rPr></w:style></w:styles>`));
  const custom = strFromU8(entries["customXml/item1.xml"]);
  entries["customXml/item1.xml"] = strToU8(`${custom}<!-- internal XML note --><?data local only?>`);
  const findings = inspectDocxPublicationReview(zipSync(entries));
  expect(findings).toEqual(expect.arrayContaining([
    { code: "docx_hidden_text", parts: ["/word/document.xml", "/word/styles.xml"] },
    { code: "docx_xml_markup", parts: ["/customXml/item1.xml"] },
  ]));
  expect(JSON.stringify(findings)).not.toContain("internal XML note");
});
