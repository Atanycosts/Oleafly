import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { DocxRender } from "../../src/lib/docx-render";
import type { JournalState } from "../../src/lib/journal-workbench";
import { expect, test } from "../fixtures";
import { chooseDocxAction, createBlankProject } from "../helpers";
import {
  journalRequest,
  sha256,
  type Page,
} from "../helpers/word-manuscript-live";
import {
  openProjectDocx,
  placeWordCaret,
  retainedWordSource,
  saveProjectDocx,
  waitForWordDocument,
} from "../helpers/word-workspace";
import { scriptValue } from "../script-value";

const ENABLED = process.env.OLEAFLY_WORD_ROUNDTRIP === "1";
const INPUT_PATH = process.env.OLEAFLY_WORD_ROUNDTRIP_DOCX;
const EXPECTED_INPUT_SHA = process.env.OLEAFLY_WORD_ROUNDTRIP_SHA256;
const LABEL = process.env.OLEAFLY_WORD_ROUNDTRIP_LABEL ?? "real";
const CHECK_PDF = process.env.OLEAFLY_WORD_ROUNDTRIP_PDF === "1";
const MARKER = ` OLEAFLY_WORD_ROUNDTRIP_${Date.now()}`;

interface PackageComparison {
  sourceSha256: string;
  outputSha256: string;
  missingParts: string[];
  addedParts: string[];
  changedParts: string[];
  changedMedia: string[];
  changedBinaryParts: string[];
  changedRelationships: string[];
  changedXmlParts: string[];
  paragraphCount: { before: number; after: number };
  paragraphTextChanges: {
    index: number;
    paraId: string | null;
    before: string;
    after: string;
  }[];
  lostOrModifiedProtectedNodes: Record<string, Record<string, number>>;
  nodeCountChanges: Record<
    string,
    Record<string, { before: number; after: number }>
  >;
}

interface PackageInspection {
  paragraphs: Array<{
    paraId: string | null;
    text: string;
    plainBody: boolean;
  }>;
}

function workbenchProject(page: Page, projectId: string) {
  return journalRequest<JournalState>(page, "/api/state").then((state) =>
    state.projects.find((project) => project.project_id === projectId),
  );
}

function readPackage<T>(...paths: string[]): T {
  return JSON.parse(execFileSync(process.env.OLEAFLY_WORKBENCH_PYTHON!, [
    resolve("e2e/tests/docx-real-package.py"), ...paths,
  ], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })) as T;
}

function paintedPlainParagraphs(page: Page, candidates: string[]) {
  return page.evaluate<string[]>(`(() => {
    const candidates = new Set(${scriptValue(candidates)});
    return Array.from(document.querySelectorAll('[data-testid="docx-editor-surface"] .docx-paragraph-fragment'))
      .filter(node => candidates.has(node.textContent) && node.isContentEditable
        && node.checkVisibility() && !node.closest('.docx-table-fragment, .docx-table-cell'))
      .map(node => node.textContent);
  })()`);
}

function paragraphIdentityAudit(
  source: PackageInspection,
  exported: PackageInspection,
) {
  const sourceIds = source.paragraphs.map(({ paraId }) => paraId);
  const exportedIds = exported.paragraphs.map(({ paraId }) => paraId);
  const changed = sourceIds.flatMap((paraId, index) =>
    paraId !== null && exportedIds[index] !== paraId
      ? [{ index, source: paraId, exported: exportedIds[index] }]
      : []
  );
  const minted = exportedIds.flatMap((paraId, index) =>
    sourceIds[index] === null && paraId !== null
      ? [{ index, paraId }]
      : []
  );
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const paraId of exportedIds) {
    if (paraId === null) continue;
    if (seen.has(paraId)) duplicates.add(paraId);
    seen.add(paraId);
  }
  return {
    sourceIds,
    exportedIds,
    existingCount: sourceIds.filter((paraId) => paraId !== null).length,
    preservedExistingCount: sourceIds.filter(
      (paraId, index) => paraId !== null && exportedIds[index] === paraId,
    ).length,
    changed,
    minted,
    duplicates: [...duplicates],
  };
}

