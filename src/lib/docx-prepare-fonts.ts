import { docxFontFamilyKey, probeDocxFontFamilies } from "@/lib/docx-fonts";
import type { JournalWorld } from "@/lib/journal-workbench";
import type { ComponentInfo } from "@/lib/tauri";

export function requiredDocxFontFamilies(world: JournalWorld | null): string[] {
  if (!world) return [];
  const families: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const family = value.trim();
    const key = docxFontFamilyKey(family);
    if (!family || seen.has(key)) return;
    seen.add(key);
    families.push(family);
  };

  for (const rule of world.rules) {
    if (
      rule.property !== "body_font_family"
      || rule.unit !== "font_family"
      || rule.basis_status !== "confirmed"
      || typeof rule.expected !== "string"
      || rule.scope.article_type !== world.scope.article_type
      || rule.scope.stage !== world.scope.stage
      || rule.scope.language !== world.scope.language
    ) continue;
    add(rule.expected);
  }
  for (const font of world.template?.font_requirements ?? []) add(font.family);
  return families;
}

export async function inspectRequiredDocxFonts(world: JournalWorld | null) {
  const result = await probeDocxFontFamilies(requiredDocxFontFamilies(world));
  return { families: result.map(({ family, status }) => ({ family, state: status })) };
}

export function findDocxFontPack(packs: readonly ComponentInfo[], family: string): ComponentInfo | undefined {
  return packs.find((pack) => pack.kind === "font" && pack.license?.spdx === "OFL-1.1"
    && pack.families?.some((name) => docxFontFamilyKey(name) === docxFontFamilyKey(family)));
}

const previewFonts = new Map<string, { family: string; metric: boolean }>([
  ["arial", { family: "Liberation Sans", metric: true }],
  ["times new roman", { family: "Liberation Serif", metric: true }],
  ["courier new", { family: "Liberation Mono", metric: true }],
  ["calibri", { family: "Carlito", metric: true }],
  ["cambria", { family: "Caladea", metric: true }],
]);

export function docxPreviewFont(family: string) {
  return previewFonts.get(docxFontFamilyKey(family.normalize("NFKC")));
}
