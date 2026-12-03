import { beforeEach, expect, it, vi } from "vitest";
import type { AgentToolOutput, AgentToolRequest } from "@/lib/agent-backend";
import type { DocxFormatFacts, DocxFormatSnapshotV1 } from "@/lib/docx-format";
import type { DocxFindingGroup } from "@/lib/docx-finding-review";
import type { DocxRender, DocxRenderLayout, DocxRenderRow, DocxRenderTable } from "@/lib/docx-render";
import type { DocxTablePaginationChange } from "@/lib/docx-table-pagination";
import type { DocxSource } from "@/lib/docx-workbench";
import type { JournalProject, JournalWorld } from "@/lib/journal-workbench";
import type { ReadyDocxFormatCandidate } from "@/lib/docx-format-candidate-plan";
import type {
  CandidateJournalCheck,
  DocxFormatSnapshotReference,
  PreparedJournalTemplate,
} from "@/lib/docx-template-client";

const api = vi.hoisted(() => ({
  prepare: vi.fn(),
  record: vi.fn(),
  reference: vi.fn(),
  check: vi.fn(),
  createCandidate: vi.fn(),
  saveCandidate: vi.fn(),
  validateCandidate: vi.fn(),
  apply: vi.fn(),
  agent: vi.fn(),
  openFacts: vi.fn(),
  journalRequest: vi.fn(),
  planHeaders: vi.fn(),
  planRepair: vi.fn(),
  verifyPagination: vi.fn(),
  findRenderer: vi.fn(),
  render: vi.fn(),
  trial: vi.fn(),
}));

vi.mock("@/lib/docx-template-client", () => ({
  prepareJournalTemplate: api.prepare,
  recordDocxFormat: api.record,
  referenceDocxFormat: api.reference,
  checkCandidateJournalTemplate: api.check,
}));
vi.mock("@/lib/docx-format-candidate", () => ({
  createDocxFormatCandidateCopy: api.createCandidate,
  saveDocxFormatCandidateCopy: api.saveCandidate,
  validateDocxFormatCandidateBytes: api.validateCandidate,
}));
vi.mock("@/lib/docx-format-candidate-executor", () => ({
  applyDocxFormatCandidates: api.apply,
}));
vi.mock("@/lib/agent-backend", () => ({
  runViaBackend: api.agent,
}));
vi.mock("@/lib/docx-format", () => ({
  openDocxFormatFacts: api.openFacts,
}));
vi.mock("@/lib/docx-table-pagination", () => ({
  planRenderedDocxHeaderRepairs: api.planHeaders,
  planRenderedDocxRowRepairs: api.planRepair,
  verifyDocxTablePagination: api.verifyPagination,
}));
vi.mock("@/lib/docx-render", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/docx-render")>(),
  findDocxRenderer: api.findRenderer,
  ensureDocxRender: api.render,
  renderDocxTrial: api.trial,
}));
vi.mock("@/lib/journal-workbench", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/journal-workbench")>(),
  journalRequest: api.journalRequest,
}));

import { DOCX_CANDIDATE_WRITE_PROPERTIES } from "./docx-format-candidate-plan";
import { runDocxFormatCandidateAgent } from "./docx-format-candidate-agent";
import { prepareDocxFormatCandidate } from "./docx-format-candidate-flow";

const SOURCE_SHA = "1".repeat(64);
const METHOD_VERSION = "docx-core-format-snapshot-test";
const world: JournalWorld = {
  version_id: "world-version",
  journal_id: "journal",
  journal_name: "Test Journal",
  version_ordinal: 1,
  created_at: "2026-11-22T00:00:00Z",
  scope: { article_type: "research_article", stage: "initial_submission", language: "en" },
  sources: [],
  rules: [],
  coverage_gaps: [],
  limitations: [],
};
const captured: DocxSource = {
  project_id: "manuscript-project",
  baseline_id: "manuscript-baseline",
  source_sha256: SOURCE_SHA,
  filename: "manuscript.docx",
  bytes: Uint8Array.from([1, 2, 3]),
};
const candidateProject: JournalProject = {
  project_id: "candidate-project",
  name: "Format candidate",
  baseline_id: "candidate-baseline",
  binding: null,
  latest_check: null,
};
const sourceSnapshotReference: DocxFormatSnapshotReference = {
  baseline_id: captured.baseline_id,
  source_sha256: SOURCE_SHA,
  snapshot_artifact_version_id: "snapshot-artifact-version",
  method_version: METHOD_VERSION,
};
const snapshotReference: DocxFormatSnapshotReference = {
  baseline_id: candidateProject.baseline_id,
  source_sha256: SOURCE_SHA,
  snapshot_artifact_version_id: "snapshot-artifact-version",
  method_version: METHOD_VERSION,
};
const snapshot = {
  schema_version: 1,
  source_sha256: SOURCE_SHA,
  method_version: METHOD_VERSION,
  objects: [],
} as unknown as DocxFormatSnapshotV1;
const facts = { snapshot } as DocxFormatFacts;
const groups: DocxFindingGroup[] = [{
  id: "body-font-size",
  category: "body",
  action: "run.fontSizePt",
  counts: { observed_match: 0, observed_difference: 0, cannot_determine: 0 },
  location_count: 0,
}];

