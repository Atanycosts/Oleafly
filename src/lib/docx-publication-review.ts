import { WML_NAMESPACE_URI, type OoxmlElement } from "@docx-editor.dev/core/store";
import { isDocxXmlPart, readDocxPackageEntries, readDocxXmlPart, WORD_REVISION_ELEMENTS } from "./docx-package-xml";

export type DocxPublicationFindingCode =
  | "docx_revisions" | "docx_comments" | "docx_hidden_text"
  | "docx_xml_markup" | "docx_author_metadata" | "docx_review_unverified";

export type PdfPublicationFindingCode =
  | "pdf_review_annotations" | "pdf_deleted_revision_text" | "pdf_revisions_unverified"
  | "pdf_author_metadata" | "pdf_review_unverified";

export interface PublicationFinding {
  code: DocxPublicationFindingCode | PdfPublicationFindingCode;
  parts?: string[];
  pages?: number[];
}

export interface PdfPublicationReview {
  method_version: string;
  findings: (PublicationFinding & { code: PdfPublicationFindingCode; pages: number[] })[];
}

export function publicationFindingsForMode(findings: readonly PublicationFinding[], anonymous: boolean) {
  return findings.filter((finding): finding is PublicationFinding & { code: Exclude<PublicationFinding["code"], "pdf_revisions_unverified"> } =>
    finding.code !== "pdf_revisions_unverified" &&
    (anonymous || (finding.code !== "docx_author_metadata" && finding.code !== "pdf_author_metadata")));
}

const STRICT_WORD = "http://purl.oclc.org/ooxml/wordprocessingml/main";
const DC = "http://purl.org/dc/elements/1.1/";
const CORE_PROPERTIES = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties";
const APP_PROPERTIES = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties";
const CUSTOM_PROPERTIES = "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
const COMMENT_AUTHOR_NAMESPACE = "http://schemas.microsoft.com/office/word/2012/wordml";
const HIDDEN_PROPERTIES = new Set(["vanish", "webHidden"]);
const AUTHOR_FIELDS = new Set(["author", "creator", "lastmodifiedby", "lastsavedby", "company", "manager"]);

function isWord(node: OoxmlElement): boolean {
  return node.namespaceUri === WML_NAMESPACE_URI || node.namespaceUri === STRICT_WORD;
}

function wordAttr(node: OoxmlElement, localName: string): string | undefined {
  return node.attributes.find((attr) => attr.namespaceUri === node.namespaceUri && attr.localName === localName)?.value;
}

function textOf(node: OoxmlElement): string {
  return node.children.map((child) => child.kind === "textValue" ? child.value : textOf(child)).join("");
}

function hidesText(node: OoxmlElement): boolean {
  return isWord(node) && HIDDEN_PROPERTIES.has(node.localName) &&
    !["false", "0", "off"].includes(wordAttr(node, "val") ?? "1");
}

function hasDirectHiddenText(run: OoxmlElement): boolean {
  let hidden = false;
  let hasText = false;
  for (const child of run.children) {
    if (child.kind === "textValue" || !isWord(child)) continue;
    if (child.localName === "rPr") {
      hidden ||= child.children.some((prop) => prop.kind !== "textValue" && hidesText(prop));
    }
    if (["t", "delText", "instrText", "delInstrText"].includes(child.localName)) hasText ||= !!textOf(child).trim();
  }
  return hidden && hasText;
}

/** Inspect the bytes being checked or exported, keeping all reviewer data in the original file. */
export function inspectDocxPublicationReview(bytes: Uint8Array): (PublicationFinding & { code: DocxPublicationFindingCode })[] {
  const findings = new Map<DocxPublicationFindingCode, Set<string>>();
  const record = (code: DocxPublicationFindingCode, part: string) => {
    const parts = findings.get(code);
    if (parts) parts.add(part);
    else findings.set(code, new Set([part]));
  };
  let entries: Map<string, Uint8Array>;
  try {
    entries = readDocxPackageEntries(bytes);
  } catch {
    return [{ code: "docx_review_unverified" }];
  }
  if (!entries.has("/word/document.xml")) return [{ code: "docx_review_unverified" }];
  for (const [part, data] of entries) {
    if (!isDocxXmlPart(part)) continue;
    let parsed: ReturnType<typeof readDocxXmlPart>;
    try {
      parsed = readDocxXmlPart(part, data);
    } catch {
      record("docx_review_unverified", part);
      continue;
    }
    if (parsed.markup.length) record("docx_xml_markup", part);
    const authoredStyles = isWord(parsed.root) && parsed.root.localName === "styles";
    const walk = (node: OoxmlElement): void => {
      const { namespaceUri, localName } = node;
      if (isWord(node)) {
        if (WORD_REVISION_ELEMENTS.has(localName)) record("docx_revisions", part);
        if (["comment", "commentReference", "commentRangeStart", "commentRangeEnd"].includes(localName)) {
          record("docx_comments", part);
        }
        if ((localName === "r" && hasDirectHiddenText(node)) || (authoredStyles && hidesText(node))) {
          record("docx_hidden_text", part);
        }
      } else if (namespaceUri === COMMENT_AUTHOR_NAMESPACE && localName === "person" && wordAttr(node, "author")?.trim()) {
        record("docx_comments", part);
      }
      const customName = node.attributes.find((attr) => !attr.namespaceUri && attr.localName === "name")?.value;
      if (((namespaceUri === DC && localName === "creator") ||
        (namespaceUri === CORE_PROPERTIES && localName === "lastModifiedBy") ||
        ((namespaceUri === APP_PROPERTIES || namespaceUri === APP_PROPERTIES.replace("schemas.openxmlformats.org/officeDocument/2006", "purl.oclc.org/ooxml/officeDocument")) &&
          (localName === "Manager" || localName === "Company")) ||
        (namespaceUri === CUSTOM_PROPERTIES && localName === "property" && customName && AUTHOR_FIELDS.has(customName.toLowerCase()))) &&
        textOf(node).trim()) {
        record("docx_author_metadata", part);
      }
      for (const child of node.children) if (child.kind !== "textValue") walk(child);
    };
    walk(parsed.root);
  }
  return [...findings].map(([code, parts]) => ({ code, parts: [...parts].sort() }));
}
