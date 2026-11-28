import { readFileSync } from "node:fs";
import { strToU8, unzipSync, zipSync } from "fflate";
import type { TauriPage } from "@srsholmes/tauri-playwright";
import type { DocxDocumentRead } from "../../packages/ai-tools/src/tools";
import { expect, test } from "../fixtures";
import { createBlankProject, fillTextarea } from "../helpers";
import { live, sha256 } from "../helpers/word-manuscript-live";
import {
  openProjectDocx,
  placeWordCaret,
  retainedWordSource,
  saveProjectDocx,
  waitForWordDocument,
} from "../helpers/word-workspace";
import { scriptValue } from "../script-value";

type Page = TauriPage;

const FILE = "formula-caret.docx";
const BEFORE = "For \u{1D6FC}, insert the estimate ";
const AFTER = " and this suffix must stay after the symbol.";
const PARAGRAPH = `${BEFORE}${AFTER}`;
const SECOND = "The second paragraph remains untouched.";
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const M = "http://schemas.openxmlformats.org/officeDocument/2006/math";

const equationText = (JSON.parse(
  readFileSync(new URL("../../src/i18n/locales/en/researchTools.json", import.meta.url), "utf8"),
) as { docx: { equationTools: { insertAtCaret: string; results: string } } }).docx.equationTools;

function fixture(): Uint8Array {
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/document.xml": strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="${W}" xmlns:m="${M}"><w:body><w:p><w:r><w:t xml:space="preserve">${PARAGRAPH}</w:t></w:r></w:p><w:p><w:r><w:t>${SECOND}</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>`,
    ),
  }, { level: 6 });
}

function expectMathAnchor(read: DocxDocumentRead) {
  expect(read.totalParagraphs).toBe(2);
  expect(read.paragraphs).toHaveLength(2);
  const [paragraph, second] = read.paragraphs;
  expect(paragraph.modelText).toBe(`${BEFORE}\uFFFC${AFTER}`);
  expect(paragraph.modelText.slice(0, BEFORE.length)).toBe(BEFORE);
  expect(paragraph.modelText.slice(BEFORE.length + 1)).toBe(AFTER);
  expect(paragraph.atoms).toHaveLength(1);
  expect(paragraph.atoms[0]).toMatchObject({
    kind: "math",
    modelRange: { start: BEFORE.length, end: BEFORE.length + 1 },
    displayRange: { start: BEFORE.length, end: BEFORE.length + 1 },
  });
  expect(second.modelText).toBe(SECOND);
  expect(second.text).toBe(SECOND);
  expect(second.atoms).toEqual([]);
}

async function expectSavedOmml(page: Page, bytes: Uint8Array) {
  const xml = new TextDecoder().decode(unzipSync(bytes)["word/document.xml"]);
  const structure = await page.evaluate(`(() => {
    const word = ${scriptValue(W)};
    const math = ${scriptValue(M)};
    const doc = new DOMParser().parseFromString(${scriptValue(xml)}, "application/xml");
    const body = doc.getElementsByTagNameNS(word, "body")[0];
    if (!body) throw new Error("The retained main document has no Word body.");
    return {
      paragraphs: Array.from(body.children).filter(node => node.namespaceURI === word && node.localName === "p")
        .map(paragraph => Array.from(paragraph.getElementsByTagName("*"), node => {
          if (node.namespaceURI === word && node.localName === "t") return node.textContent;
          return node.namespaceURI === math && node.localName === "oMath" ? "\uFFFC" : "";
        }).join("")),
      equations: Array.from(body.getElementsByTagNameNS(math, "oMath"), equation =>
        Array.from(equation.getElementsByTagNameNS(math, "acc"), accent => ({
          mark: accent.getElementsByTagNameNS(math, "chr")[0]?.getAttributeNS(math, "val"),
          text: Array.from(accent.getElementsByTagNameNS(math, "t"), run => run.textContent).join(""),
        }))),
    };
  })()`);
  expect(structure).toEqual({
    paragraphs: [`${BEFORE}\uFFFC${AFTER}`, SECOND],
    equations: [[{ mark: "\u0302", text: "x" }]],
  });
}

