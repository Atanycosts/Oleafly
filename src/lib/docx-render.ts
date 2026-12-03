import { invoke } from "@tauri-apps/api/core";
import { bytesToBase64 } from "@/lib/base64";
import type { PdfPublicationReview } from "@/lib/docx-publication-review";
import { journalQuery, journalRequest } from "@/lib/journal-workbench";

export interface DocxRenderRow {
  part: string;
  path: readonly number[];
  table: number;
  row: number;
}

export interface DocxRenderTable {
  part: string;
  path: readonly number[];
  table: number;
  row_count: number;
  pages: number[];
  header?: {
    row_count: number;
    continuation_pages: number[];
    verified_pages: number[];
    missing_pages: number[];
    repairable: boolean;
  };
}

export interface DocxRenderFinding {
  code: string;
  reason: string;
  pages: number[];
  severity?: "warning" | "unverified" | "info";
  table?: number;
  row?: number;
  location?: Pick<DocxRenderRow, "part" | "path">;
  object_id?: string;
  label?: string;
  bbox?: number[];
  repair?: DocxRenderRow;
}

export interface DocxRenderLayout {
  method_version: string;
  findings: DocxRenderFinding[];
  rows?: (DocxRenderRow & { pages: number[] })[];
  tables?: DocxRenderTable[];
  content_fingerprint?: { text_sha256: string; images_sha256: string; text_without_repeat_headers_sha256?: string };
}

export function isConfirmedDocxLayoutFinding({ code, pages, severity }: DocxRenderFinding): boolean {
  return pages.length > 0 && (severity === undefined || severity === "warning") &&
    code !== "floating_image_outside_page" && code !== "render_font_missing";
}

export interface DocxRenderManifest {
  source_sha256: string;
  pdf_sha256: string;
  page_count: number;
  render_profile_id?: string;
  layout?: DocxRenderLayout;
  publication_review?: PdfPublicationReview;
  render_record: {
    report_version?: string;
    renderer_engine: string;
    renderer_version: string;
    renderer_path: string;
    renderer_sha256?: string;
    renderer_artifact_sha256?: string;
    font_cache_sha256?: string;
  };
}

export interface DocxRenderTrial {
  baseline_id: string;
  manifest: DocxRenderManifest;
}

export interface DocxRender extends DocxRenderTrial {
  bundle_id: string;
  registered_at: string;
}

export const findDocxRenderer = () => invoke<string | null>("journal_docx_renderer");

export async function loadDocxRenders(projectId: string, baselineId: string): Promise<DocxRender[]> {
  const listing = await journalRequest<{ derived_renders: DocxRender[] }>(journalQuery("/api/derived-renders", {
    project_id: projectId, baseline_id: baselineId,
  }));
  return listing.derived_renders;
}

export async function ensureDocxRender(
  projectId: string,
  baselineId: string,
  executable: string,
  force = false,
): Promise<DocxRender> {
  const result = await invoke<DocxRender>("journal_docx_render", { projectId, baselineId, executable, force });
  if (result.baseline_id !== baselineId) throw new Error("The PDF does not belong to the selected saved DOCX version.");
  return result;
}

export async function renderDocxTrial(projectId: string, baselineId: string, executable: string, bytes: Uint8Array): Promise<DocxRenderTrial> {
  const result = await invoke<DocxRenderTrial>("journal_docx_render_trial", {
    projectId, baselineId, executable, contentBase64: bytesToBase64(bytes),
  });
  if (result.baseline_id !== baselineId) throw new Error("The PDF trial does not belong to the selected saved DOCX version.");
  return result;
}

export async function loadDocxPdf(projectId: string, render: DocxRender): Promise<Uint8Array> {
  const result = await invoke<ArrayBuffer | number[]>("journal_docx_pdf", {
    projectId, baselineId: render.baseline_id, bundleId: render.bundle_id,
  });
  return new Uint8Array(result);
}