function prepared(reference?: DocxFormatSnapshotReference): PreparedJournalTemplate {
  return {
    world,
    binding: null,
    refreshed: false,
    ...(reference ? { snapshot_reference: reference } : {}),
  };
}

function candidateCheck(checkId: string, observedDifference: number): CandidateJournalCheck {
  return {
    check_id: checkId,
    project_id: candidateProject.project_id,
    baseline_id: candidateProject.baseline_id,
    world_version_id: world.version_id,
    validity: "CURRENT",
    binding_id: "candidate-binding",
    source_sha256: SOURCE_SHA,
    reader_version: METHOD_VERSION,
    snapshot_artifact_version_id: snapshotReference.snapshot_artifact_version_id,
    template_comparison: {
      total: observedDifference,
      finding_summary: {
        observed_match: 0,
        observed_difference: observedDifference,
        cannot_determine: 0,
      },
    },
  };
}

function respondToEvidenceQueries(check: CandidateJournalCheck): void {
  api.journalRequest.mockImplementation(async (path: string, request: {
    operation: string;
    target: { check_id: string };
  }) => {
    if (path !== "/api/docx-query") throw new Error(`Unexpected journal request: ${path}`);
    const identity = {
      check_id: check.check_id,
      baseline_id: check.baseline_id,
      source_sha256: check.source_sha256,
    };
    if (request.operation === "candidate_findings") {
      return { ...identity, findings: [], template_locations: {}, next_offset: null };
    }
    if (request.operation === "finding_groups") return { ...identity, groups };
    throw new Error(`Unexpected DOCX query: ${request.operation}`);
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  api.prepare.mockResolvedValue(prepared());
  api.record.mockResolvedValue(snapshotReference);
  api.reference.mockResolvedValue(snapshotReference);
  api.createCandidate.mockResolvedValue(candidateProject);
  api.openFacts.mockResolvedValue(facts);
  api.findRenderer.mockResolvedValue(null);
  api.planRepair.mockReturnValue([]);
  api.planHeaders.mockReturnValue([]);
});

it.each([
  { label: "a clean first check", observedDifference: 0, operations: ["finding_groups"] },
  {
    label: "differences without a writable finding",
    observedDifference: 2,
    operations: ["candidate_findings", "finding_groups"],
  },
])("reviews $label only against the final candidate check", async ({ observedDifference, operations }) => {
  const checkId = `check-${observedDifference}`;
  const check = candidateCheck(checkId, observedDifference);
  api.check.mockResolvedValue(check);
  respondToEvidenceQueries(check);
  const onPrepared = vi.fn();

  const result = await prepareDocxFormatCandidate({
    captured,
    name: "Format candidate",
    worldVersionId: world.version_id,
    onPrepared,
    execution: "chat-tool",
    signal: new AbortController().signal,
  });

  expect(onPrepared).toHaveBeenCalledWith(prepared());
  expect(api.prepare).toHaveBeenCalledWith(
    captured.project_id,
    captured.baseline_id,
    world.version_id,
    "agent",
    true,
  );
  expect(api.journalRequest.mock.calls.map(([path, request]) => [path, request.operation]))
    .toEqual(operations.map((operation) => ["/api/docx-query", operation]));
  expect(api.journalRequest).not.toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ operation: "finding_verification" }),
  );
  expect(api.apply).not.toHaveBeenCalled();
  expect(api.saveCandidate).not.toHaveBeenCalled();
  expect(api.agent).not.toHaveBeenCalled();
  expect(result.findingReview).toEqual({ checkId, groups });
  expect(result.project).toMatchObject({
    project_id: candidateProject.project_id,
    baseline_id: candidateProject.baseline_id,
    binding: {
      binding_id: check.binding_id,
      baseline_id: check.baseline_id,
      world_version_id: check.world_version_id,
    },
  });
  expect(result.unresolvedGroupCount).toBe(0);
  expect(result.layout).toEqual({ issue: "renderer_unavailable" });
});

const repairedSha = "2".repeat(64);
const repairedBytes = Uint8Array.from([4, 5, 6]);
const repairTarget: DocxRenderRow = { part: "/word/document.xml", path: [0, 0, 4, 20], table: 2, row: 19 };
const split = {
  code: "table_row_split", severity: "warning", reason: "The row is split.", pages: [19, 20],
  object_id: "/word/document.xml#0.0.4.20", table: 2, row: 19, repair: repairTarget,
} as const;
const referenceRow = { ...repairTarget, row: 18, path: [0, 0, 4, 19], pages: [19] };
const contentFingerprint = { text_sha256: "3".repeat(64), images_sha256: "4".repeat(64) };
function layoutFor(pages: number[], findings: DocxRenderLayout["findings"] = []): Required<DocxRenderLayout> {
  return {
    method_version: "docx-render-layout-1.5.0",
    rows: [{ ...repairTarget, pages }, referenceRow], tables: [], findings, content_fingerprint: { ...contentFingerprint },
  };
}
function renderFor<Layout extends DocxRenderLayout>(check: CandidateJournalCheck, layout: Layout) {
  return {
    baseline_id: check.baseline_id, bundle_id: `render-for-${check.check_id}`, registered_at: "2026-12-02T00:00:00Z",
    manifest: {
      source_sha256: check.source_sha256, pdf_sha256: "5".repeat(64), page_count: 27, render_profile_id: "profile-stable",
      render_record: {
        renderer_engine: "LibreOffice", renderer_version: "LibreOffice 26.8", renderer_path: "/usr/bin/soffice",
        renderer_sha256: "6".repeat(64), renderer_artifact_sha256: "7".repeat(64),
        report_version: "libreoffice-headless-1.3.0", font_cache_sha256: "8".repeat(64),
      },
      layout,
    },
  } satisfies DocxRender;
}