test("toolbar equation saves native OMML at the interior UTF-16 caret and reopens intact", async ({
  tauriPage,
}) => {
  test.skip(!process.env.OLEAFLY_WORKBENCH_PYTHON, "Requires the local Workbench Python environment.");
  test.setTimeout(360_000);
  const page = tauriPage as Page;
  // No w:rFonts and no download setup: this path must stay independent of Calibri/Carlito.
  const bytes = fixture();
  const originalSha256 = sha256(bytes);
  await page.evaluate(
    `window.__oleaflyE2EImport('/src/store/settings.ts').then(({ useSettingsStore }) => useSettingsStore.getState().setUiLocalePreference('en'))`,
  );
  if (await page.evaluate<boolean>(`!!document.querySelector('[title="Back to library"]')`)) {
    await page.click('[title="Back to library"]');
  }
  await createBlankProject(page, `Word equation caret ${Date.now()}`);
  await page.evaluate(
    `window.__oleaflyE2EImport('/src/store/compile.ts').then(m => m.useCompileStore.getState().setAutoCompile(false))`,
  );
  const projectId = await saveProjectDocx(page, FILE, bytes);
  await openProjectDocx(page, FILE);
  const opened = await waitForWordDocument(page, (document) =>
    document.dirty === false && document.sourceSha256 === originalSha256);

  const paragraph = page.locator('[data-testid="docx-editor-surface"] .docx-paragraph-fragment')
    .filter({ hasText: PARAGRAPH }).first();
  await expect(paragraph).toBeVisible({ timeout: 120_000 });
  expect(BEFORE.length).toBe(Array.from(BEFORE).length + 1);
  await placeWordCaret(page, PARAGRAPH, BEFORE.length);

  const sigma = page.locator(
    '[data-testid="docx-formatting-tools"] [data-testid="docx-open-equation"]',
  );
  await expect(sigma).toBeVisible();
  await expect(sigma).toBeEnabled({ timeout: 30_000 });
  await sigma.click();
  await expect(page.getByTestId("docx-equation-panel")).toBeVisible({ timeout: 30_000 });
  await expect.poll(
    () => page.evaluate<boolean>(`document.activeElement?.id === 'docx-equation-latex'`),
    { timeout: 30_000 },
  ).toBe(true);
  await expect(page.getByTestId("docx-equation-position")).toHaveText(equationText.insertAtCaret);

  await fillTextarea(page, "#docx-equation-latex", "\\hat{x}");
  await expect(page.locator("#docx-equation-latex")).toHaveValue("\\hat{x}");
  await expect(page.getByTestId("docx-equation-preview")).toBeVisible();
  const insert = page.getByTestId("docx-equation-write");
  await expect(insert).toBeEnabled();
  await insert.click();
  await expect(page.getByTestId("docx-equation-result")).toContainText(
    equationText.results,
    { timeout: 120_000 },
  );
  await expect.poll(async () => {
    const current = await live(page);
    try {
      expectMathAnchor(current);
      return true;
    } catch {
      return false;
    }
  }, { timeout: 120_000 }).toBe(true);
  const inserted = await live(page);
  expectMathAnchor(inserted);
  expect(inserted.document.sessionId).toBe(opened.document.sessionId);
  expect(inserted.document.dirty).toBe(true);
  await expect(page.locator('[data-testid="docx-editor-surface"] .docx-equation-accent.docx-equation-text')
    .filter({ hasText: "\u02c6" })).toBeVisible();

  const save = page.getByTestId("docx-save");
  await expect(save).toBeEnabled({ timeout: 30_000 });
  await save.click();
  await expect.poll(() => live(page).then((current) => current.document.dirty), {
    timeout: 120_000,
  }).toBe(false);
  const saved = await live(page);
  expect(saved.document.baselineId).not.toBe(opened.document.baselineId);
  const savedBytes = await retainedWordSource(page, saved.document);
  expect(saved.document.sourceSha256).not.toBe(originalSha256);
  await expectSavedOmml(page, savedBytes);

  await page.locator('[data-testid="docx-workspace"] button[aria-label="Close"]').click();
  await expect(page.getByTestId("docx-workspace")).toHaveCount(0, { timeout: 30_000 });
  await openProjectDocx(page, FILE);
  const reopened = await waitForWordDocument(page, (document) =>
    document.dirty === false && document.sourceSha256 === saved.document.sourceSha256);
  expect(reopened.document.baselineId).toBe(saved.document.baselineId);
  expectMathAnchor(reopened);
  const reopenedBytes = await retainedWordSource(page, reopened.document);
  expect(sha256(reopenedBytes)).toBe(sha256(savedBytes));
  await expectSavedOmml(page, reopenedBytes);

  await retainedWordSource(page, opened.document);
  const projectBytes = await page.evaluate<string>(
    `window.__oleaflyE2EImport('/src/lib/tauri.ts').then(m => m.readFileBase64(${scriptValue(projectId)}, ${scriptValue(FILE)}))`,
  );
  expect(sha256(Buffer.from(projectBytes, "base64"))).toBe(originalSha256);

  await page.locator('[data-testid="docx-workspace"] button[aria-label="Close"]').click();
  await expect(page.getByTestId("docx-workspace")).toHaveCount(0, { timeout: 30_000 });
});
