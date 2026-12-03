import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readOoxmlPackage, resolveRelationship } from "@docx-editor.dev/core/store";
import { unzipSync } from "fflate";
import type { DocxCandidateLayoutView } from "../src/lib/docx-format-candidate-review";
import type { DocxRender, DocxRenderLayout } from "../src/lib/docx-render";
import type { DocxSource } from "../src/lib/docx-workbench";
import type { JournalProject, JournalWorld } from "../src/lib/journal-workbench";

type Asset = {
  id: string;
  journal: string;
  path: string;
  sha256: string;
  provenance: string;
  rights: string;
  normalization_receipt?: string;
};
type Case = {
  id: string;
  source: string;
  template?: string;
  normalized_source?: string;
  normalized_template?: string;
};
type Inventory = { version: 1; assets: Asset[]; cases: Case[] };
type Provenance = { engine: string; method: string; version: string; converted_sha256: string };
type WorkingCopy = { bytes: Uint8Array; provenance: Provenance | null };
type WorkbenchRequest = <T>(path: string, payload?: unknown) => Promise<T>;
type WatchedAsset = Asset & { before_sha256: string; after_sha256?: string };
type CapturedRender = {
  original_sha256: string;
  source_sha256: string;
  pdf: string;
  render: DocxRender;
  layout: Pick<DocxRenderLayout, "method_version" | "findings">;
  publication_review: unknown[];
  reference_warnings: unknown[];
};
type CaseResult = {
  id: string;
  journal: string;
  source_asset: string;
  source?: Omit<CapturedRender, "render">;
  source_error?: string;
  candidate?: {
    docx: string;
    pdf: string;
    source_sha256: string;
    validation: {
      method_version: string;
      changed_parts: readonly string[];
      issues: readonly unknown[];
    };
    review_layout: DocxCandidateLayoutView;
    repairs?: ReturnType<typeof repairEvidence>;
  };
  candidate_error?: string;
  adoption?: {
    result_baseline_id: string;
    adopted_sha256: string;
    replayed: true;
    stale_http_status: 409;
  };
  adoption_error?: string;
};

