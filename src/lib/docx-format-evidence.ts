import type { ResolvedListItem } from "@docx-editor.dev/core/layout";
import { WML_NAMESPACE_URI, type OoxmlElement, type OoxmlNode } from "@docx-editor.dev/core/store";
import type { DocxFormatJson, DocxFormatNodeLocation, DocxFormatProperties } from "./docx-format-types";

const NON_FORMATTING = new Set(["pStyle", "rStyle", "rPr", "pPrChange", "rPrChange", "cnfStyle", "numPr", "sectPr"]);
type DeclarationLocation = DocxFormatNodeLocation & { element: string };

function valueAt(values: DocxFormatProperties, path: readonly string[]): DocxFormatJson | undefined {
  let value: DocxFormatJson | undefined = values;
  for (const key of path) value = value && typeof value === "object" && !Array.isArray(value) ? value[key] : undefined;
  return value;
}

function* formatLeaves(values: DocxFormatProperties, prefix: string[] = []): Generator<[string[], DocxFormatJson]> {
  for (const [key, value] of Object.entries(values)) {
    const path = [...prefix, key];
    if (value && typeof value === "object" && !Array.isArray(value)) yield* formatLeaves(value, path);
    else yield [path, value];
  }
}

const sameValue = (left: DocxFormatJson, right: DocxFormatJson | undefined) =>
  left === right || (typeof left === "object" && JSON.stringify(left) === JSON.stringify(right));

/** Counterfactual values use the same resolver with the style selector intact. */
export function directFormatEvidence(
  container: OoxmlElement | undefined,
  effective: DocxFormatProperties,
  resolve: (container: OoxmlElement, removed: ReadonlySet<string>) => DocxFormatProperties,
  location: (node: OoxmlElement) => DocxFormatNodeLocation,
) {
  if (!container) return undefined;
  const declarations = new Map<string, OoxmlElement[]>();
  for (const node of container.children) {
    if (node.kind === "textValue" || node.namespaceUri !== WML_NAMESPACE_URI || NON_FORMATTING.has(node.localName)) continue;
    const group = declarations.get(node.localName);
    if (group) group.push(node);
    else declarations.set(node.localName, [node]);
  }
  if (!declarations.size) return undefined;

  const without = (removed: ReadonlySet<string>) => resolve({
    ...container,
    children: container.children.filter((node) => node.kind === "textValue" ||
      node.namespaceUri !== WML_NAMESPACE_URI || !removed.has(node.localName)),
  } as OoxmlElement, removed);
  const inherited = without(new Set(declarations.keys()));
  const effects = [...formatLeaves(effective)].flatMap(([path, value]) => {
    const base = valueAt(inherited, path);
    return sameValue(value, base) ? [] : [{ path, effective: value, inherited: base ?? null, sources: [] as DeclarationLocation[] }];
  });
  if (!effects.length) return undefined;

  for (const [name, nodes] of declarations) {
    const variant = declarations.size === 1 ? inherited : without(new Set([name]));
    const sources = nodes.map((node) => ({ ...location(node), element: `w:${name}` }));
    for (const effect of effects) {
      if (!sameValue(effect.effective, valueAt(variant, effect.path))) effect.sources.push(...sources);
    }
  }
  const result = Object.fromEntries(effects.flatMap(({ path, ...effect }) =>
    effect.sources.length ? [[path.join("."), effect] as const] : []));
  return Object.keys(result).length ? result : undefined;
}

/** Numbering inherits its identifier and level independently. Use the same property tiers as Core's list walk. */
export function numberingBindingEvidence(
  item: ResolvedListItem,
  tiers: readonly OoxmlNode[],
  locateTierChild: (tier: OoxmlElement, node: OoxmlElement) => DocxFormatNodeLocation & { kind: string; style_id?: string },
) {
  const sourceFor = (name: "numId" | "ilvl") => {
    for (let index = tiers.length - 1; index >= 0; index--) {
      const tier = tiers[index];
      if (tier.kind === "textValue") continue;
      const numPr = wmlChild(tier, "numPr");
      const node = numPr && wmlChild(numPr, name);
      if (node) return locateTierChild(tier, node);
    }
    return { kind: "default" };
  };
  const { numId, ilvl, abstractNumId, numFmt, markerText } = item;
  return { numId, ilvl, abstractNumId, numFmt, markerText, sources: { numId: sourceFor("numId"), ilvl: sourceFor("ilvl") } };
}

function wmlChild(node: OoxmlElement, name: string): OoxmlElement | undefined {
  for (const child of node.children) {
    if (child.kind !== "textValue" && child.namespaceUri === WML_NAMESPACE_URI && child.localName === name) return child;
  }
}
