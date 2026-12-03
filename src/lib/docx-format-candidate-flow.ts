import type { EffortLevel } from "@oleafly/ai-core";
import { openDocxFormatFacts, type DocxFormatSnapshotV1 } from "@/lib/docx-format";
import { runDocxFormatCandidateAgent } from "@/lib/docx-format-candidate-agent";
import { createDocxFormatCandidateCopy, saveDocxFormatCandidateCopy, validateDocxFormatCandidateBytes } from "@/lib/docx-format-candidate";
import { applyDocxFormatCandidates, type ApplyDocxFormatCandidatesInput, type DocxFormatCandidateApplication } from "@/lib/docx-format-candidate-executor";
import { DOCX_CANDIDATE_WRITE_PROPERTIES, type DocxFormatTemplateFinding } from "@/lib/docx-format-candidate-plan";
import type { DocxCandidateLayoutRecord } from "@/lib/docx-format-candidate-review";
import { fetchDocxFindingGroups, type DocxFindingCheckIdentity, type DocxFindingGroup } from "@/lib/docx-finding-review";
import { createDocxFormatSemanticIndex } from "@/lib/docx-format-finding-identity";
import {
  candidateVerificationTargets, readCandidateTargetValues, type DocxCandidateTarget, type DocxCandidateVerificationFinding,
} from "@/lib/docx-candidate-verification";
import {
  checkCandidateJournalTemplate, prepareJournalTemplate, recordDocxFormat, referenceDocxFormat,
  type DocxFormatSnapshotReference, type PreparedJournalTemplate,
} from "@/lib/docx-template-client";
import {
  ensureDocxRender, findDocxRenderer, isConfirmedDocxLayoutFinding, renderDocxTrial,
  type DocxRender, type DocxRenderLayout, type DocxRenderManifest, type DocxRenderRow, type DocxRenderTable,
} from "@/lib/docx-render";
import type { DocxSource } from "@/lib/docx-workbench";
import { planRenderedDocxHeaderRepairs, planRenderedDocxRowRepairs, verifyDocxTablePagination, type DocxTablePaginationChange } from "@/lib/docx-table-pagination";
import { journalRequest, type JournalProject, type JournalWorld } from "@/lib/journal-workbench";

export interface CandidateReviewItem {
  id: string;
  paraId?: string;
  location?: string;
  property: string;
  role: string;
  row?: number;
  before?: unknown;
  actual?: ReturnType<typeof readCandidateTargetValues>[number]["actual"];
  expected?: unknown;
  templateLocation?: string;
  templateObjectId?: string;
  basis?: DocxTablePaginationChange["basis"];
  group: Pick<DocxFindingGroup, "category" | "action" | "heading_level" | "object_number" | "table_area">;
}

const CANDIDATE_PAGE_SIZE = 1_000;
const VERIFICATION_BATCH_SIZE = 500;

function assertFindingSource(response: DocxFindingCheckIdentity, check: DocxFindingCheckIdentity) {
  if (response.check_id !== check.check_id || response.baseline_id !== check.baseline_id || response.source_sha256 !== check.source_sha256) {
    throw new Error("The format evidence belongs to a different candidate check or baseline.");
  }
}