const repo = fileURLToPath(new URL("../", import.meta.url));
const workbench = join(repo, "services/research-workbench");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const query = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params)}`;
const baseline = (project: { project_id: string; baseline_id: string }) => ({
  project_id: project.project_id,
  baseline_id: project.baseline_id,
});
const within = (parent: string, child: string) => {
  const suffix = relative(parent, child);
  return suffix === "" || (!suffix.startsWith("../") && suffix !== ".." && !isAbsolute(suffix));
};
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : JSON.stringify(error) ?? String(error);

function parseInventory(data: Inventory, corpus: string) {
  assert.equal(data.version, 1, "Unsupported corpus inventory version.");
  const assets = new Map<string, Asset>();
  for (const asset of data.assets) {
    assert.match(asset.id, /^[a-z0-9][a-z0-9-]*$/u);
    assert.match(asset.sha256, /^[0-9a-f]{64}$/u);
    assert.ok(asset.provenance && asset.rights && !assets.has(asset.id), `Invalid or duplicate asset ${asset.id}.`);
    const path = resolve(corpus, asset.path);
    assert.ok(isAbsolute(asset.path) || within(corpus, path), `Relative asset path escapes the corpus: ${asset.path}`);
    assets.set(asset.id, { ...asset, path });
  }
  const caseIds = new Set<string>();
  for (const item of data.cases) {
    assert.match(item.id, /^[a-z0-9][a-z0-9-]*$/u);
    assert.ok(!caseIds.has(item.id), `Duplicate case ${item.id}.`);
    assert.ok(!item.normalized_template || item.template, `Missing original template for ${item.id}.`);
    caseIds.add(item.id);
    for (const id of [item.source, item.template, item.normalized_source, item.normalized_template]) {
      assert.ok(!id || assets.has(id), `Unknown asset ${id} in case ${item.id}.`);
    }
  }
  return assets;
}

function selectedAssetIds(cases: readonly Case[]) {
  return [...new Set(cases.flatMap((item) =>
    [item.source, item.template, item.normalized_source, item.normalized_template]
      .filter((id): id is string => Boolean(id)),
  ))];
}

async function watchAsset(asset: Asset): Promise<WatchedAsset> {
  const before = sha(await readFile(asset.path));
  assert.equal(before, asset.sha256, `Source hash mismatch for ${asset.id}.`);
  return { ...asset, before_sha256: before };
}

async function readAsset(asset: Asset) {
  const bytes = await readFile(asset.path);
  assert.equal(sha(bytes), asset.sha256, `Source hash mismatch for ${asset.id}.`);
  return bytes;
}

function inspectPackage(bytes: Uint8Array) {
  const opened = readOoxmlPackage(bytes);
  if (!opened.ok) throw new Error(`OOXML package inspection failed (${opened.reason}): ${opened.detail ?? ""}`);
  const partNames = new Set(Object.keys(unzipSync(bytes))
    .filter((name) => !name.endsWith("/"))
    .map((name) => `/${name}`));
  const relationships = [...opened.package.relationships].flatMap(([owner, relations]) =>
    relations.map((relation) => {
      const target = resolveRelationship(relation);
      return {
        owner,
        id: relation.id,
        mode: target.mode,
        part: target.mode === "Internal" && target.target.ok ? target.target.partName : null,
      };
    }));
  return relationships
    .filter(({ mode, part }) => mode === "Internal" && (!part || !partNames.has(part)))
    .map(({ owner, id, part }) => ({ owner, id, part }));
}

function repairEvidence(before: DocxRender, after: DocxRender) {
  const from = before.manifest.layout;
  const to = after.manifest.layout;
  assert.ok(from && to, "Split and repeat-header repair verification requires both layouts.");
  const rowKey = ({ part, path }: { part: string; path: readonly number[] }) => `${part}:${path.join(".")}`;
  const rows = new Map(to.rows?.map((row) => [rowKey(row), row]) ?? []);
  const splitRows = (from.rows ?? []).flatMap((beforeRow) => {
    const afterRow = rows.get(rowKey(beforeRow));
    return new Set(beforeRow.pages).size > 1 && afterRow && new Set(afterRow.pages).size === 1
      ? [{ table: afterRow.table, row: afterRow.row, before_pages: beforeRow.pages, after_pages: afterRow.pages }]
      : [];
  });
  const tables = new Map((to.tables ?? []).map((table) => [rowKey(table), table]));
  const repeatHeaders = (from.tables ?? []).flatMap((table) => {
    const verified = tables.get(rowKey(table))?.header?.verified_pages ?? [];
    const pages = table.header?.missing_pages?.filter((page) => verified.includes(page)) ?? [];
    return pages.length ? [{ table: table.table, pages }] : [];
  });
  return { split_rows: splitRows, repeat_headers: repeatHeaders };
}

async function usingWorkbench<T>(
  python: string,
  scratch: string,
  run: (request: WorkbenchRequest) => Promise<T>,
): Promise<T> {
  const service = spawn(
    python,
    ["-m", "research_file_workbench.workbench.launcher", "--library-root", join(scratch, "library"), "--owner-ready-json"],
    {
      cwd: workbench,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        TMPDIR: scratch,
        TMP: scratch,
        TEMP: scratch,
        OSL_SOCKET_PATH: scratch,
        XDG_CACHE_HOME: join(scratch, "cache"),
        XDG_CONFIG_HOME: join(scratch, "config"),
        XDG_DATA_HOME: join(scratch, "data"),
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const stopped = once(service, "close");
  const reader = createInterface({ input: service.stdout });
  try {
    const [line] = await Promise.race([
      once(reader, "line", { signal: AbortSignal.timeout(20_000) }),
      stopped.then(([code]) => {
        throw new Error(`Workbench exited before readiness (code ${code}).`);
      }),
    ]);
    const ready = JSON.parse(line) as { instance: { address: string }; token: string };
    const request: WorkbenchRequest = async <V>(path: string, payload?: unknown): Promise<V> => {
      const options: RequestInit = {
        headers: { "X-RFW-Token": ready.token },
        signal: AbortSignal.timeout(160_000),
      };
      if (payload !== undefined) {
        options.method = "POST";
        options.body = JSON.stringify(payload);
        (options.headers as Record<string, string>)["Content-Type"] = "application/json";
      }
      const response = await fetch(new URL(path, ready.instance.address), options);
      const value: unknown = response.headers.get("content-type")?.includes("json")
        ? await response.json()
        : new Uint8Array(await response.arrayBuffer());
      if (!response.ok) {
        const detail = value && typeof value === "object" && !(value instanceof Uint8Array)
          ? value as Record<string, unknown>
          : {};
        const message = typeof detail.error === "string" ? detail.error : response.statusText;
        throw Object.assign(new Error(message), detail, { http_status: response.status, path });
      }
      return value as V;
    };
    return await run(request);
  } finally {
    service.stdin.end();
    reader.close();
    await stopped;
  }
}

async function workingCopy(
  request: WorkbenchRequest,
  original: Asset,
  bytes: Uint8Array,
  derivative?: Asset,
): Promise<WorkingCopy> {
  if (extname(original.path).toLowerCase() === ".doc") {
    assert.ok(derivative?.normalization_receipt, `Missing conversion receipt for legacy source ${original.id}.`);
    const retained = JSON.parse(await readFile(resolve(repo, derivative.normalization_receipt), "utf8")) as {
      template_original: { sha: string };
      template_docx: { sha: string };
      provenance: Provenance;
    };
    assert.equal(retained.template_original.sha, original.sha256);
    assert.equal(retained.template_docx.sha, derivative.sha256);
    const converted = await readAsset(derivative);
    assert.equal(retained.provenance.converted_sha256, sha(converted));
    return { bytes: converted, provenance: retained.provenance };
  }
  const result = await request<{
    original_sha256: string;
    source_sha256: string;
    content_base64: string | null;
    provenance: Provenance | null;
  }>("/api/docx-normalize", { content_base64: base64(bytes) });
  const normalized = result.content_base64 ? Buffer.from(result.content_base64, "base64") : bytes;
  assert.equal(result.original_sha256, original.sha256);
  assert.equal(result.source_sha256, sha(normalized));
  if (derivative) {
    assert.equal(sha(await readAsset(derivative)), result.source_sha256);
    assert.equal(result.provenance?.converted_sha256, result.source_sha256);
  }
  return { bytes: normalized, provenance: result.provenance };
}

async function runCases(
  request: WorkbenchRequest,
  renderer: string,
  output: string,
  assets: Map<string, WatchedAsset>,
  cases: Map<string, Case>,
  results: CaseResult[],
) {
  const { docxFormatSnapshot } = await import("../src/lib/docx-template-client");
  const { loadDocxSource } = await import("../src/lib/docx-workbench");
  const { prepareDocxFormatCandidate } = await import("../src/lib/docx-format-candidate-flow");
  const { validateDocxFormatCandidateBytes } = await import("../src/lib/docx-format-candidate");
  const { retainedReviewItems, saveCandidateReview } = await import("../src/lib/docx-format-candidate-review");
  const { inspectDocxReferences } = await import("../src/lib/docx-format-review");
  const { inspectDocxPublicationReview, publicationFindingsForMode } = await import("../src/lib/docx-publication-review");

  const render = (identity: Parameters<typeof baseline>[0], force = false) =>
    request<DocxRender>("/api/render-baseline", {
      ...baseline(identity),
      libreoffice_executable: renderer,
      reason: "Local DOCX journal regression",
      force,
    });
  const candidateRenders = new Map<string, DocxRender>();
  const invoke = async (method: string, args: Record<string, unknown>) => {
    if (method === "journal_docx_renderer") return renderer;
    if (method === "journal_workbench_request") return request(String(args.path), args.payload ?? undefined);
    const identity = { project_id: String(args.projectId), baseline_id: String(args.baselineId) };
    if (method === "journal_docx_render") {
      const observed = await render(identity, args.force === true);
      candidateRenders.set(observed.bundle_id, observed);
      return observed;
    }
    if (method === "journal_docx_render_trial") {
      const rendersPath = query("/api/derived-renders", identity);
      const currentPath = query("/api/project", { project_id: identity.project_id });
      const before = await request(rendersPath);
      assert.equal((await request<JournalProject>(currentPath)).baseline_id, identity.baseline_id);
      const trial = await request<unknown>("/api/render-trial", {
        ...identity,
        libreoffice_executable: renderer,
        content_base64: args.contentBase64,
      });
      assert.deepEqual(await request(rendersPath), before);
      assert.equal((await request<JournalProject>(currentPath)).baseline_id, identity.baseline_id);
      return trial;
    }
    throw new Error(`Unexpected Tauri command in the regression: ${method}.`);
  };
  Object.assign(globalThis, { window: { __TAURI_INTERNALS__: { invoke } } });

  const retainPdf = async (projectId: string, observed: DocxRender, pdf: string) => {
    const bytes = await request<Uint8Array>(query("/api/render", {
      project_id: projectId,
      baseline_id: observed.baseline_id,
      bundle_id: observed.bundle_id,
      role: "pdf",
      page_number: "none",
    }));
    assert.equal(sha(bytes), observed.manifest.pdf_sha256);
    await writeFile(join(output, pdf), bytes);
  };

  const capture = async (
    source: DocxSource,
    originalSha256: string,
    pdf: string,
  ): Promise<CapturedRender> => {
    const observed = await render(source);
    assert.equal(observed.baseline_id, source.baseline_id);
    assert.equal(observed.manifest.source_sha256, sha(source.bytes));
    assert.equal(observed.manifest.source_sha256, source.source_sha256);
    const layout = observed.manifest.layout;
    assert.ok(layout, "LibreOffice returned no page layout evidence.");
    assert.ok(observed.manifest.publication_review, "The rendered PDF has no publication review result.");
    assert.deepEqual(inspectPackage(source.bytes), [], "The saved DOCX contains broken internal relationships.");
    await retainPdf(source.project_id, observed, pdf);
    const repeated = await render(source);
    assert.equal(repeated.bundle_id, observed.bundle_id, "The same saved source and renderer profile must reuse its bundle.");
    assert.equal(repeated.manifest.pdf_sha256, observed.manifest.pdf_sha256);

    const referenceWarnings = await inspectDocxReferences(source.bytes);
    const publicationReview = publicationFindingsForMode([
      ...inspectDocxPublicationReview(source.bytes),
      ...observed.manifest.publication_review.findings,
    ], false);
    return {
      original_sha256: originalSha256,
      source_sha256: source.source_sha256,
      pdf,
      render: observed,
      layout: { method_version: layout.method_version, findings: layout.findings },
      publication_review: [...publicationReview],
      reference_warnings: referenceWarnings,
    };
  };

  const worlds = new Map<string, JournalWorld>();
  const templateWorld = async (template: Asset, normalized?: Asset) => {
    const key = `${template.id}/${normalized?.id ?? ""}`;
    const existing = worlds.get(key);
    if (existing) return existing;
    const original = await readAsset(template);
    const copy = await workingCopy(request, template, original, normalized);
    const snapshot = await docxFormatSnapshot(copy.bytes);
    assert.equal(snapshot.source_sha256, sha(copy.bytes));
    const world = await request<JournalWorld>("/api/template-world", {
      journal_id: template.id,
      journal_name: template.journal,
      article_type: "research_article",
      stage: "initial_submission",
      language: "en",
      original: { filename: basename(template.path), content_base64: base64(original) },
      normalized: {
        filename: `${template.id}.docx`,
        content_base64: base64(copy.bytes),
        provenance: copy.provenance,
      },
      snapshot,
      sources: [],
    });
    assert.equal(world.template?.original_sha256, template.sha256);
    assert.equal(world.template?.source_sha256, snapshot.source_sha256);
    worlds.set(key, world);
    return world;
  };

  for (const item of results) {
    const inventoryCase = cases.get(item.id);
    assert.ok(inventoryCase, `Missing selected case ${item.id}.`);
    const original = assets.get(item.source_asset);
    assert.ok(original, `Missing selected source asset ${item.source_asset}.`);
    const directory = join("cases", item.id);
    const sourceCopy = inventoryCase.normalized_source
      ? assets.get(inventoryCase.normalized_source)
      : undefined;
    let captured: DocxSource;
    try {
      await mkdir(join(output, directory), { recursive: true });
      const bytes = await readAsset(original);
      const working = await workingCopy(request, original, bytes, sourceCopy);
      const upload = extname(original.path).toLowerCase() === ".doc" ? working.bytes : bytes;
      const project = await request<JournalProject>("/api/projects", {
        name: item.id,
        filename: `${item.id}.docx`,
        content_base64: base64(upload),
      });
      captured = await loadDocxSource(project.project_id, project.baseline_id);
      assert.equal(sha(captured.bytes), sha(working.bytes));
      const { render: _observed, ...source } = await capture(captured, original.sha256, join(directory, "source.pdf"));
      item.source = source;
      console.log(`${item.id}: source`);
    } catch (error) {
      item.source_error = errorText(error);
      console.error(`${item.id}: ${item.source_error}`);
      continue;
    }

    if (!inventoryCase.template) continue;
    const template = assets.get(inventoryCase.template);
    assert.ok(template, `Missing selected template asset ${inventoryCase.template}.`);
    const normalized = inventoryCase.normalized_template
      ? assets.get(inventoryCase.normalized_template)
      : undefined;
    try {
      const world = await templateWorld(template, normalized);
      const candidate = await prepareDocxFormatCandidate({
        captured,
        name: `${item.id} candidate`,
        worldVersionId: world.version_id,
        execution: "chat-tool",
        signal: AbortSignal.timeout(360_000),
        onPrepared() {},
      });
      const check = candidate.candidateCheck;
      const managed = await loadDocxSource(check.project_id, check.baseline_id);
      assert.equal(sha(managed.bytes), sha(candidate.bytes));
      assert.equal(check.source_sha256, sha(managed.bytes));
      const validation = await validateDocxFormatCandidateBytes(captured.bytes, managed.bytes);
      assert.equal(validation.status, "accepted");
      const reviewRecord = {
        candidate_project_id: check.project_id,
        input_baseline_id: candidate.inputBaselineId,
        input_source_sha256: candidate.inputSourceSha256,
        candidate_baseline_id: check.baseline_id,
        candidate_source_sha256: check.source_sha256,
        candidate_binding_id: check.binding_id,
        candidate_check_id: check.check_id,
        world_version_id: check.world_version_id,
        snapshot_artifact_version_id: check.snapshot_artifact_version_id,
        snapshot_method_version: check.reader_version,
        target_baseline_id: captured.baseline_id,
        target_source_sha256: captured.source_sha256,
        target_binding_id: candidate.binding?.binding_id ?? null,
        original_source_sha256: original.sha256,
        confirmed_items: retainedReviewItems(candidate.changes),
        unconfirmed_items: retainedReviewItems(candidate.unconfirmedChanges),
        layout: candidate.layout,
      };
      const review = await saveCandidateReview(captured.project_id, null, reviewRecord);
      assert.equal(review.status, "ready");
      const layout = review.layout;
      assert.ok(
        layout && (layout.candidate || layout.issue),
        "The candidate review returned neither layout findings nor a render issue.",
      );
      const current = await request<JournalProject>(query("/api/project", { project_id: captured.project_id }));
      assert.equal(current.baseline_id, captured.baseline_id);
      const candidatePdf = await capture(managed, captured.source_sha256, join(directory, "candidate.pdf"));
      const repairBase = candidate.layout.repair_base;
      assert.ok(
        candidate.layout.candidate_render_bundle_id,
        "The candidate has no retained LibreOffice render bundle.",
      );
      assert.equal(candidate.layout.candidate_render_bundle_id, candidatePdf.render.bundle_id);
      let repairs: ReturnType<typeof repairEvidence> | undefined;
      if (repairBase) {
        const before = candidateRenders.get(repairBase.bundle_id);
        assert.ok(before, "The repair base must be an observed candidate render.");
        assert.equal(before.baseline_id, repairBase.baseline_id);
        assert.equal(before.manifest.render_profile_id, candidatePdf.render.manifest.render_profile_id);
        const beforeSource = await loadDocxSource(managed.project_id, repairBase.baseline_id);
        assert.equal(beforeSource.source_sha256, before.manifest.source_sha256);
        assert.equal(sha(beforeSource.bytes), before.manifest.source_sha256);
        await writeFile(join(output, directory, "candidate-before-repair.docx"), beforeSource.bytes);
        await retainPdf(managed.project_id, before, join(directory, "candidate-before-repair.pdf"));
        repairs = repairEvidence(before, candidatePdf.render);
      }
      const docx = join(directory, "candidate.docx");
      await writeFile(join(output, docx), managed.bytes);
      item.candidate = {
        docx,
        pdf: candidatePdf.pdf,
        source_sha256: candidatePdf.source_sha256,
        validation: {
          method_version: validation.methodVersion,
          changed_parts: validation.changedParts,
          issues: validation.issues,
        },
        review_layout: layout,
        ...(repairs && { repairs }),
      };

      if (item.id === "ieee-paper") {
        try {
          const adoption = {
            project_id: captured.project_id,
            expected_baseline_id: captured.baseline_id,
            expected_binding_id: reviewRecord.target_binding_id,
            candidate_project_id: check.project_id,
            candidate_baseline_id: check.baseline_id,
            candidate_source_sha256: check.source_sha256,
            expected_candidate_binding_id: check.binding_id,
            candidate_check_id: check.check_id,
            request_id: "ieee-regression-adoption",
          };
          const route = "/api/template-candidate-adopt";
          const saved = await request<{ result_baseline_id: string }>(route, adoption);
          assert.notEqual(saved.result_baseline_id, adoption.expected_baseline_id);
          assert.equal(
            (await loadDocxSource(captured.project_id, saved.result_baseline_id)).source_sha256,
            check.source_sha256,
          );
          assert.deepEqual(await request(route, adoption), saved);
          await assert.rejects(
            () => request(route, { ...adoption, request_id: "ieee-regression-stale-adoption" }),
            (error: unknown) => (error as { http_status?: number }).http_status === 409,
          );
          item.adoption = {
            result_baseline_id: saved.result_baseline_id,
            adopted_sha256: check.source_sha256,
            replayed: true,
            stale_http_status: 409,
          };
        } catch (error) {
          item.adoption_error = errorText(error);
        }
      }
      console.log(`${item.id}: candidate`);
    } catch (error) {
      item.candidate_error = errorText(error);
      console.error(`${item.id} candidate: ${item.candidate_error}`);
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      inventory: { type: "string" },
      output: { type: "string" },
      libreoffice: { type: "string" },
      python: { type: "string", default: join(workbench, ".venv/bin/python") },
      scratch: { type: "string", default: "/Volumes/Studio/Temp" },
      case: { type: "string", multiple: true },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "Usage: bun scripts/docx-journal-regression.ts --inventory <file> --output <absolute empty directory> " +
      "--libreoffice <absolute executable> [--python <executable>] [--scratch <Studio directory>] [--case <id>]",
    );
    return;
  }
  const { inventory, output, libreoffice, python } = values;
  assert.ok(
    inventory && output && libreoffice && isAbsolute(output) && isAbsolute(libreoffice),
    "Specify --inventory, an absolute --output directory, and an absolute --libreoffice executable.",
  );
  const studio = await realpath("/Volumes/Studio");
  const scratchRoot = await realpath(values.scratch);
  const outputParent = await realpath(dirname(output));
  assert.ok(
    within(studio, output) && within(studio, scratchRoot) && within(studio, outputParent),
    "Output and scratch must be below /Volumes/Studio. Create an existing parent directory first.",
  );
  const file = await realpath(inventory);
  const contents = await readFile(file);
  const input = JSON.parse(contents.toString()) as Inventory;
  const assets = parseInventory(input, dirname(file));
  const selected = values.case ?? input.cases.map(({ id }) => id);
  const cases = input.cases.filter(({ id }) => selected.includes(id));
  assert.ok(
    cases.length && selected.every((id) => cases.some((item) => item.id === id)),
    "At least one known case must be selected.",
  );
  const watched = await Promise.all(
    selectedAssetIds(cases).map((id) => watchAsset(assets.get(id)!)),
  );
  await mkdir(output, { recursive: true });
  const destination = await realpath(output);
  assert.ok(within(studio, destination));
  assert.ok(
    !within(destination, file) && watched.every(({ path }) => !within(destination, path)),
    "The output directory would contain a corpus input.",
  );
  assert.deepEqual(await readdir(destination), [], "The output directory must be empty.");

  const scratch = await mkdtemp(join(scratchRoot, ".djr-"));
  const results: CaseResult[] = cases.map((item) => ({
    id: item.id,
    journal: assets.get(item.source)!.journal,
    source_asset: item.source,
  }));
  let setupError: string | undefined;
  try {
    await usingWorkbench(python, scratch, (request) =>
      runCases(
        request,
        libreoffice,
        destination,
        new Map(watched.map((asset) => [asset.id, asset])),
        new Map(cases.map((item) => [item.id, item])),
        results,
      ),
    );
  } catch (error) {
    setupError = errorText(error);
    console.error(setupError);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  const integrityErrors: string[] = [];
  for (const asset of watched) {
    asset.after_sha256 = sha(await readFile(asset.path));
    if (asset.after_sha256 !== asset.before_sha256) {
      integrityErrors.push(`Selected asset changed during the run: ${asset.id}.`);
    }
  }
  const inventoryAfter = sha(await readFile(file));
  if (inventoryAfter !== sha(contents)) integrityErrors.push("The corpus inventory changed during the run.");

  const reportPath = join(destination, "report.json");
  await writeFile(reportPath, `${JSON.stringify({
    version: 3,
    inventory: {
      path: file,
      before_sha256: sha(contents),
      after_sha256: inventoryAfter,
    },
    libreoffice,
    python,
    ...(setupError && { setup_error: setupError }),
    assets: watched.map(({ id, path, before_sha256, after_sha256 }) => ({
      id,
      path,
      before_sha256,
      after_sha256,
    })),
    integrity_errors: integrityErrors,
    cases: results,
  }, null, 2)}\n`);
  console.log(reportPath);

  if (
    setupError ||
    integrityErrors.length ||
    results.some(({ source_error, candidate_error, adoption_error }) =>
      source_error || candidate_error || adoption_error)
  ) {
    process.exitCode = 1;
  }
}

await main();