function mockRowRepair() {
  const initialCheck = candidateCheck("input-check", 0);
  const repaired = { ...candidateProject, baseline_id: "repaired" };
  const restored = { ...candidateProject, baseline_id: "restored" };
  const finalCheck = { ...candidateCheck("repaired-check", 0), baseline_id: repaired.baseline_id, source_sha256: repairedSha };
  const restoredCheck = { ...candidateCheck("restored-check", 0), baseline_id: restored.baseline_id };
  const change = {
    rowId: "row-in-editor", tableNumber: 2, row: 19, flag: "cantSplit", property: "row.cantSplit", basis: "rendered_split",
  } as const;
  const base = renderFor(initialCheck, layoutFor([19, 20], [{ ...split, pages: [19, 20] }]));
  const verified = renderFor(finalCheck, layoutFor([20]));
  const after = { ...verified, baseline_id: initialCheck.baseline_id };
  api.findRenderer.mockResolvedValue("/usr/bin/soffice");
  api.render.mockResolvedValueOnce(base).mockResolvedValueOnce(verified).mockResolvedValue(renderFor(restoredCheck, base.manifest.layout));
  api.planRepair.mockReturnValue([{ target: repairTarget, change }]);
  api.apply.mockResolvedValue({ candidateBytes: repairedBytes, appliedCandidateIds: [], appliedTablePagination: [change], plan: { readyCandidates: [] } });
  api.validateCandidate.mockResolvedValue({ status: "accepted", candidateSha256: repairedSha });
  api.trial.mockResolvedValue(after);
  api.openFacts.mockResolvedValueOnce(facts).mockResolvedValueOnce({ ...facts, snapshot: { ...snapshot, source_sha256: repairedSha } }).mockResolvedValue(facts);
  api.record.mockResolvedValueOnce(snapshotReference).mockResolvedValueOnce({ ...snapshotReference, baseline_id: repaired.baseline_id, source_sha256: repairedSha })
    .mockResolvedValue({ ...snapshotReference, baseline_id: restored.baseline_id });
  api.check.mockResolvedValueOnce(initialCheck).mockResolvedValueOnce(finalCheck).mockResolvedValue(restoredCheck);
  api.saveCandidate.mockResolvedValueOnce(repaired).mockResolvedValueOnce(restored);
  api.verifyPagination.mockReturnValue([{ change, confirmed: true, actual: true, id: "row-after-save", paraId: "row-one" }]);
  return { initialCheck, finalCheck, restoredCheck, base, verified, after, change };
}

function prepareRowRepair() {
  return prepareDocxFormatCandidate({ captured, name: "Pagination", onPrepared: vi.fn(), execution: "chat-tool", signal: new AbortController().signal });
}

it("keeps a row-only repair after the checked version independently renders complete", async () => {
  const { base, finalCheck, verified, change } = mockRowRepair();
  respondToEvidenceQueries(finalCheck);

  const result = await prepareRowRepair();

  expect(api.planRepair).toHaveBeenCalledExactlyOnceWith(facts, [repairTarget]);
  expect(api.trial).toHaveBeenCalledExactlyOnceWith(candidateProject.project_id, candidateProject.baseline_id, "/usr/bin/soffice", repairedBytes);
  expect(api.saveCandidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ baseline_id: candidateProject.baseline_id }), captured, repairedBytes);
  expect(api.trial.mock.invocationCallOrder[0]).toBeLessThan(api.saveCandidate.mock.invocationCallOrder[0]);
  expect(result.bytes).toBe(repairedBytes);
  expect(result.candidateCheck).toBe(finalCheck);
  expect(result.changes).toMatchObject([{ property: change.property, basis: change.basis, actual: true, row: 19 }]);
  expect(result.layout).toEqual({
    candidate_render_bundle_id: verified.bundle_id,
    repair_base: { baseline_id: base.baseline_id, bundle_id: base.bundle_id },
  });
});