async function compare(project: JournalProject, world: JournalWorld, bytes: Uint8Array, signal: AbortSignal,
  retained?: { projectId: string; reference: DocxFormatSnapshotReference }) {
  signal.throwIfAborted();
  const facts = await openDocxFormatFacts(bytes);
  const { source_sha256, method_version } = facts.snapshot;
  signal.throwIfAborted();
  const reusable = retained?.reference.source_sha256 === source_sha256 && retained.reference.method_version === method_version
    ? retained : undefined;
  const reference = reusable
    ? await referenceDocxFormat(project, reusable.projectId, reusable.reference)
    : await recordDocxFormat(project.project_id, project.baseline_id, facts.snapshot);
  if (reference.baseline_id !== project.baseline_id || reference.source_sha256 !== source_sha256 ||
    reference.method_version !== method_version ||
    (reusable && reference.snapshot_artifact_version_id !== reusable.reference.snapshot_artifact_version_id)) {
    throw new Error("The retained format snapshot does not match the candidate source and method.");
  }
  signal.throwIfAborted();
  const check = await checkCandidateJournalTemplate(project, world.version_id, reference);
  if (check.project_id !== project.project_id || check.baseline_id !== project.baseline_id ||
    check.world_version_id !== world.version_id || check.source_sha256 !== source_sha256 ||
    check.reader_version !== method_version || check.snapshot_artifact_version_id !== reference.snapshot_artifact_version_id ||
    check.validity !== "CURRENT") {
    throw new Error("The DOCX check does not describe the current candidate and selected template.");
  }
  const readWritable = async () => {
    const findings: DocxFormatTemplateFinding[] = [];
    const templateLocations = new Map<string, string>();
    let offset: number | null = 0;
    while (offset !== null) {
      signal.throwIfAborted();
      const page: DocxFindingCheckIdentity & {
        findings: DocxFormatTemplateFinding[];
        template_locations: Record<string, string>;
        next_offset: number | null;
      } = await journalRequest("/api/docx-query", {
        operation: "candidate_findings", target: { check_id: check.check_id }, offset, limit: CANDIDATE_PAGE_SIZE,
        property_paths: DOCX_CANDIDATE_WRITE_PROPERTIES,
      });
      assertFindingSource(page, check);
      findings.push(...page.findings);
      for (const [id, label] of Object.entries(page.template_locations)) templateLocations.set(id, label);
      offset = page.next_offset;
    }
    return { findings, templateLocations };
  };
  const input = (findings: DocxFormatTemplateFinding[]): ApplyDocxFormatCandidatesInput => ({
    bytes, facts, findings, baselineId: project.baseline_id,
    check: {
      checkId: check.check_id, baselineId: check.baseline_id, validity: check.validity,
      sourceSha256: check.source_sha256, summary: check.template_comparison.finding_summary,
      findingTotal: check.template_comparison.total,
    },
  });
  const binding = { binding_id: check.binding_id, baseline_id: check.baseline_id, world_version_id: check.world_version_id };
  return { project: { ...project, binding }, check, facts, readWritable, input };
}

interface AppliedTarget extends DocxCandidateTarget {
  item: CandidateReviewItem;
}

function appliedGroup(role: string, property: string, outline: unknown, text: string | undefined): CandidateReviewItem["group"] {
  const category = role === "document_title" ? "title" : role === "heading" ? "heading" : role === "body" ? "body"
    : role === "reference" ? "references" : role === "caption" ? /^\s*(?:表|table\b)/iu.test(text ?? "") ? "table_caption" : "figure_caption" : "other";
  const action = property.startsWith("paragraph.spacing.") ? "paragraph_spacing" : property.startsWith("paragraph.indent.") ? "indent"
    : property === "paragraph.alignment" ? "alignment" : property === "run.bold" || property === "run.italic" ? "emphasis"
    : property === "run.fontSizePt" ? "size" : "font";
  return { category, action, ...(category === "heading" && typeof outline === "number" && outline < 9 ? { heading_level: outline + 1 } : {}) };
}

interface AppliedRound {
  application: DocxFormatCandidateApplication;
  snapshot: DocxFormatSnapshotV1;
  templateLocations: ReadonlyMap<string, string>;
}

const renderRowKey = ({ part, path, table, row }: DocxRenderRow) => JSON.stringify([part, path, table, row]);
const renderTableKey = ({ part, path, table }: DocxRenderTable) => JSON.stringify([part, path, table]);

