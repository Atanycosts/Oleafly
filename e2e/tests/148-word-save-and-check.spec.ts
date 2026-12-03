import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { BrowserPageAdapter, TauriPage } from "@srsholmes/tauri-playwright";
import type {
  JournalCheck,
  JournalState,
  JournalWorld,
} from "../../src/lib/journal-workbench";
import { expect, test } from "../fixtures";
import {
  createBlankProject,
  DOCX_TEXT,
  openRailTab,
} from "../helpers";
import {
  journalRequest,
  live,
  sha256,
} from "../helpers/word-manuscript-live";
import {
  openProjectDocx,
  placeWordCaret,
  retainedWordSource,
  saveProjectDocx,
  waitForWordDocument,
} from "../helpers/word-workspace";
import { scriptValue } from "../script-value";

const CHECK_PATH = "word-save-check.docx";
const FIRST_PARAGRAPH = "The saved check follows a real editor edit.";
const SECOND_PARAGRAPH = "This paragraph stays unchanged.";
const EDIT_MARKER = " WEBVIEW_CHECK_EDIT";
const UNSAVED = "Unsaved changes";

type Page = TauriPage | BrowserPageAdapter;

function fixture(firstParagraph = FIRST_PARAGRAPH, marginTop = 1440): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/_rels/document.xml.rels": strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
    ),
    "word/document.xml": strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body><w:p w14:paraId="4F1A2B01"><w:r><w:t>${firstParagraph}</w:t></w:r></w:p><w:p w14:paraId="4F1A2B02"><w:r><w:t>${SECOND_PARAGRAPH}</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${marginTop}" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>`,
    ),
  });
}

async function createTemplateForCheck(page: Page, journalName: string, bytes: Uint8Array) {
  return page.evaluate<JournalWorld>(
    `Promise.all([import("/src/lib/journal-workbench.ts"), import("/src/lib/docx-template-client.ts")]).then(async ([workbench, template]) => {
      await workbench.connectJournalWorkbench();
      const bytes = Uint8Array.from(atob(${scriptValue(Buffer.from(bytes).toString("base64"))}), char => char.charCodeAt(0));
      return template.importJournalTemplate(new File([bytes], "format-check-template.docx"), {
        journal_id: ${scriptValue(`check-state-${Date.now()}`)},
        journal_name: ${scriptValue(journalName)},
        article_type: "research_article",
        stage: "initial_submission",
        language: "en",
      });
    })`,
  );
}

async function selectJournalValue(
  page: Page,
  selector: string,
  value: string,
) {
  const select = page.locator(selector);
  await expect(select).toBeVisible({ timeout: 120_000 });
  await expect(select).toBeEnabled({ timeout: 120_000 });
  await expect(select.locator(`option[value="${value}"]`)).toHaveCount(1, {
    timeout: 120_000,
  });
  if (await select.inputValue() === value) {
    await page.evaluate(
      `(() => {
        const select = document.querySelector(${scriptValue(selector)});
        if (!select) throw new Error("Missing Journal select");
        select.dispatchEvent(new Event("change", { bubbles: true }));
      })()`,
    );
  } else {
    await select.selectOption(value);
  }
  await expect(select).toHaveValue(value);
}

async function selectTemplateForOpenDocument(
  page: Page,
  workbenchProjectId: string,
  worldVersionId: string,
) {
  await openRailTab(page, "Journal checks");
  const panel = page.getByTestId("journal-checks-panel");
  await expect(panel).toBeVisible({ timeout: 120_000 });
  const refresh = panel.locator(
    'button[aria-label="Refresh journal checks"]',
  );
  await expect(refresh).toBeEnabled({ timeout: 120_000 });
  await refresh.click();
  await expect(panel).toHaveAttribute("aria-busy", "false", {
    timeout: 120_000,
  });
  await selectJournalValue(
    page,
    '[data-testid="journal-checks-panel"] select',
    workbenchProjectId,
  );
  await expect(panel).toHaveAttribute("aria-busy", "false", {
    timeout: 120_000,
  });
  await selectJournalValue(
    page,
    '[data-testid="journal-world-select"]',
    worldVersionId,
  );
  await expect(panel).toHaveAttribute("aria-busy", "false", {
    timeout: 120_000,
  });
  await page.locator('[data-testid="workspace-word-tab"] button').first().click();
  await expect(page.getByTestId("docx-workspace")).toBeVisible({
    timeout: 120_000,
  });
}

