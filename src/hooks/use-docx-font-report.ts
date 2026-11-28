import { useCallback, useEffect, useState } from "react";
import { docxFontFamilyKey, probeDocxFontFamilies, type DocxFontAlias, type DocxFontAvailability } from "@/lib/docx-fonts";
import { docxPreviewFont, requiredDocxFontFamilies } from "@/lib/docx-prepare-fonts";
import type { DocxFontDeclaration } from "@/lib/docx-font-declarations";
import type { JournalWorld } from "@/lib/journal-workbench";
import { useFontPacksStore } from "@/store/font-packs";

export function useDocxFontReport(
  declarations: readonly DocxFontDeclaration[] | null,
  world: JournalWorld | null,
  checkId?: string,
) {
  const [reload, setReload] = useState(0);
  const revision = useFontPacksStore((state) => state.revision);
  const families = JSON.stringify([
    ...requiredDocxFontFamilies(world),
    ...(declarations ?? []).flatMap(({ family, active, embedded }) => {
      if (embedded) return [];
      const replacement = active ? docxPreviewFont(family) : undefined;
      return replacement ? [family, replacement.family] : [family];
    }),
  ]);
  const scope = JSON.stringify([families, world?.version_id]);
  const request = JSON.stringify([scope, reload, revision, checkId]);
  const [result, setResult] = useState<{ scope: string; request: string; availability: DocxFontAvailability[] | null }>();
  const refresh = useCallback(() => setReload((value) => value + 1), []);
  useEffect(() => {
    if (families === "[]") return;
    let active = true;
    void probeDocxFontFamilies(JSON.parse(families) as string[]).then(
      (availability) => { if (active) setResult({ scope, request, availability }); },
      () => { if (active) setResult({ scope, request, availability: null }); },
    );
    return () => { active = false; };
  }, [families, request, scope]);
  const current = result?.scope === scope ? result : undefined;
  const checking = families !== "[]" && current?.request !== request;
  return {
    availability: families === "[]" ? [] : current?.availability ?? null,
    checking,
    failed: !checking && current?.availability === null,
    refresh,
  };
}

export function hasActiveDocxFontIssue(
  declarations: readonly DocxFontDeclaration[] | null,
  report: ReturnType<typeof useDocxFontReport>,
  mappings: readonly DocxFontAlias[] = [],
) {
  if (!declarations || !report.availability) return false;
  const unavailable = new Set(report.availability
    .filter(({ status }) => status !== "available")
    .map(({ family }) => docxFontFamilyKey(family)));
  const mapped = new Set(mappings.map(({ from }) => docxFontFamilyKey(from)));
  return declarations.some(({ family, active, embedded }) => {
    const key = docxFontFamilyKey(family);
    return active && !embedded && unavailable.has(key) && !mapped.has(key);
  });
}