function renderFindingCounts(layout: DocxRenderLayout) {
  const counts = new Map<string, number>();
  for (const { code, object_id, table, row, label, pages } of layout.findings.filter(isConfirmedDocxLayoutFinding)) {
    for (const page of new Set(pages)) {
      const key = JSON.stringify([code, object_id, table, row, label, code === "table_row_split" ? null : page]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

type PaginationRepairTargets = { rows: readonly DocxRenderRow[] } | { headers: readonly DocxRenderTable[] };

function verifiesRenderedRepair(before: DocxRenderManifest, after: DocxRenderManifest, targets: PaginationRepairTargets) {
  const original = before.layout;
  const trial = after.layout;
  const content = original?.content_fingerprint;
  const trialContent = trial?.content_fingerprint;
  if (!original?.rows || !trial?.rows || !content || !trialContent || original.method_version !== trial.method_version ||
    !before.render_profile_id || before.render_profile_id !== after.render_profile_id ||
    after.page_count > before.page_count || content.images_sha256 !== trialContent.images_sha256) return false;

  const pages = new Map(trial.rows.map((row) => [renderRowKey(row), row.pages.length]));
  for (const row of original.rows) {
    const count = pages.get(renderRowKey(row));
    if (!count || count > row.pages.length) return false;
  }
  if ("rows" in targets) {
    if (content.text_sha256 !== trialContent.text_sha256 || targets.rows.some((row) => pages.get(renderRowKey(row)) !== 1)) return false;
  } else {
    const text = content.text_without_repeat_headers_sha256;
    if (!text || text !== trialContent.text_without_repeat_headers_sha256 || !original.tables || !trial.tables) return false;
    const affected = new Set(targets.headers.map(renderTableKey));
    const trialTables = new Map(trial.tables.map((table) => [renderTableKey(table), table]));
    const pageKey = (values: number[]) => values.join(",");
    for (const table of original.tables) {
      const key = renderTableKey(table);
      const current = trialTables.get(key);
      if (!current || (table.pages.length && !current.pages.length) || table.row_count !== current.row_count) return false;
      if (affected.has(key)) {
        const observed = current.header;
        const missing = table.header?.missing_pages;
        if (!missing?.length || !observed || observed.row_count !== 1 || observed.missing_pages.length ||
          pageKey(missing) !== pageKey(observed.continuation_pages) ||
          pageKey(observed.verified_pages) !== pageKey(observed.continuation_pages)) return false;
      } else if (pageKey(table.header?.verified_pages ?? []) !== pageKey(current.header?.verified_pages ?? [])) {
        return false;
      }
    }
  }
  const originalCounts = renderFindingCounts(original);
  return [...renderFindingCounts(trial)].every(([key, count]) => count <= (originalCounts.get(key) ?? 0));
}

function appliedTargets(rounds: readonly AppliedRound[]): AppliedTarget[] {
  const targets = new Map<string, AppliedTarget>();
  for (const round of rounds) {
    const applied = new Set(round.application.appliedCandidateIds);
    const index = createDocxFormatSemanticIndex(round.snapshot);
    const objects = new Map(round.snapshot.objects.map((object) => [object.object_id, object]));
    for (const entry of round.application.plan.readyCandidates) {
      if (!applied.has(entry.candidateId)) continue;
      const object = objects.get(entry.location.objectId);
      const owner = object?.kind === "run" ? objects.get(String(object.evidence.paragraph_object_id)) : object;
      const paragraph = owner?.properties.paragraph;
      const outline = paragraph && typeof paragraph === "object" && !Array.isArray(paragraph) ? paragraph.outlineLevel : undefined;
      for (const change of entry.changes) {
        const location = index.byObjectId.get(entry.location.objectId);
        const identity = location
          ? JSON.stringify([change.propertyPath, location.key, location.run?.end]) : change.findingCaseId;
        const previous = targets.get(identity);
        const templateLocation = change.templateObjectIds.slice(0, 2)
          .flatMap((id) => round.templateLocations.get(id) ?? []).join(" / ") || undefined;
        targets.set(identity, {
          caseId: change.findingCaseId,
          propertyPath: change.propertyPath,
          expected: change.expected,
          location,
          item: {
            id: change.findingCaseId, paraId: entry.location.paraId,
            property: change.propertyPath, role: entry.location.role, location: entry.location.text,
            before: previous ? previous.item.before : change.observed, expected: change.expected,
            templateLocation, templateObjectId: change.templateObjectIds[0],
            group: appliedGroup(entry.location.role, change.propertyPath, outline, owner?.text),
          },
        });
      }
    }
  }
  return [...targets.values()];
}

async function reviewChanges(
  check: DocxFindingCheckIdentity,
  targets: readonly AppliedTarget[],
  snapshot: DocxFormatSnapshotV1,
  signal: AbortSignal,
) {
  const changes: CandidateReviewItem[] = [];
  const unconfirmedChanges: CandidateReviewItem[] = [];
  if (!targets.length) return { changes, unconfirmedChanges };
  const index = createDocxFormatSemanticIndex(snapshot);
  const selection = candidateVerificationTargets(targets, index);
  const findings: DocxCandidateVerificationFinding[] = [];
  for (let start = 0; start < selection.length; start += VERIFICATION_BATCH_SIZE) {
    signal.throwIfAborted();
    const response = await journalRequest<DocxFindingCheckIdentity & { findings: DocxCandidateVerificationFinding[] }>("/api/docx-query", {
      operation: "finding_verification", target: { check_id: check.check_id }, targets: selection.slice(start, start + VERIFICATION_BATCH_SIZE),
    });
    assertFindingSource(response, check);
    findings.push(...response.findings);
  }
  const values = readCandidateTargetValues(targets, selection, findings);
  for (const [position, target] of targets.entries()) {
    const matched = index.byObjectId.get(selection[position].object_ids[0]);
    const { confirmed, actual } = values[position];
    (confirmed ? changes : unconfirmedChanges).push({
      ...target.item, paraId: matched?.paraId ?? target.item.paraId, ...(actual === undefined ? {} : { actual }),
    });
  }
  return { changes, unconfirmedChanges };
}

export async function prepareDocxFormatCandidate({ captured, name, worldVersionId, onPrepared, execution, signal }: {
  captured: DocxSource; name: string; worldVersionId?: string; onPrepared(prepared: PreparedJournalTemplate): void;
  execution: { effort?: EffortLevel } | "chat-tool"; signal: AbortSignal;
}) {
  signal.throwIfAborted();
  const prepared = await prepareJournalTemplate(captured.project_id, captured.baseline_id, worldVersionId,
    execution === "chat-tool" ? "agent" : "user", true);
  onPrepared(prepared);
  signal.throwIfAborted();
  const { world } = prepared;
  const sourceReference = prepared.snapshot_reference;
  if (sourceReference && (sourceReference.baseline_id !== captured.baseline_id || sourceReference.source_sha256 !== captured.source_sha256)) {
    throw new Error("The retained format snapshot belongs to a different manuscript baseline.");
  }
  const retained = sourceReference ? { projectId: captured.project_id, reference: sourceReference } : undefined;
  const compareInput = async () => {
    const project = await createDocxFormatCandidateCopy(name, captured);
    const initial = await compare(project, world, captured.bytes, signal, retained);
    return { initial, inputBaselineId: project.baseline_id, inputSourceSha256: initial.check.source_sha256 };
  };
  let comparison: ReturnType<typeof compareInput> | undefined;
  const inspect = () => comparison ??= compareInput();
  const finishReview = async (current: Awaited<ReturnType<typeof compare>>, bytes: Uint8Array, rounds: readonly AppliedRound[], layout: DocxCandidateLayoutRecord) => {
    const { changes, unconfirmedChanges } = await reviewChanges(current.check, appliedTargets(rounds), current.facts.snapshot, signal);
    const pagination = rounds.flatMap(({ application }) => application.appliedTablePagination);
    if (pagination.length) {
      for (const { change, id, confirmed, actual, paraId, text } of verifyDocxTablePagination(current.facts, pagination)) {
        (confirmed ? changes : unconfirmedChanges).push({
          id: `${id}:${change.property}`, paraId, location: text, row: change.row,
          property: change.property, role: "table", before: false, expected: true, ...(actual === undefined ? {} : { actual }),
          ...(change.basis ? { basis: change.basis } : {}),
          templateLocation: change.templateRow?.location, templateObjectId: change.templateRow?.object_id,
          group: { category: "table", action: "page_flow", object_number: change.tableNumber,
            table_area: change.flag === "tblHeader" ? "header" : "body" },
        });
      }
    }
    signal.throwIfAborted();
    const { groups, ...reviewIdentity } = await fetchDocxFindingGroups(current.check.check_id);
    assertFindingSource(reviewIdentity, current.check);
    signal.throwIfAborted();
    const { inputBaselineId, inputSourceSha256 } = await inspect();
    return {
      ...prepared, project: current.project, bytes, changes, unconfirmedChanges, layout,
      inputBaselineId, inputSourceSha256, candidateCheck: current.check,
      findingReview: { checkId: current.check.check_id, groups },
      unresolvedGroupCount: groups.filter(({ counts }) => counts.observed_difference || counts.cannot_determine).length,
    };
  };

  const reviewRendered = async (current: Awaited<ReturnType<typeof compare>>, bytes: Uint8Array, rounds: AppliedRound[], allowRepair: boolean) => {
    signal.throwIfAborted();
    const finish = (layout: DocxCandidateLayoutRecord) => finishReview(current, bytes, rounds, layout);
    let selected: string | null;
    try { selected = await findDocxRenderer(); }
    catch { signal.throwIfAborted(); return finish({ issue: "render_failed" }); }
    if (!selected) return finish({ issue: "renderer_unavailable" });
    const executable = selected;
    const render = async (check: DocxFindingCheckIdentity & { project_id: string }) => {
      try {
        const result = await ensureDocxRender(check.project_id, check.baseline_id, executable);
        signal.throwIfAborted();
        if (result.manifest.source_sha256 === check.source_sha256) return result;
      } catch { signal.throwIfAborted(); }
      return null;
    };
    let baseRender = await render(current.check);
    const layout: DocxCandidateLayoutRecord = {
      ...(baseRender ? { candidate_render_bundle_id: baseRender.bundle_id } : {}),
    };
    const observations = baseRender?.manifest.layout;
    if (!baseRender || !observations) return finish({ ...layout, issue: "render_failed" });
    if (!allowRepair) return finish(layout);

    const tryRepair = async (before: DocxRender, changes: readonly DocxTablePaginationChange[], targets: PaginationRepairTargets) => {
      const application = await applyDocxFormatCandidates({ ...current.input([]), tablePagination: changes }, signal);
      if (application.appliedTablePagination.length !== changes.length) return false;
      const validation = await validateDocxFormatCandidateBytes(bytes, application.candidateBytes);
      signal.throwIfAborted();
      if (validation.status !== "accepted") return false;
      const trial = await renderDocxTrial(current.project.project_id, current.project.baseline_id, executable, application.candidateBytes)
        .catch(() => { signal.throwIfAborted(); return null; });
      signal.throwIfAborted();
      if (trial?.manifest.source_sha256 !== validation.candidateSha256 || !verifiesRenderedRepair(before.manifest, trial.manifest, targets)) return false;

      const saved = await saveDocxFormatCandidateCopy(current.project, captured, application.candidateBytes);
      const checked = await compare(saved, world, application.candidateBytes, signal);
      const finalRender = await render(checked.check);
      if (finalRender && verifiesRenderedRepair(before.manifest, finalRender.manifest, targets) &&
        verifyDocxTablePagination(checked.facts, application.appliedTablePagination).every(({ confirmed }) => confirmed)) {
        rounds.push({ application, snapshot: current.facts.snapshot, templateLocations: new Map() });
        current = checked;
        bytes = application.candidateBytes;
        baseRender = finalRender;
        layout.repair_base ??= { baseline_id: before.baseline_id, bundle_id: before.bundle_id };
        return true;
      }

      const restored = await saveDocxFormatCandidateCopy(checked.project, captured, bytes);
      current = await compare(restored, world, bytes, signal);
      baseRender = await render(current.check);
      return false;
    };

    const splitRows = new Set(observations.rows?.filter((row) => row.pages.length > 1).map(renderRowKey));
    const targets = observations.findings.filter(isConfirmedDocxLayoutFinding).flatMap(({ code, repair }) =>
      code === "table_row_split" && repair && splitRows.has(renderRowKey(repair)) ? [repair] : []);
    const rowRepairs = planRenderedDocxRowRepairs(current.facts, targets);
    if (rowRepairs.length) {
      const repaired = await tryRepair(baseRender, rowRepairs.map(({ change }) => change), { rows: rowRepairs.map(({ target }) => target) });
      if (!repaired) layout.issue = "repair_not_applied";
    }
    if (baseRender?.manifest.layout?.tables) {
      const headerRepairs = planRenderedDocxHeaderRepairs(current.facts, baseRender.manifest.layout.tables, current.check.table_header_templates);
      if (headerRepairs.length) {
        const repaired = await tryRepair(baseRender, headerRepairs.map(({ change }) => change), { headers: headerRepairs.map(({ target }) => target) });
        if (!repaired) layout.issue = "repair_not_applied";
      }
    }
    if (baseRender) layout.candidate_render_bundle_id = baseRender.bundle_id;
    else delete layout.candidate_render_bundle_id;
    if (!baseRender?.manifest.layout) {
      delete layout.repair_base;
      layout.issue = "render_failed";
    }
    return finish(layout);
  };

  const apply = async () => {
    const { initial } = await inspect();
    let current = initial;
    let bytes = captured.bytes;
    const rounds: AppliedRound[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const { findings, templateLocations } = current.check.template_comparison.finding_summary.observed_difference
        ? await current.readWritable() : { findings: [], templateLocations: new Map<string, string>() };
      if (!findings.length) break;
      const application = await applyDocxFormatCandidates(current.input(findings), signal);
      if (!application.appliedCandidateIds.length) break;
      rounds.push({ application, snapshot: current.facts.snapshot, templateLocations });
      bytes = application.candidateBytes;
      const saved = await saveDocxFormatCandidateCopy(current.project, captured, bytes);
      current = await compare(saved, world, bytes, signal);
    }
    return reviewRendered(current, bytes, rounds, true);
  };

  if (execution === "chat-tool") return apply();
  let review: Awaited<ReturnType<typeof apply>> | undefined;
  await runDocxFormatCandidateAgent({
    journal: world.journal_name, effort: execution.effort, signal,
    inspect: async () => {
      const { initial } = await inspect();
      const { finding_summary: counts } = initial.check.template_comparison;
      return { differences: counts.observed_difference, cannotDetermine: counts.cannot_determine };
    },
    apply: async () => {
      review = await apply();
      return { changes: review.changes.length, unresolvedGroups: review.unresolvedGroupCount, unconfirmedChanges: review.unconfirmedChanges.length };
    },
  });
  if (review) return review;
  if (comparison) return reviewRendered((await comparison).initial, captured.bytes, [], false);
  throw new Error("The formatting tool did not return a candidate.");
}
