import { invoke } from "@tauri-apps/api/core";
import { defineFontResolver } from "@docx-editor.dev/core/editor";
import type { FontFaceRequest, FontSource, FontSourceSubstitution } from "@docx-editor.dev/core/contracts/editor";
import { base64ToBytes } from "@/lib/base64";

interface SystemFontFace {
  requested: FontFaceRequest;
  family: string;
  postscriptName: string;
  weight: number;
  style: "normal" | "italic" | "oblique";
  faceIndex: number;
  sha256: string;
  contentBase64: string;
  version?: string | null;
}

interface SystemFontResolution {
  faces: SystemFontFace[];
  missing: FontFaceRequest[];
}

export interface DocxFontAlias {
  from: string;
  to: string;
}

export interface DocxFontStatus {
  probed: boolean;
  missing: FontFaceRequest[];
  aliases: DocxFontAlias[];
  loaded?: { family: string; version: string | null; sha256: string }[];
}

export interface DocxFontAvailability {
  family: string;
  status: "available" | "unsupported" | "missing";
}

export const docxFontFamilyKey = (family: string) => family.trim().toLowerCase();
export const docxFontFaceKey = (face: FontFaceRequest) => JSON.stringify([docxFontFamilyKey(face.family), face.weight, face.style]);
const exactAxes = (face: SystemFontFace) => face.weight === face.requested.weight && face.style === face.requested.style;
const MAX_FONT_REQUESTS = 256;

export function resolveDocxSystemFonts(requests: readonly FontFaceRequest[], cacheForPdf = true) {
  return invoke<SystemFontResolution>("resolve_system_font_faces", { requests, cacheForPdf });
}

export async function probeDocxFontFamilies(families: readonly string[]): Promise<DocxFontAvailability[]> {
  const unique = [...new Map(families.map((family) => [docxFontFamilyKey(family), family])).values()];
  const result: DocxFontAvailability[] = [];
  for (let offset = 0; offset < unique.length; offset += MAX_FONT_REQUESTS) {
    result.push(...await invoke<DocxFontAvailability[]>("probe_docx_font_families", {
      families: unique.slice(offset, offset + MAX_FONT_REQUESTS),
    }));
  }
  return result;
}

export function createDocxFontResolver(options: {
  onError?(cause: unknown): void;
  onStatus?(status: DocxFontStatus): void;
  previewMappings?: readonly DocxFontAlias[];
  cacheForPdf?: boolean;
} = {}) {
  const missing = new Map<string, FontFaceRequest>();
  const aliases = new Map<string, DocxFontAlias>();
  const loaded = new Map<string, { family: string; version: string | null; sha256: string }>();
  const preview = new Map(options.previewMappings?.map(({ from, to }) => [docxFontFamilyKey(from), to]));
  return defineFontResolver(async (request) => {
    try {
      const covered = new Set(request.resolvedFaces?.map(docxFontFaceKey));
      const requests = new Map<string, FontFaceRequest>();
      const families = new Map<string, string>();
      for (const family of [request.defaultFamily, ...request.families]) {
        const key = docxFontFamilyKey(family);
        if (!families.has(key) && families.size < 64) families.set(key, family);
      }
      for (const family of families.values()) {
        for (const weight of [400, 700]) for (const style of ["normal", "italic"] as const) {
          const face = { family, weight, style };
          if (!covered.has(docxFontFaceKey(face))) requests.set(docxFontFaceKey(face), face);
        }
      }
      if (!requests.size || request.signal?.aborted) return;
      const result = await resolveDocxSystemFonts([...requests.values()], options.cacheForPdf);
      if (request.signal?.aborted) return;
      const sources = new Map<string, FontSource>();
      const substitutions: FontSourceSubstitution[] = [];
      const addSource = (face: SystemFontFace) => {
        if (!exactAxes(face) || face.style === "oblique") return;
        const actual: FontFaceRequest = { family: face.family, weight: face.weight, style: face.style };
        const key = docxFontFaceKey(actual);
        if (!covered.has(key) && !sources.has(key)) {
          sources.set(key, { request: actual, id: `system:${face.postscriptName}:${face.sha256}:${face.faceIndex}`,
            bytes: base64ToBytes(face.contentBase64), hash: `sha256:${face.sha256}`, faceIndex: face.faceIndex });
        }
        return actual;
      };
      for (const [key, face] of requests) { missing.set(key, face); aliases.delete(key); }
      for (const face of result.faces) {
        const actual = addSource(face);
        if (!actual) continue;
        const key = docxFontFaceKey(actual);
        loaded.set(key, { family: face.family, version: face.version ?? null, sha256: face.sha256 });
        const requestedKey = docxFontFaceKey(face.requested);
        missing.delete(requestedKey);
        if (requestedKey !== key) {
          substitutions.push({ from: face.requested, to: actual });
          aliases.set(requestedKey, { from: face.requested.family, to: actual.family });
        }
      }
      const replacements = new Map<string, { face: FontFaceRequest; from: FontFaceRequest[] }>();
      for (const [key, from] of requests) {
        const family = preview.get(docxFontFamilyKey(from.family));
        if (!family || !missing.has(key)) continue;
        const face = { ...from, family };
        const target = docxFontFaceKey(face);
        if (covered.has(target) || sources.has(target)) substitutions.push({ from, to: face });
        else {
          const group = replacements.get(target) ?? { face, from: [] };
          group.from.push(from);
          replacements.set(target, group);
        }
      }
      if (replacements.size) {
        const fallback = await resolveDocxSystemFonts([...replacements.values()].map(({ face }) => face), false);
        if (request.signal?.aborted) return;
        for (const face of fallback.faces) {
          const to = addSource(face);
          if (!to) continue;
          for (const from of replacements.get(docxFontFaceKey(face.requested))?.from ?? []) substitutions.push({ from, to });
        }
      }
      options.onStatus?.({ probed: true, missing: [...missing.values()], aliases: [...new Map([...aliases.values()].map((item) => [item.from, item])).values()], loaded: [...loaded.values()] });
      return { sources: [...sources.values()], substitutions };
    } catch (cause) {
      if (!request.signal?.aborted) options.onError?.(cause);
      return;
    }
  });
}