function latestCheck(page: Page, projectId: string) {
  return journalRequest<JournalState>(page, "/api/state").then((state) =>
    state.projects.find((project) => project.project_id === projectId)
      ?.latest_check ?? null,
  );
}

function checkHistory(page: Page, projectId: string) {
  return journalRequest<{ checks: JournalCheck[] }>(
    page,
    `/api/history?project_id=${encodeURIComponent(projectId)}`,
  );
}

test("Word checks an explicitly saved WebView edit and reuses the current check", async ({
  tauriPage: page,
}) => {
  test.skip(
    !process.env.OLEAFLY_WORKBENCH_PYTHON,
    "Requires the local Workbench Python environment.",
  );
  test.setTimeout(600_000);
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
  await createBlankProject(page, `Word save and check ${Date.now()}`);
  await page.evaluate(
    `import("/src/store/compile.ts").then(m => m.useCompileStore.getState().setAutoCompile(false))`,
  );
  await saveProjectDocx(page, CHECK_PATH, fixture());
  await openProjectDocx(page, CHECK_PATH);
  const openedRead = await waitForWordDocument(
    page,
    (document) => document.dirty === false,
  );
  const opened = openedRead.document;

  const save = page.getByTestId("docx-save");
  const check = page.getByTestId("docx-check");
  const saveState = page.getByTestId("docx-save-state");
  await expect(saveState).toHaveText(DOCX_TEXT.saved);
  await expect(save).toHaveText(DOCX_TEXT.save);
  await expect(check).toHaveText(DOCX_TEXT.check);
  await expect(check).toHaveAttribute("data-check-state", "none");

  const template = fixture("This is the formatting template.", 2160);
  const templateSha256 = sha256(template);
  const world = await createTemplateForCheck(
    page,
    `Check state journal ${Date.now()}`,
    template,
  );
  expect(world.template).toMatchObject({ source_sha256: templateSha256 });
  await selectTemplateForOpenDocument(
    page,
    opened.workbenchProjectId,
    world.version_id,
  );
  await expect(check).toHaveAttribute("data-check-state", "none");
  await expect(check).toBeEnabled();

  await check.click();
  const results = page.getByTestId("docx-check-results");
  await expect(results).toHaveAttribute("data-state", "current", { timeout: 300_000 });
  await expect(results.getByTestId("docx-finding-browser")).toBeVisible();
  await expect(page.getByTestId("docx-editor-surface")).toBeVisible();
  const first = await latestCheck(page, opened.workbenchProjectId);
  expect(first).not.toBeNull();
  const firstRecord = await journalRequest<JournalCheck>(
    page,
    `/api/check?check_id=${encodeURIComponent(first!.check_id)}`,
  );
  expect(firstRecord).toMatchObject({
    project_id: opened.workbenchProjectId,
    baseline_id: opened.baselineId,
    world_version_id: world.version_id,
    world: { template: { source_sha256: templateSha256 } },
    template_comparison: { source_sha256: opened.sourceSha256 },
    validity: "CURRENT",
  });
  await expect.poll(async () =>
    (await checkHistory(page, opened.workbenchProjectId)).checks.length,
  ).toBe(1);

  const paragraph = page
    .locator(
      '[data-testid="docx-editor-surface"] .docx-paragraph-fragment',
    )
    .filter({ hasText: FIRST_PARAGRAPH })
    .first();
  await expect(paragraph).toBeVisible({ timeout: 30_000 });
  const beforeEdit = await live(page);
  const target = beforeEdit.paragraphs.find(
    (candidate) => candidate.text === FIRST_PARAGRAPH,
  );
  expect(target).toBeTruthy();
  await placeWordCaret(page, FIRST_PARAGRAPH, FIRST_PARAGRAPH.length);
  await page.keyboard.insertText(EDIT_MARKER);
  const edited = await waitForWordDocument(
    page,
    (document) =>
      document.sessionRevision > beforeEdit.document.sessionRevision
      && document.dirty,
    30_000,
  );
  expect(
    edited.paragraphs.find(
      (candidate) => candidate.paragraphRef === target!.paragraphRef,
    )?.text,
  ).toBe(`${FIRST_PARAGRAPH}${EDIT_MARKER}`);
  await expect(saveState).toHaveText(UNSAVED, { timeout: 30_000 });
  await expect(check).toHaveAttribute("data-check-state", "earlier");
  await expect(check).toBeEnabled();

  await check.click();
  await expect(page.getByTestId("docx-workspace").getByRole("alert").filter({ hasText: DOCX_TEXT.checkSaveFirst })).toBeVisible();
  await expect(saveState).toHaveText(UNSAVED);
  expect((await latestCheck(page, opened.workbenchProjectId))?.check_id).toBe(first!.check_id);
  expect((await live(page)).document.baselineId).toBe(opened.baselineId);
  await save.click();
  await expect(saveState).toHaveText(DOCX_TEXT.saved, { timeout: 300_000 });
  await expect(check).toBeEnabled({ timeout: 30_000 });
  await check.click();
  await expect.poll(async () => {
    const result = await latestCheck(page, opened.workbenchProjectId);
    return result?.check_id !== first!.check_id && result?.validity === "CURRENT";
  }, { timeout: 300_000 }).toBe(true);
  await expect(results).toHaveAttribute("data-state", "current", { timeout: 120_000 });
  await expect(page.getByTestId("docx-editor-surface")).toBeVisible();
  const second = await latestCheck(page, opened.workbenchProjectId);
  expect(second).not.toBeNull();
  expect(second!.check_id).not.toBe(first!.check_id);
  expect(second!.baseline_id).not.toBe(first!.baseline_id);
  expect(second!.world_version_id).toBe(world.version_id);
  const secondRecord = await journalRequest<JournalCheck>(
    page,
    `/api/check?check_id=${encodeURIComponent(second!.check_id)}`,
  );
  expect(secondRecord).toMatchObject({
    project_id: opened.workbenchProjectId,
    baseline_id: second!.baseline_id,
    world_version_id: world.version_id,
    world: { template: { source_sha256: templateSha256 } },
    validity: "CURRENT",
  });
  await expect.poll(async () =>
    (await checkHistory(page, opened.workbenchProjectId)).checks.length,
  ).toBe(2);
  const savedRead = await waitForWordDocument(
    page,
    (document) =>
      document.dirty === false
      && document.baselineId === second!.baseline_id,
    120_000,
  );
  const saved = savedRead.document;
  expect(saved.sourceSha256).not.toBe(opened.sourceSha256);
  expect(secondRecord.template_comparison).toMatchObject({ source_sha256: saved.sourceSha256 });
  await expect(saveState).toHaveText(DOCX_TEXT.saved);
  const retainedBytes = await retainedWordSource(page, saved);
  expect(sha256(retainedBytes)).toBe(saved.sourceSha256);
  expect(
    strFromU8(unzipSync(retainedBytes)["word/document.xml"]),
  ).toContain(`${FIRST_PARAGRAPH}${EDIT_MARKER}`);

  await expect(check).toHaveAttribute("data-check-state", "current");
  await check.click();
  await expect(results).toHaveAttribute("data-state", "current", { timeout: 120_000 });
  await expect(page.getByTestId("docx-editor-surface")).toBeVisible();
  expect(await latestCheck(page, opened.workbenchProjectId)).toMatchObject({
    check_id: second!.check_id,
    baseline_id: second!.baseline_id,
    world_version_id: world.version_id,
  });
  await expect.poll(async () =>
    (await checkHistory(page, opened.workbenchProjectId)).checks.length,
  ).toBe(2);
});
