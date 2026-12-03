import { readOoxmlPart, readZip, type OoxmlElement } from "@docx-editor.dev/core/store";

export const WORD_REVISION_ELEMENTS = new Set([
  "ins", "del", "moveFrom", "moveTo", "delText", "delInstrText",
  "moveFromRangeStart", "moveFromRangeEnd", "moveToRangeStart", "moveToRangeEnd",
  "customXmlInsRangeStart", "customXmlInsRangeEnd", "customXmlDelRangeStart", "customXmlDelRangeEnd",
  "customXmlMoveFromRangeStart", "customXmlMoveFromRangeEnd", "customXmlMoveToRangeStart", "customXmlMoveToRangeEnd",
  "cellIns", "cellDel", "cellMerge", "numberingChange", "pPrChange", "rPrChange", "sectPrChange",
  "tblGridChange", "tblPrChange", "tblPrExChange", "tcPrChange", "trPrChange",
]);

export function isDocxXmlPart(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".xml") || lower.endsWith(".rels");
}

export function readDocxPackageEntries(bytes: Uint8Array): Map<string, Uint8Array> {
  const archive = readZip(bytes);
  if (!archive.ok) {
    throw new Error(`The DOCX package could not be read: ${archive.reason}${archive.detail ? ` (${archive.detail})` : ""}.`);
  }
  return new Map(Array.from(archive.entries, ([name, content]) => [name.startsWith("/") ? name : `/${name}`, content]));
}

export function readDocxXmlPart(name: string, bytes: Uint8Array): {
  root: OoxmlElement;
  xml: string;
  markup: readonly string[];
} {
  let xml: string;
  try {
    xml = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${name} is not valid UTF-8 XML.`);
  }
  const contentType = name.toLowerCase().endsWith(".rels")
    ? "application/vnd.openxmlformats-package.relationships+xml" : "application/xml";
  let markup: readonly string[] | undefined;
  const parsed = readOoxmlPart(xml, { name, contentType, onXmlMisc: (tokens) => { markup = tokens; } });
  if (!parsed.ok) throw new Error(`${name} could not be parsed: ${parsed.reason}.`);
  if (!markup) throw new Error(`${name} has no XML token comparison.`);
  return { root: parsed.part.root, xml, markup };
}
