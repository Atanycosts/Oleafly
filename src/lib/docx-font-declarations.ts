import { openTreeSession } from "@docx-editor.dev/core/binding";
import type { TreeDocxSessionView } from "@docx-editor.dev/core/editor";
import { relationshipsOf, resolveRelationship, type OoxmlElement, type OoxmlNode, type OoxmlPackage } from "@docx-editor.dev/core/store";
import { docxFontFamilyKey } from "./docx-fonts";

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MATH = "http://schemas.openxmlformats.org/officeDocument/2006/math";
const DRAWING = "http://schemas.openxmlformats.org/drawingml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
function child(parent: OoxmlElement | null | undefined, namespace: string, name: string): OoxmlElement | undefined {
  const children: readonly OoxmlNode[] = parent?.children ?? [];
  return children.find((node): node is OoxmlElement => node.kind !== "textValue" && node.namespaceUri === namespace && node.localName === name);
}
const attr = (node: OoxmlElement | undefined, namespace: string, name: string) =>
  node?.attributes.find((attribute) => attribute.namespaceUri === namespace && attribute.localName === name)?.value;

function relatedRoot(pkg: OoxmlPackage, kind: string, conventionalName: string) {
  const relationship = relationshipsOf(pkg, pkg.mainDocumentPart).find(({ type }) => type === `${REL}/${kind}`);
  const target = relationship && resolveRelationship(relationship);
  const part = target?.mode === "Internal" && target.target.ok ? pkg.parts.get(target.target.partName) : undefined;
  return (part ?? pkg.parts.get(conventionalName))?.root ?? null;
}

function declaredThemeFamilies(root: OoxmlElement | null) {
  const elements = child(root, DRAWING, "themeElements");
  const scheme = child(elements, DRAWING, "fontScheme");
  return ["majorFont", "minorFont"].flatMap((slot) => child(scheme, DRAWING, slot)?.children.flatMap((node) =>
    node.kind !== "textValue" && node.namespaceUri === DRAWING && ["latin", "ea", "cs", "font"].includes(node.localName)
      ? attr(node, "", "typeface") ?? [] : [],
  ) ?? []);
}
const equationRoots = new WeakMap<OoxmlElement, boolean>();
function containsEquation(root: OoxmlElement): boolean {
  const cached = equationRoots.get(root);
  if (cached !== undefined) return cached;
  const visit = (node: OoxmlNode): boolean => node.kind !== "textValue" && (
    (node.namespaceUri === MATH && node.localName === "oMath") || node.children.some(visit)
  );
  const found = visit(root);
  equationRoots.set(root, found);
  return found;
}

export interface DocxFontDeclaration {
  family: string;
  active: boolean;
  embedded: boolean;
}

export function docxFontDeclarations(session: TreeDocxSessionView): DocxFontDeclaration[] {
  const used = [...session.renderedFontFamilies()];
  const math = child(session.settingsRoot(), MATH, "mathPr");
  const mathFamily = attr(child(math, MATH, "mathFont"), MATH, "val");
  if (mathFamily && session.storyParts().some(({ root }) => containsEquation(root))) used.push(mathFamily);
  const pkg = session.currentPackage();
  const theme = relatedRoot(pkg, "theme", "/word/theme/theme1.xml");
  const table = relatedRoot(pkg, "fontTable", "/word/fontTable.xml");
  const tableFamilies = table?.children.flatMap((node) => node.kind !== "textValue" && node.namespaceUri === WORD && node.localName === "font"
    ? attr(node, WORD, "name") ?? [] : []) ?? [];
  const active = new Set(used.map(docxFontFamilyKey));
  const embedded = new Set(session.embeddedFonts().filter((font) => font.style === "regular").map((font) => docxFontFamilyKey(font.family)));
  const families = new Map<string, string>();
  const encoder = new TextEncoder();
  for (const family of [...used, ...session.documentFonts(), ...session.symbolFontFamilies(), mathFamily, ...tableFamilies, ...declaredThemeFamilies(theme)]) {
    if (!family) continue;
    const value = family.trim();
    const key = docxFontFamilyKey(value);
    if (value && !families.has(key) && encoder.encode(value).length <= 512 && !/\p{Cc}/u.test(value)) families.set(key, value);
  }
  return [...families].map(([key, family]) => ({ family, active: active.has(key), embedded: embedded.has(key) }));
}

export function readDocxFontDeclarations(bytes: Uint8Array): DocxFontDeclaration[] {
  const opened = openTreeSession(bytes);
  if (!opened.ok) throw new Error(opened.detail ?? opened.reason);
  return docxFontDeclarations(opened.session);
}