it.each(["lost row", "a different render profile", "lost glyph", "lost image", "new clipped content", "new overlapping lines"])("keeps the existing candidate when the layout trial has %s", async (failure) => {
  const { initialCheck, after, base } = mockRowRepair();
  respondToEvidenceQueries(initialCheck);
  const manifest = structuredClone(after.manifest);
  if (failure === "lost row") manifest.layout.rows = [referenceRow];
  if (failure === "a different render profile") manifest.render_profile_id = "other-profile";
  if (failure === "lost glyph") manifest.layout.content_fingerprint.text_sha256 = "9".repeat(64);
  if (failure === "lost image") manifest.layout.content_fingerprint.images_sha256 = "9".repeat(64);
  if (failure === "new clipped content") manifest.layout.findings = [{ code: "container_text_missing", reason: "Clipped.", pages: [20] }];
  if (failure === "new overlapping lines") manifest.layout.findings = [{ code: "body_line_overlap", reason: "Lines overlap.", pages: [20] }];
  api.trial.mockResolvedValue({ ...after, manifest });

  const result = await prepareRowRepair();

  expect(api.saveCandidate).not.toHaveBeenCalled();
  expect(result.candidateCheck).toBe(initialCheck);
  expect(result.bytes).toBe(captured.bytes);
  expect(result.changes).toEqual([]);
  expect(result.layout).toEqual({
    candidate_render_bundle_id: base.bundle_id, issue: "repair_not_applied",
  });
});

it("rejects newly clipped text on another page even when the same box was already clipped", async () => {
  const { initialCheck, after, base } = mockRowRepair();
  respondToEvidenceQueries(initialCheck);
  const clipped = { code: "container_text_missing", reason: "Clipped.", pages: [18], object_id: "/word/header2.xml#0.1" };
  base.manifest.layout.findings.push(clipped);
  api.trial.mockResolvedValue({ ...after, manifest: { ...after.manifest, layout: layoutFor([20], [{ ...clipped, pages: [20] }]) } });

  const result = await prepareRowRepair();

  expect(api.saveCandidate).not.toHaveBeenCalled();
  expect(result.bytes).toBe(captured.bytes);
  expect(result.layout).toMatchObject({ issue: "repair_not_applied" });
});

it("checks a restored version when the saved repair has a different rendered outcome", async () => {
  const { base, finalCheck, restoredCheck } = mockRowRepair();
  respondToEvidenceQueries(restoredCheck);
  api.render.mockReset().mockResolvedValueOnce(base).mockResolvedValueOnce(renderFor(finalCheck, base.manifest.layout))
    .mockResolvedValueOnce(renderFor(restoredCheck, base.manifest.layout));

  const result = await prepareRowRepair();

  expect(api.saveCandidate).toHaveBeenCalledTimes(2);
  expect(api.saveCandidate).toHaveBeenLastCalledWith(expect.objectContaining({ baseline_id: finalCheck.baseline_id }), captured, captured.bytes);
  expect(result.candidateCheck).toBe(restoredCheck);
  expect(result.layout).toMatchObject({ candidate_render_bundle_id: `render-for-${restoredCheck.check_id}`, issue: "repair_not_applied" });
  expect(result.bytes).toBe(captured.bytes);
});

it("reads only one writable page when the candidate review has no writable findings", async () => {
  const check = candidateCheck("check-unwritable", 2);
  api.check.mockResolvedValue(check);
  respondToEvidenceQueries(check);

  await prepareDocxFormatCandidate({
    captured,
    name: "Format candidate",
    onPrepared: vi.fn(),
    execution: "chat-tool",
    signal: new AbortController().signal,
  });

  expect(api.journalRequest).toHaveBeenCalledTimes(2);
  expect(api.journalRequest).toHaveBeenNthCalledWith(1, "/api/docx-query", {
    operation: "candidate_findings",
    target: { check_id: check.check_id },
    offset: 0,
    limit: 1_000,
    property_paths: DOCX_CANDIDATE_WRITE_PROPERTIES,
  });
  expect(api.journalRequest).toHaveBeenNthCalledWith(2, "/api/docx-query", {
    operation: "finding_groups",
    target: { check_id: check.check_id },
  });
});