test("a real manuscript roundtrip saves and exports exact retained bytes", async ({
  tauriPage: page,
}, testInfo) => {
  test.skip(
    !ENABLED
      || !INPUT_PATH
      || !EXPECTED_INPUT_SHA
      || !process.env.OLEAFLY_WORKBENCH_PYTHON,
    "Set OLEAFLY_WORD_ROUNDTRIP=1 with an authorized DOCX, its SHA-256, and Workbench Python.",
  );
  test.setTimeout(900_000);
  const inputPath = resolve(INPUT_PATH!);
  const sourceBytes = new Uint8Array(await readFile(inputPath));
  const sourceSha256 = sha256(sourceBytes);
  expect(sourceSha256).toBe(EXPECTED_INPUT_SHA!.toLowerCase());
  const evidenceRoot = resolve(process.env.OLEAFLY_WORD_ROUNDTRIP_EVIDENCE_DIR ?? testInfo.outputPath("word-roundtrip"));
  await mkdir(evidenceRoot, { recursive: true });
  const evidenceDir = await mkdtemp(resolve(evidenceRoot, "run-"));
  const exportedPath = resolve(evidenceDir, "saved-export.docx");
  const comparisonPath = resolve(evidenceDir, "package-comparison.json");
  const reportPath = resolve(evidenceDir, "roundtrip-report.json");

  await page.evaluate(
    `import("/src/store/settings.ts").then(({ useSettingsStore }) => useSettingsStore.getState().setUiLocalePreference("en"))`,
  );
  await page.waitForFunction('document.documentElement.lang === "en"', 10_000);
  if (
    await page.evaluate<boolean>(
      `!!document.querySelector('[title="Back to library"]')`,
    )
  ) {
    await page.click('[title="Back to library"]');
  }
  await createBlankProject(
    page,
    `Word roundtrip ${LABEL} ${Date.now()}`,
  );
  await page.evaluate(
    `import("/src/store/compile.ts").then(m => m.useCompileStore.getState().setAutoCompile(false))`,
  );
  const appFilePath = `word-roundtrip-${LABEL}-${Date.now()}.docx`;
  const appProjectId = await saveProjectDocx(
    page,
    appFilePath,
    sourceBytes,
  );
  await openProjectDocx(page, appFilePath);
  const openedRead = await waitForWordDocument(
    page,
    (document) =>
      document.dirty === false && document.sourceSha256 === sourceSha256,
  );
  const opened = openedRead.document;
  await expect.poll(async () => {
    const project = await workbenchProject(page, opened.workbenchProjectId);
    return project
      ? { project_id: project.project_id, baseline_id: project.baseline_id }
      : null;
  }, { timeout: 120_000 }).toEqual({
    project_id: opened.workbenchProjectId,
    baseline_id: opened.baselineId,
  });
  const projectCopy = await page.evaluate<string>(
    `import("/src/lib/tauri.ts").then(m => m.readFileBase64(${scriptValue(appProjectId)}, ${scriptValue(appFilePath)}))`,
  );
  expect(sha256(Buffer.from(projectCopy, "base64"))).toBe(sourceSha256);

  const before = openedRead;
  const sourcePackage = readPackage<PackageInspection>(inputPath);
  const sourceHasParaIds = sourcePackage.paragraphs.some(
    ({ paraId }) => paraId !== null,
  );
  const sourceTextCounts = new Map<string, number>();
  for (const paragraph of sourcePackage.paragraphs) {
    sourceTextCounts.set(
      paragraph.text,
      (sourceTextCounts.get(paragraph.text) ?? 0) + 1,
    );
  }
  const candidates = sourcePackage.paragraphs
    .map((paragraph, sourceIndex) => ({ paragraph, sourceIndex }))
    .filter(({ paragraph }) =>
      paragraph.plainBody && paragraph.text.trim() === paragraph.text
      && paragraph.text.length >= 24
      && sourceTextCounts.get(paragraph.text) === 1
      && (!sourceHasParaIds || paragraph.paraId !== null)
    )
    .flatMap(({ paragraph, sourceIndex }) => {
      const matches = before.paragraphs.filter(({ text }) => text === paragraph.text);
      if (matches.length !== 1 || matches[0].atoms.length || matches[0].modelText !== paragraph.text
        || (sourceHasParaIds && matches[0].paraId !== paragraph.paraId)) return [];
      return [{ sourceIndex, source: paragraph, live: matches[0] }];
    });
  expect(candidates.length, "Expected an unambiguous editable body paragraph in source and live document").toBeGreaterThan(0);
  const candidateTexts = candidates.map(({ source }) => source.text);
  let target: typeof candidates[number] | undefined;
  await expect.poll(async () => {
    const painted = await paintedPlainParagraphs(page, candidateTexts);
    target = candidates.find(({ source }) => painted.filter((text) => text === source.text).length === 1);
    return !!target;
  }, { timeout: 120_000, message: "Wait for an editable source paragraph to be painted" }).toBe(true);
  const { sourceIndex: targetIndex, source: targetSource, live: targetLive } = target!;

  await placeWordCaret(page, targetSource.text, targetSource.text.length);
  await page.keyboard.insertText(MARKER);
  const edited = await waitForWordDocument(
    page,
    (document) =>
      document.sessionRevision > before.document.sessionRevision
      && document.dirty,
    60_000,
  );
  const editedTarget = edited.paragraphs.find(
    (paragraph) => paragraph.paragraphRef === targetLive.paragraphRef,
  );
  expect(editedTarget?.text).toBe(`${targetSource.text}${MARKER}`);
  await expect(page.getByTestId("docx-save-state")).toHaveText(
    "Unsaved changes",
    { timeout: 30_000 },
  );

  const save = page.getByTestId("docx-save");
  await expect(save).toBeEnabled({ timeout: 30_000 });
  await save.click();
  const savedRead = await waitForWordDocument(
    page,
    (document) =>
      document.dirty === false
      && document.sessionRevision === edited.document.sessionRevision
      && document.baselineId !== opened.baselineId,
    300_000,
  );
  const saved = savedRead.document;
  expect(saved.sourceSha256).not.toBe(sourceSha256);
  const retainedBytes = await retainedWordSource(page, saved);

  await page.evaluate(
    `window.__e2eSetNextSavePath(${scriptValue(exportedPath)})`,
  );
  await chooseDocxAction(page, "docx-download");
  await expect.poll(async () => {
    try {
      return sha256(await readFile(exportedPath));
    } catch {
      return null;
    }
  }, { timeout: 90_000 }).toBe(saved.sourceSha256);
  const exportedBytes = new Uint8Array(await readFile(exportedPath));
  expect(Buffer.from(exportedBytes).equals(Buffer.from(retainedBytes))).toBe(
    true,
  );
  expect(sha256(await readFile(inputPath))).toBe(sourceSha256);
  const projectCopyAfterSave = await page.evaluate<string>(
    `import("/src/lib/tauri.ts").then(m => m.readFileBase64(${scriptValue(appProjectId)}, ${scriptValue(appFilePath)}))`,
  );
  expect(
    sha256(Buffer.from(projectCopyAfterSave, "base64")),
  ).toBe(sourceSha256);

  const comparison = readPackage<PackageComparison>(inputPath, exportedPath);
  await writeFile(comparisonPath, JSON.stringify(comparison, null, 2));
  const exportedPackage = readPackage<PackageInspection>(exportedPath);
  const paragraphIdentity = paragraphIdentityAudit(
    sourcePackage,
    exportedPackage,
  );

  await page
    .locator('[data-testid="docx-workspace"] button[aria-label="Close"]')
    .click();
  await expect(page.getByTestId("docx-workspace")).toHaveCount(0, {
    timeout: 60_000,
  });
  await openProjectDocx(page, appFilePath);
  const reopenedRead = await waitForWordDocument(
    page,
    (document) =>
      document.dirty === false
      && document.baselineId === saved.baselineId
      && document.sourceSha256 === saved.sourceSha256,
  );
  const reopened = reopenedRead.document;
  expect(reopened.sessionId).not.toBe(saved.sessionId);
  expect(reopenedRead.paragraphs.filter(({ text }) => text === `${targetSource.text}${MARKER}`)).toHaveLength(1);
  const reopenedBytes = await retainedWordSource(page, reopened);
  expect(Buffer.from(reopenedBytes).equals(Buffer.from(exportedBytes))).toBe(
    true,
  );
  expect(sha256(await readFile(inputPath))).toBe(sourceSha256);

  let pdf: { path: string; bundleId: string; sha256: string; pages: number; renderer: string } | undefined;
  if (CHECK_PDF) {
    await chooseDocxAction(page, "docx-open-pdf");
    const preview = page.getByTestId("docx-render-preview");
    const viewer = preview.getByTestId("pdf-renderer");
    await expect(viewer).toHaveAttribute("data-pdf-state", "ready", { timeout: 120_000 });
    await expect(viewer.locator("canvas.pdf-canvas").first()).toBeVisible();
    await expect(preview.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current");
    const query = new URLSearchParams({ project_id: reopened.workbenchProjectId, baseline_id: reopened.baselineId });
    const route = `/api/derived-renders?${query}`;
    const listing = await journalRequest<{ derived_renders: DocxRender[] }>(page, route);
    expect(listing.derived_renders).toHaveLength(1);
    const [render] = listing.derived_renders;
    expect(render.manifest.source_sha256).toBe(reopened.sourceSha256);
    expect(render.manifest.layout).toBeDefined();
    const path = resolve(evidenceDir, "saved-export.pdf");
    await page.evaluate(`window.__e2eSetNextSavePath(${scriptValue(path)})`);
    await chooseDocxAction(page, "docx-export-pdf");
    await expect.poll(async () => {
      try {
        return sha256(await readFile(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    }, { timeout: 120_000 }).toBe(render.manifest.pdf_sha256);
    expect((await journalRequest<typeof listing>(page, route)).derived_renders.map(({ bundle_id }) => bundle_id))
      .toEqual([render.bundle_id]);
    pdf = {
      path, bundleId: render.bundle_id, sha256: render.manifest.pdf_sha256,
      pages: render.manifest.page_count, renderer: render.manifest.render_record.renderer_version,
    };
  }

  const report = {
    scope:
      "Native WebView edit through the real editor, application Save, toolbar Download with the E2E shell path picker, independent ZIP/XML comparison, close and reopen. No Word/WPS rendering or OS dialog interaction.",
    input: { path: inputPath, sha256: sourceSha256 },
    appProjectId,
    appFilePath,
    target: {
      sourceIndex: targetIndex,
      paragraphRef: targetLive.paragraphRef,
      sourceParaId: targetSource.paraId,
      liveParaId: targetLive.paraId,
      exportedParaId: exportedPackage.paragraphs[targetIndex].paraId,
      before: targetSource.text,
      after: editedTarget!.text,
    },
    paragraphIdentity,
    saved,
    export: {
      path: exportedPath,
      sha256: sha256(exportedBytes),
      retainedSha256: sha256(retainedBytes),
      exactBytes: Buffer.from(exportedBytes).equals(Buffer.from(retainedBytes)),
    },
    comparison,
    reopened,
    ...(pdf ? { pdf } : {}),
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2));

  const verify = expect.configure({ soft: true });
  verify(comparison.sourceSha256).toBe(sourceSha256);
  verify(comparison.outputSha256).toBe(saved.sourceSha256);
  verify(comparison.missingParts).toEqual([]);
  verify(comparison.addedParts).toEqual([]);
  verify(comparison.changedParts).toEqual(["word/document.xml"]);
  verify(comparison.changedBinaryParts).toEqual([]);
  verify(comparison.changedMedia).toEqual([]);
  verify(comparison.changedRelationships).toEqual([]);
  verify(comparison.changedXmlParts).toEqual(["word/document.xml"]);
  verify(comparison.paragraphCount.after).toBe(comparison.paragraphCount.before);
  verify(comparison.paragraphTextChanges).toEqual([{
    index: targetIndex, paraId: targetSource.paraId,
    before: targetSource.text, after: `${targetSource.text}${MARKER}`,
  }]);
  verify(comparison.lostOrModifiedProtectedNodes).toEqual({});
  verify(comparison.nodeCountChanges).toEqual({});
  verify(paragraphIdentity.changed).toEqual([]);
  verify(paragraphIdentity.duplicates).toEqual([]);
});
