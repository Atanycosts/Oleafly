import type { DocxFindingReview } from "@/lib/docx-finding-review";
import { fetchDocxFindingGroups } from "@/lib/docx-finding-review";
import type { CandidateReviewItem } from "@/lib/docx-format-candidate-flow";
import { docxContentSha256 } from "@/lib/docx-recovery";
import type { PdfPublicationReview } from "@/lib/docx-publication-review";
import type { DocxRenderFinding } from "@/lib/docx-render";
import { loadDocxSource } from "@/lib/docx-workbench";
import { journalQuery, journalRequest, type JournalWorld } from "@/lib/journal-workbench";

type RetainedReviewItem = Omit<CandidateReviewItem, "paraId" | "templateLocation" | "templateObjectId"> & {
  para_id?: string;
  template_location?: string;
  template_object_id?: string;
};

type DocxCandidateLayoutIssue = "renderer_unavailable" | "render_failed" | "repair_not_applied";

export interface DocxCandidateLayoutRecord {
  candidate_render_bundle_id?: string;
  repair_base?: { baseline_id: string; bundle_id: string };
  issue?: DocxCandidateLayoutIssue;
}

export interface DocxCandidateLayoutView {
  candidate?: {
    findings: (DocxRenderFinding & { para_id?: string })[];
    publication_review?: PdfPublicationReview;
  };
  issue?: DocxCandidateLayoutIssue;
}

export interface DocxCandidateReviewRecord {
  candidate_project_id: string;
  input_baseline_id: string;
  input_source_sha256: string;
  candidate_baseline_id: string;
  candidate_source_sha256: string;
  candidate_binding_id: string;
  candidate_check_id: string;
  world_version_id: string;
  snapshot_artifact_version_id: string;
  snapshot_method_version: string;
  target_baseline_id: string;
  target_source_sha256: string;
  target_binding_id: string | null;
  original_source_sha256: string | null;
  confirmed_items: RetainedReviewItem[];
  unconfirmed_items: RetainedReviewItem[];
  layout?: DocxCandidateLayoutRecord;
}

export interface DocxCandidateReviewView {
  filename: string;
  bytes: Uint8Array;
  world: JournalWorld;
  refreshed: boolean;
  changes: CandidateReviewItem[];
  unconfirmedChanges: CandidateReviewItem[];
  findingReview: DocxFindingReview;
  layout?: DocxCandidateLayoutView;
}

type RetainedCandidate = { review: DocxCandidateReviewRecord; status: "ready" | "conflict"; layout?: DocxCandidateLayoutView };

export function readCandidateReview(projectId: string) {
  return journalRequest<RetainedCandidate | { review: null }>(
    journalQuery("/api/template-candidate-review", { project_id: projectId }),
  );
}

export function saveCandidateReview(projectId: string, expectedCheckId: string | null, review: DocxCandidateReviewRecord) {
  return journalRequest<RetainedCandidate>("/api/template-candidate-review", {
    project_id: projectId, expected_candidate_check_id: expectedCheckId, review,
  });
}

export function retainedReviewItems(items: CandidateReviewItem[]): RetainedReviewItem[] {
  return items.map(({ paraId, templateLocation, templateObjectId, location, ...item }) => ({
    ...item, ...(paraId ? { para_id: paraId } : {}), ...(location?.trim() ? { location } : {}),
    ...(templateLocation ? { template_location: templateLocation } : {}),
    ...(templateObjectId ? { template_object_id: templateObjectId } : {}),
  }));
}

export async function loadCandidateReviewView(record: DocxCandidateReviewRecord, filename: string): Promise<DocxCandidateReviewView> {
  const [candidate, world, findings] = await Promise.all([
    loadDocxSource(record.candidate_project_id, record.candidate_baseline_id),
    journalRequest<JournalWorld>(journalQuery("/api/world", { version_id: record.world_version_id })),
    fetchDocxFindingGroups(record.candidate_check_id),
  ]);
  if (candidate.project_id !== record.candidate_project_id || candidate.baseline_id !== record.candidate_baseline_id ||
    candidate.source_sha256 !== record.candidate_source_sha256 ||
    await docxContentSha256(candidate.bytes) !== record.candidate_source_sha256 ||
    world.version_id !== record.world_version_id || findings.check_id !== record.candidate_check_id ||
    findings.baseline_id !== record.candidate_baseline_id || findings.source_sha256 !== record.candidate_source_sha256) {
    throw new Error("The retained candidate does not match its review.");
  }
  const displayItems = (items: RetainedReviewItem[]): CandidateReviewItem[] => items.map(
    ({ para_id, template_location, template_object_id, ...item }) =>
      ({ ...item, paraId: para_id, templateLocation: template_location, templateObjectId: template_object_id }),
  );
  return {
    filename, bytes: candidate.bytes, world, refreshed: false,
    changes: displayItems(record.confirmed_items), unconfirmedChanges: displayItems(record.unconfirmed_items),
    findingReview: { checkId: findings.check_id, groups: findings.groups },
  };
}