function mockHeaderRepair() {
  const header = { object_id: "template-header", location: "Template · Table 1 · R1" };
  const change: DocxTablePaginationChange = {
    rowId: "row-in-edit-tree", tableNumber: 1, row: 1, flag: "tblHeader", property: "row.isHeader",
    templateRow: header, basis: "rendered_header",
  };
  const savedBytes = Uint8Array.from([4, 5, 6]);
  const savedSha = "2".repeat(64);
  const saved = { ...candidateProject, baseline_id: "saved-baseline" };
  const savedSnapshot = { ...snapshot, source_sha256: savedSha };
  const savedFacts = { ...facts, snapshot: savedSnapshot };
  const savedReference = { ...snapshotReference, baseline_id: saved.baseline_id, source_sha256: savedSha,
    snapshot_artifact_version_id: "saved-snapshot" };
  const initialCheck = { ...candidateCheck("initial", 0), table_header_templates: [{ column_count: 2, rows: [header] }] };
  const finalCheck = { ...candidateCheck("checked-after-save", 0), baseline_id: saved.baseline_id,
    source_sha256: savedSha, snapshot_artifact_version_id: savedReference.snapshot_artifact_version_id };
  const target = {
    part: "/word/document.xml", path: [0, 0, 3], table: 1, row_count: 7, pages: [11, 12],
    header: { row_count: 1, continuation_pages: [12], verified_pages: [], missing_pages: [12], repairable: true },
  } satisfies DocxRenderTable;
  const repaired = { ...target, header: { ...target.header, verified_pages: [12], missing_pages: [], repairable: false } };
  const base = renderFor(initialCheck, {
    ...layoutFor([19], [{ code: "table_header_missing", reason: "Missing header", pages: [12], table: 1 }]), tables: [target],
    content_fingerprint: { ...contentFingerprint, text_without_repeat_headers_sha256: "body-sequence" },
  });
  const verified = renderFor(finalCheck, {
    ...layoutFor([19]), tables: [repaired],
    content_fingerprint: { ...contentFingerprint, text_sha256: "includes repeated labels", text_without_repeat_headers_sha256: "body-sequence" },
  });
  const after = { ...verified, baseline_id: initialCheck.baseline_id };
  api.findRenderer.mockResolvedValue("/usr/bin/soffice");
  api.render.mockResolvedValueOnce(base).mockResolvedValueOnce(verified);
  api.trial.mockResolvedValue(after);
  api.validateCandidate.mockResolvedValue({ status: "accepted", candidateSha256: savedSha });
  api.planHeaders.mockReturnValue([{ target, change }]);
  api.openFacts.mockResolvedValueOnce(facts).mockResolvedValueOnce(savedFacts);
  api.record.mockResolvedValueOnce(snapshotReference).mockResolvedValueOnce(savedReference);
  api.check.mockResolvedValueOnce(initialCheck).mockResolvedValueOnce(finalCheck);
  api.apply.mockResolvedValue({ candidateBytes: savedBytes, appliedCandidateIds: [], appliedTablePagination: [change], plan: { readyCandidates: [] } });
  api.saveCandidate.mockResolvedValue(saved);
  api.verifyPagination.mockReturnValue([{ change, confirmed: true, actual: true, id: "checked-row", paraId: "saved-para", text: "Heading" }]);
  return { header, change, saved, savedFacts, savedReference, initialCheck, finalCheck, base, verified, after, target };
}

it("keeps a header-only repair after the repeated labels appear on the formerly missing page", async () => {
  const { header, change, saved, savedFacts, savedReference, finalCheck } = mockHeaderRepair();
  respondToEvidenceQueries(finalCheck);

  const result = await prepareDocxFormatCandidate({ captured, name: "Pagination", onPrepared: vi.fn(),
    execution: "chat-tool", signal: new AbortController().signal });

  expect(api.apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ findings: [], tablePagination: [change] }), expect.any(AbortSignal));
  expect(api.saveCandidate).toHaveBeenCalledTimes(1);
  expect(api.check).toHaveBeenLastCalledWith(saved, world.version_id, savedReference);
  expect(api.verifyPagination).toHaveBeenNthCalledWith(1, savedFacts, [change]);
  expect(api.journalRequest).toHaveBeenCalledExactlyOnceWith("/api/docx-query", {
    operation: "finding_groups", target: { check_id: finalCheck.check_id },
  });
  expect(result.candidateCheck).toBe(finalCheck);
  expect(result.unconfirmedChanges).toEqual([]);
  expect(result.changes).toEqual([{
    id: "checked-row:row.isHeader", paraId: "saved-para", location: "Heading", row: 1,
    role: "table", property: "row.isHeader", before: false, actual: true, expected: true,
    templateObjectId: header.object_id, templateLocation: header.location, basis: "rendered_header",
    group: { category: "table", action: "page_flow", object_number: 1, table_area: "header" },
  }]);
});

it.each(["no unique repeat", "missing body text", "downstream split", "new clipping"])("keeps the existing candidate after a header repair with %s", async (failure) => {
  const { after, initialCheck } = mockHeaderRepair();
  respondToEvidenceQueries(initialCheck);
  const trial = structuredClone(after);
  const { layout } = trial.manifest;
  if (failure === "no unique repeat") layout.tables[0].header.verified_pages = [];
  if (failure === "missing body text") layout.content_fingerprint.text_without_repeat_headers_sha256 = "different body sequence";
  if (failure === "downstream split") layout.rows[0].pages = [19, 20];
  if (failure === "new clipping") layout.findings.push({ code: "container_text_missing", reason: "Clipped.", pages: [20] });
  api.trial.mockResolvedValue(trial);

  const result = await prepareRowRepair();

  expect(api.saveCandidate).not.toHaveBeenCalled();
  expect(result.bytes).toBe(captured.bytes);
  expect(result.layout.issue).toBe("repair_not_applied");
});

it("does not write template pagination before a render is available", async () => {
  const { initialCheck } = mockHeaderRepair();
  api.findRenderer.mockResolvedValue(null);
  respondToEvidenceQueries(initialCheck);

  const result = await prepareRowRepair();

  expect(api.planHeaders).not.toHaveBeenCalled();
  expect(api.saveCandidate).not.toHaveBeenCalled();
  expect(result.layout.issue).toBe("renderer_unavailable");
});

