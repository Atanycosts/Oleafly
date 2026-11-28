import { strToU8, zipSync } from "fflate";
import { expect, it } from "vitest";
import { readDocxFontDeclarations } from "./docx-font-declarations";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const M = "http://schemas.openxmlformats.org/officeDocument/2006/math";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL = "http://schemas.openxmlformats.org/package/2006/relationships";

function fixture(body: string, header = "", embed = false) {
  const relationships = [["styles", "styles.xml"], ["theme", "theme/theme1.xml"], ["settings", "settings.xml"], ["fontTable", "assets/fonts.xml"], ["header", "header1.xml"]];
  const entries = {
    "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="odttf" ContentType="application/vnd.openxmlformats-officedocument.obfuscatedFont"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    "_rels/.rels": `<Relationships xmlns="${REL}"><Relationship Id="main" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`,
    "word/_rels/document.xml.rels": `<Relationships xmlns="${REL}">${relationships.map(([kind, path]) => `<Relationship Id="${kind}" Type="${R}/${kind}" Target="${path}"/>`).join("")}</Relationships>`,
    "word/document.xml": `<w:document xmlns:w="${W}" xmlns:m="${M}" xmlns:r="${R}"><w:body>${body}<w:sectPr><w:headerReference w:type="default" r:id="header"/></w:sectPr></w:body></w:document>`,
    "word/header1.xml": `<w:hdr xmlns:w="${W}">${header}</w:hdr>`,
    "word/styles.xml": `<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi"/></w:rPr></w:rPrDefault></w:docDefaults><w:style w:type="paragraph" w:styleId="Caption"><w:rPr><w:rFonts w:ascii="Caption Face" w:hAnsi="Caption Face"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="MacroText"><w:rPr><w:rFonts w:ascii="Courier"/></w:rPr></w:style></w:styles>`,
    "word/theme/theme1.xml": `<a:theme xmlns:a="${A}"><a:themeElements><a:fontScheme name="Example"><a:majorFont><a:latin typeface="Cambria"/><a:font script="Jpan" typeface="ＭＳ 明朝"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:font script="Jpan" typeface="ＭＳ ゴシック"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`,
    "word/settings.xml": `<w:settings xmlns:w="${W}" xmlns:m="${M}"><m:mathPr><m:mathFont m:val="Cambria Math"/></m:mathPr></w:settings>`,
    "word/assets/fonts.xml": `<w:fonts xmlns:w="${W}" xmlns:r="${R}"><w:font w:name="Table Face">${embed ? '<w:embedRegular r:id="face" w:fontKey="{00000000-0000-0000-0000-000000000000}"/>' : ""}</w:font></w:fonts>`,
    "word/assets/_rels/fonts.xml.rels": `<Relationships xmlns="${REL}"><Relationship Id="face" Type="${R}/font" Target="face.odttf"/></Relationships>`,
  };
  return zipSync({ ...Object.fromEntries(Object.entries(entries).map(([path, xml]) => [path, strToU8(xml)])), "word/assets/face.odttf": new Uint8Array(64) });
}

const text = (value: string, style = "", family = "") =>
  `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}</w:pPr><w:r><w:rPr>${family ? `<w:rFonts w:ascii="${family}" w:hAnsi="${family}"/>` : ""}</w:rPr><w:t>${value}</w:t></w:r></w:p>`;

it("distinguishes inherited, caption, header and formula faces from fallback declarations", () => {
  const declarations = readDocxFontDeclarations(fixture(
    `${text("Body")}${text("Figure 1", "Caption")}<w:p><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>`,
    text("Header", "", "Header Face"),
  ));
  expect(declarations.filter((font) => font.active).map((font) => font.family).sort()).toEqual(["Calibri", "Cambria Math", "Caption Face", "Header Face"]);
  expect(declarations.filter((font) => !font.active).map((font) => font.family)).toEqual(expect.arrayContaining(["Courier", "Cambria", "ＭＳ 明朝", "ＭＳ ゴシック", "Table Face"]));
});

it("does not classify an empty document's defaults or an unused math face as active", () => {
  const declarations = readDocxFontDeclarations(fixture("<w:p/>"));
  expect(declarations.every((font) => !font.active)).toBe(true);
  expect(declarations).toContainEqual({ family: "Cambria Math", active: false, embedded: false });
});

it("reads the related font table's embedded regular face without claiming its bytes are valid", () => {
  const declarations = readDocxFontDeclarations(fixture(text("Embedded", "", "TABLE FACE"), "", true));
  expect(declarations.filter(({ family }) => family.toLowerCase() === "table face")).toEqual([{ family: "TABLE FACE", active: true, embedded: true }]);
});

it("refuses malformed inputs through the same bounded Core loader", () => {
  expect(() => readDocxFontDeclarations(strToU8("not a DOCX"))).toThrow();
});