it("reports applied writes by semantic role and property with confirmed and unconfirmed locations", async () => {
  const objects: DocxFormatSnapshotV1["objects"] = [
    {
      object_id: "title", kind: "paragraph", part: "/word/document.xml", path: [0],
      role: "document_title", role_basis: [], text: "Title",
      properties: { paragraph: { outlineLevel: 0 } }, declared: {}, evidence: {},
    },
    {
      object_id: "heading", kind: "paragraph", part: "/word/document.xml", path: [1],
      role: "heading", role_basis: [], text: "Heading",
      properties: { paragraph: { outlineLevel: 1 } }, declared: {}, evidence: {},
    },
    {
      object_id: "heading-unknown-level", kind: "paragraph", part: "/word/document.xml", path: [2],
      role: "heading", role_basis: [], text: "Heading without a numeric outline",
      properties: { paragraph: { outlineLevel: "2" } }, declared: {}, evidence: {},
    },
    {
      object_id: "heading-deep", kind: "paragraph", part: "/word/document.xml", path: [3],
      role: "heading", role_basis: [], text: "Deep heading",
      properties: { paragraph: { outlineLevel: 10 } }, declared: {}, evidence: {},
    },
    {
      object_id: "body", kind: "paragraph", part: "/word/document.xml", path: [4],
      role: "body", role_basis: [], text: "Body",
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
    {
      object_id: "references", kind: "paragraph", part: "/word/document.xml", path: [5],
      role: "reference", role_basis: [], text: "Reference",
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
    {
      object_id: "table-caption", kind: "paragraph", part: "/word/document.xml", path: [6],
      role: "caption", role_basis: [], text: "Table 1. Results",
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
    {
      object_id: "figure-caption", kind: "paragraph", part: "/word/document.xml", path: [7],
      role: "caption", role_basis: [], text: "Figure 1. Flow",
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
    {
      object_id: "caption-no-text", kind: "paragraph", part: "/word/document.xml", path: [8],
      role: "caption", role_basis: [],
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
    {
      object_id: "other", kind: "paragraph", part: "/word/document.xml", path: [9],
      role: "unknown", role_basis: [], text: "Other",
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
    {
      object_id: "run-owner", kind: "paragraph", part: "/word/document.xml", path: [10],
      role: "body", role_basis: [], text: "Hello",
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
    {
      object_id: "run-format", kind: "run", part: "/word/document.xml", path: [10, 0],
      role: "body", role_basis: [], text: "Hello", properties: {}, declared: {},
      evidence: { paragraph_object_id: "run-owner" },
    },
    {
      object_id: "unverified", kind: "paragraph", part: "/word/document.xml", path: [11],
      role: "body", role_basis: [], text: "Unverified",
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
    {
      object_id: "duplicate", kind: "paragraph", part: "/word/document.xml", path: [12],
      role: "body", role_basis: [], text: "Duplicate",
      properties: { paragraph: {} }, declared: {}, evidence: {},
    },
  ];
  const candidate = (
    candidateId: string,
    objectId: string,
    role: string,
    propertyPath: string,
    observed: unknown,
    expected: unknown,
    templateObjectIds: string[] = [],
  ): ReadyDocxFormatCandidate => ({
    candidateId,
    scope: "paragraph",
    location: {
      objectId,
      part: "/word/document.xml",
      path: [],
      role,
      paragraphRef: `p-${candidateId}`,
    },
    changes: [{
      findingCaseId: `case-${candidateId}`,
      propertyPath,
      observed,
      expected,
      templateObjectIds,
      templateObjectCount: templateObjectIds.length,
      templateRoleBasis: [],
    }],
    status: "ready",
    operation: {} as ReadyDocxFormatCandidate["operation"],
  });
  const readyCandidates = [
    candidate("title", "title", "document_title", "paragraph.spacing.after", "6 pt", "12 pt", ["template-1", "template-2"]),
    candidate("heading", "heading", "heading", "paragraph.indent.left", "0 pt", "12 pt"),
    candidate("heading-unknown-level", "heading-unknown-level", "heading", "paragraph.spacing.before", "0 pt", "6 pt"),
    candidate("heading-deep", "heading-deep", "heading", "run.fontFamily", "Arial", "Calibri"),
    candidate("body", "body", "body", "paragraph.alignment", "left", "center"),
    candidate("references", "references", "reference", "run.bold", false, true),
    candidate("table-caption", "table-caption", "caption", "run.italic", false, true),
    candidate("figure-caption", "figure-caption", "caption", "run.fontSizePt", 10, 12),
    candidate("caption-no-text", "caption-no-text", "caption", "run.fontFamily", "Arial", "Calibri"),
    candidate("other", "other", "unknown", "run.fontFamily", "Arial", "Calibri", ["template-unmapped"]),
    candidate("run-format", "run-format", "body", "run.fontFamily", "Arial", "Calibri"),
    candidate("missing", "missing", "body", "run.fontFamily", "Arial", "Calibri"),
    candidate("unverified", "unverified", "body", "run.fontFamily", "Arial", "Calibri"),
    candidate("duplicate-first", "duplicate", "body", "run.fontFamily", "Arial", "Calibri"),
    candidate("duplicate-second", "duplicate", "body", "run.fontFamily", "rewritten", "Calibri", ["template-1", "template-2"]),
    candidate("skipped", "body", "body", "run.fontFamily", "Arial", "Calibri"),
  ];
  const appliedIds = readyCandidates.slice(0, -1).map(({ candidateId }) => candidateId);
  const initialSnapshot = { ...snapshot, objects };
  const savedBytes = Uint8Array.from([7, 8, 9]);
  const savedSha = "7".repeat(64);
  const savedProject = { ...candidateProject, baseline_id: "saved-baseline" };
  const savedSnapshot = { ...initialSnapshot, source_sha256: savedSha };
  const initialFacts = { ...facts, snapshot: initialSnapshot } as DocxFormatFacts;
  const savedFacts = { ...facts, snapshot: savedSnapshot } as DocxFormatFacts;
  const initialCheck = { ...candidateCheck("review-initial", 1), table_header_templates: [{ column_count: 1, rows: [] }] };
  const finalCheck = {
    ...candidateCheck("review-final", 0),
    baseline_id: savedProject.baseline_id,
    source_sha256: savedSha,
    snapshot_artifact_version_id: "saved-snapshot",
  };
  const savedReference = {
    ...snapshotReference,
    baseline_id: savedProject.baseline_id,
    source_sha256: savedSha,
    snapshot_artifact_version_id: "saved-snapshot",
  };
  const finding = (entry: ReadyDocxFormatCandidate) => ({
    case_id: entry.changes[0].findingCaseId,
    object_id: entry.location.objectId,
    kind: "paragraph",
    role: entry.location.role,
    part: entry.location.part,
    path: [],
    property_path: entry.changes[0].propertyPath,
    observed: entry.changes[0].observed,
    expected: entry.changes[0].expected,
    expected_value_count: 1,
    template_object_ids: [...entry.changes[0].templateObjectIds],
    verdict: "observed_difference",
  });
  const verifiable = readyCandidates.filter(({ candidateId }) => !["missing", "skipped"].includes(candidateId));
  api.openFacts.mockResolvedValueOnce(initialFacts).mockResolvedValueOnce(savedFacts);
  api.record.mockResolvedValueOnce(snapshotReference).mockResolvedValueOnce(savedReference);
  api.check.mockResolvedValueOnce(initialCheck).mockResolvedValueOnce(finalCheck);
  api.apply.mockResolvedValue({
    candidateBytes: savedBytes,
    appliedCandidateIds: appliedIds,
    appliedTablePagination: [],
    plan: { readyCandidates },
  });
  api.saveCandidate.mockResolvedValue(savedProject);
  api.journalRequest.mockImplementation(async (_path: string, request: {
    operation: string;
    target: { check_id: string };
  }) => {
    const check = request.target.check_id === initialCheck.check_id ? initialCheck : finalCheck;
    const identity = {
      check_id: check.check_id,
      baseline_id: check.baseline_id,
      source_sha256: check.source_sha256,
    };
    if (request.operation === "candidate_findings") {
      return {
        ...identity,
        findings: readyCandidates.map(finding),
        template_locations: { "template-1": "Body text" },
        next_offset: null,
      };
    }
    if (request.operation === "finding_verification") {
      return {
        ...identity,
        findings: verifiable.map((entry) => ({
          object_id: entry.location.objectId,
          property_path: entry.changes[0].propertyPath,
          observed: entry.candidateId === "unverified" ? "Arial" : entry.changes[0].expected,
          verdict: entry.candidateId === "unverified" ? "observed_difference" : "observed_match",
        })),
      };
    }
    if (request.operation === "finding_groups") return { ...identity, groups };
    throw new Error(`Unexpected DOCX query: ${request.operation}`);
  });

  const result = await prepareDocxFormatCandidate({
    captured, name: "Review", onPrepared: vi.fn(),
    execution: "chat-tool", signal: new AbortController().signal,
  });

  expect(api.apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    findings: expect.any(Array),
  }), expect.any(AbortSignal));
  expect(result.changes).toHaveLength(appliedIds.length - 3);
  expect(result.unconfirmedChanges.map(({ id }) => id).sort()).toEqual(["case-missing", "case-unverified"]);
  expect(result.unconfirmedChanges.find(({ id }) => id === "case-unverified")).toHaveProperty("actual", "Arial");
  const byId = new Map(result.changes.map((item) => [item.id, item]));
  expect(byId.get("case-title")).toMatchObject({
    before: "6 pt",
    actual: "12 pt",
    group: { category: "title", action: "paragraph_spacing" },
    templateLocation: "Body text",
    templateObjectId: "template-1",
  });
  expect(byId.get("case-heading")).toMatchObject({
    group: { category: "heading", action: "indent", heading_level: 2 },
  });
  expect(byId.get("case-heading-unknown-level")).toMatchObject({
    group: { category: "heading", action: "paragraph_spacing" },
  });
  expect(byId.get("case-heading-unknown-level")?.group).not.toHaveProperty("heading_level");
  expect(byId.get("case-heading-deep")?.group).not.toHaveProperty("heading_level");
  expect(byId.get("case-body")?.group).toEqual({ category: "body", action: "alignment" });
  expect(byId.get("case-references")?.group).toEqual({ category: "references", action: "emphasis" });
  expect(byId.get("case-table-caption")?.group).toEqual({ category: "table_caption", action: "emphasis" });
  expect(byId.get("case-figure-caption")?.group).toEqual({ category: "figure_caption", action: "size" });
  expect(byId.get("case-caption-no-text")?.group).toEqual({ category: "figure_caption", action: "font" });
  expect(byId.get("case-other")).toMatchObject({
    group: { category: "other", action: "font" },
  });
  expect(byId.get("case-other")?.templateLocation).toBeUndefined();
  expect(byId.get("case-run-format")?.group).toEqual({ category: "body", action: "font" });
  expect(byId.get("case-duplicate-second")).toMatchObject({
    before: "Arial",
    expected: "Calibri",
    group: { category: "body", action: "font" },
  });
  expect(result.unresolvedGroupCount).toBe(0);
});

it.each([null, "Provider failed after inspection"])("finalizes an inspection-only run without writes (error: %s)", async (error) => {
  const check = candidateCheck("check-inspect-only", 2);
  api.check.mockResolvedValue(check);
  respondToEvidenceQueries(check);
  api.agent.mockImplementation(async (_request, handlers: {
    onToolRequest: (request: AgentToolRequest) => Promise<AgentToolOutput>;
  }) => {
    const inspection = await handlers.onToolRequest({ id: "inspect", name: "inspect_template_format", arguments: "{}" });
    expect(JSON.parse(inspection.output)).toEqual({ differences: 2, cannotDetermine: 0 });
    expect(api.journalRequest).not.toHaveBeenCalled();
    return { error, stopped_at_cap: false };
  });

  const result = prepareDocxFormatCandidate({
    captured,
    name: "Format candidate",
    onPrepared: vi.fn(),
    execution: {},
    signal: new AbortController().signal,
  });
  if (error) {
    await expect(result).rejects.toThrow(error);
    expect(api.journalRequest).not.toHaveBeenCalled();
  } else {
    await expect(result).resolves.toMatchObject({
      bytes: captured.bytes, changes: [], unconfirmedChanges: [], findingReview: { checkId: check.check_id, groups },
    });
    expect(api.journalRequest).toHaveBeenCalledExactlyOnceWith("/api/docx-query", {
      operation: "finding_groups", target: { check_id: check.check_id },
    });
  }
  expect(api.apply).not.toHaveBeenCalled();
  expect(api.saveCandidate).not.toHaveBeenCalled();
});

it("limits the candidate agent to its own tools and applies a repeated request only once", async () => {
  const result = { candidateBaselineId: "checked-candidate" };
  const apply = vi.fn(async () => result);
  const signal = new AbortController().signal;
  api.agent.mockImplementation(async (request, { onToolRequest }: {
    onToolRequest: (call: AgentToolRequest) => Promise<AgentToolOutput>;
  }) => {
    expect(request.tools.map(({ name }: { name: string }) => name)).toEqual([
      "inspect_template_format", "apply_template_format",
    ]);
    await expect(onToolRequest({ id: "write", name: "write_file", arguments: "{}" }))
      .rejects.toThrow("only exposes the Word formatting candidate tools");
    const replies = await Promise.all(["first", "retry"].map((id) =>
      onToolRequest({ id, name: "apply_template_format", arguments: "{}" }),
    ));
    expect(replies).toEqual([{ output: JSON.stringify(result) }, { output: JSON.stringify(result) }]);
    return { error: "Provider disconnected after the checked candidate was saved", stopped_at_cap: false };
  });

  await expect(runDocxFormatCandidateAgent({ journal: world.journal_name, inspect: vi.fn(), apply, signal }))
    .resolves.toEqual(result);
  expect(apply).toHaveBeenCalledOnce();
});

it("reports a candidate agent reaching its limit without applying changes", async () => {
  const apply = vi.fn();
  api.agent.mockResolvedValueOnce({ error: null, stopped_at_cap: true });

  await expect(runDocxFormatCandidateAgent({
    journal: world.journal_name, inspect: vi.fn(), apply, signal: new AbortController().signal,
  })).rejects.toThrow("did not submit a formatting candidate");
  expect(apply).not.toHaveBeenCalled();
});

it.each([
  {
    label: "reuses an exact retained format snapshot",
    retainedMethodVersion: METHOD_VERSION,
    reusesReference: true,
  },
  {
    label: "records facts when the retained snapshot method is stale",
    retainedMethodVersion: "docx-core-format-snapshot-older",
    reusesReference: false,
  },
])("$label", async ({ retainedMethodVersion, reusesReference }) => {
  const retained = { ...sourceSnapshotReference, method_version: retainedMethodVersion };
  const check = candidateCheck(`check-${reusesReference ? "retained" : "recorded"}`, 0);
  api.prepare.mockResolvedValue(prepared(retained));
  api.check.mockResolvedValue(check);
  respondToEvidenceQueries(check);

  await prepareDocxFormatCandidate({
    captured,
    name: "Format candidate",
    onPrepared: vi.fn(),
    execution: "chat-tool",
    signal: new AbortController().signal,
  });

  if (reusesReference) {
    expect(api.reference).toHaveBeenCalledWith(candidateProject, captured.project_id, retained);
    expect(api.record).not.toHaveBeenCalled();
  } else {
    expect(api.reference).not.toHaveBeenCalled();
    expect(api.record).toHaveBeenCalledWith(candidateProject.project_id, candidateProject.baseline_id, snapshot);
  }
});
