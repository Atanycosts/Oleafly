import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type {
  DocxDocumentRead,
  DocxSaveResult,
  DocxTextRangeReplaceResult,
} from "../../packages/ai-tools/src/tools";
import { expect, test } from "../fixtures";
import { createBlankProject, fillTextarea, openRailTab, waitLong } from "../helpers";
import { live, sha256 } from "../helpers/word-manuscript-live";
import { openProjectDocx, retainedWordSource, saveProjectDocx, waitForWordDocument } from "../helpers/word-workspace";
import { startMockAiServer } from "../mock-ai-server";
import { scriptValue } from "../script-value";

const PATH = "word-turn.docx";
const PROVIDER = "word-turn-fixture";
const MODEL = "gpt/gpt-6.1-sol";
const COMPOSER = 'textarea[placeholder*="Ask AI"]';
const COMPLETE = "WORD_TURN_COMPLETE";
const SCRIPT_ERROR = "WORD_TURN_SCRIPT_ERROR";
const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const WORD_2010_NS = "http://schemas.microsoft.com/office/word/2010/wordml";
const ORIGINAL = ["First edit needs approval.", "Second edit uses turn approval.", "Third edit waits for revocation."];
const EDITED = ["The first edit was applied.", "The second edit was automatic.", "The third edit was confirmed separately."];

function manuscript() {
  const paragraphs = ORIGINAL.map((text, index) =>
    `<w:p w14:paraId="1A2B3C0${index + 1}"><w:r><w:t>${text}</w:t></w:r></w:p>`).join("");
  return zipSync({
    "[Content_Types].xml": strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    "_rels/.rels": strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    "word/document.xml": strToU8(`<w:document xmlns:w="${WORD_NS}" xmlns:w14="${WORD_2010_NS}"><w:body>${paragraphs}<w:sectPr/></w:body></w:document>`),
  });
}

function payloads(request: Record<string, unknown>): unknown[] {
  const messages = request.messages as { role: string; content: string }[];
  return messages.filter((message) => message.role === "tool").map((message) => {
    const body = JSON.parse(message.content);
    if (!Array.isArray(body.content)) return body;
    expect(body.isError).not.toBe(true);
    return JSON.parse(body.content.find((entry: { type: string }) => entry.type === "text").text);
  });
}

test("applies Word edits for one turn, pauses for Save, and asks again after revocation", async ({ tauriPage: page }) => {
  test.skip(!process.env.OLEAFLY_WORKBENCH_PYTHON, "Requires the local Workbench Python environment.");
  test.setTimeout(600_000);
  await page.evaluate(
    `import("/src/store/settings.ts").then(({ useSettingsStore }) => useSettingsStore.getState().setUiLocalePreference("en"))`,
  );
  await page.waitForFunction('document.documentElement.lang === "en"', 10_000);
  if (await page.locator('[title="Back to library"]').count()) await page.click('[title="Back to library"]');
  await createBlankProject(page, `Word turn approval ${Date.now()}`);
  const original = manuscript();
  const originalSha = sha256(original);
  const appProject = await saveProjectDocx(page, PATH, original);
  await openProjectDocx(page, PATH);
  const opened = await waitForWordDocument(page, (document) => !document.dirty && document.sourceSha256 === originalSha);
  const { sessionId } = opened.document;
  const refs = ORIGINAL.map((text) => opened.paragraphs.find((paragraph) => paragraph.text === text)?.paragraphRef);
  expect(refs).toEqual(ORIGINAL.map(() => expect.any(String)));
  const currentTexts = async () => {
    const read = await live(page);
    expect(read.document.sessionId).toBe(sessionId);
    return refs.map((ref) => read.paragraphs.find((paragraph) => paragraph.paragraphRef === ref)?.text);
  };
  const readSource = () => page.evaluate<string>(
    `import("/src/lib/tauri.ts").then(m => m.readFileBase64(${scriptValue(appProject)}, ${scriptValue(PATH)}))`,
  );

  const server = await startMockAiServer();
  let resumeAfterRevocation!: () => void;
  const revocation = new Promise<void>((resolve) => { resumeAfterRevocation = resolve; });
  let scriptError: string | undefined;
  let receipts: unknown[] = [];
  try {
    const provider = { id: PROVIDER, name: "Scripted Word turn", baseURL: `${server.url}/v1`, keyOptional: true };
    const model = { id: MODEL, name: MODEL, enabled: true, source: "user" };
    await page.evaluate(`import("/src/lib/tauri.ts").then(async api => {
      const config = await api.getConfig();
      const next = {
        ...config,
        ai_provider: ${scriptValue(PROVIDER)},
        ai_model: ${scriptValue(MODEL)},
        ai_custom_providers: [
          ...(config.ai_custom_providers ?? []).filter(p => p.id !== ${scriptValue(PROVIDER)}),
          ${scriptValue(provider)},
        ],
        ai_provider_models: { ...config.ai_provider_models, [${scriptValue(PROVIDER)}]: [${scriptValue(model)}] },
      };
      await api.setConfig(next);
      window.dispatchEvent(new CustomEvent('oleafly:ai-config-changed', { detail: next }));
    })`);
    await openRailTab(page, "Research Assistant");
    const mode = page.locator(".ai-composer-approval-trigger");
    await mode.click();
    await page.click('button[aria-label="Ask for approval"]');

    const write = (read: DocxDocumentRead, index: number, revision: number) => {
      expect(read.document.sessionId).toBe(sessionId);
      const paragraph = read.paragraphs.find((item) => item.paragraphRef === refs[index])!;
      expect(paragraph.modelText).toBe(ORIGINAL[index]);
      return { name: "replace_docx_text_range", args: {
        session_id: sessionId, paragraph_ref: paragraph.paragraphRef, expected_revision: revision,
        range: { start: 0, end: paragraph.modelText.length }, expected_text: paragraph.modelText, replacement: EDITED[index],
      } };
    };
    const writeReceipt = (index: number) => {
      const result = receipts[index] as DocxTextRangeReplaceResult;
      expect(result).toMatchObject({ ok: true, changed: true, document: { sessionId, dirty: true } });
      return result.document.sessionRevision;
    };
    const save = (revision: number) => ({ name: "save_docx_document", args: { session_id: sessionId, expected_revision: revision } });
    server.setResponder(async (request) => {
      try {
        receipts = payloads(request);
        const read = receipts[0] as DocxDocumentRead;
        switch (receipts.length) {
          case 0: return { name: "read_docx_document", args: { session_id: sessionId } };
          case 1: return write(read, 0, read.document.sessionRevision);
          case 2: return write(read, 1, writeReceipt(1));
          case 3: return save(writeReceipt(2));
          case 4:
            expect(receipts[3]).toMatchObject({ declined: true });
            await revocation;
            return write(read, 2, writeReceipt(2));
          case 5: return save(writeReceipt(4));
          case 6: return COMPLETE;
          default: throw new Error(`Unexpected number of tool replies: ${receipts.length}`);
        }
      } catch (error) {
        scriptError = String(error);
        return SCRIPT_ERROR;
      }
    });
    await fillTextarea(page, COMPOSER, "Apply three edits to the open Word draft and ask before saving.");
    await page.press(COMPOSER, "Enter");

    const card = page.locator('[role="alertdialog"]');
    const grant = page.getByTestId("tool-confirm-approve-word-turn");
    const revoke = page.getByTestId("tool-confirm-revoke-word-turn");
    const apply = page.getByTestId("tool-confirm-approve");
    const wordReview = page.getByTestId("docx-workspace").getByTestId("docx-edit-approval");
    await expect(wordReview.getByTestId("tool-confirm-approve-word-turn")).toBeVisible({ timeout: 120_000 });
    await expect(apply).toHaveCount(1);
    await expect(wordReview.locator("del").first()).toBeVisible();
    await expect(wordReview.locator("ins").first()).toBeVisible();
    await expect(wordReview.getByTestId("tool-confirm-docx-paragraph")).toHaveText(refs[0]!);
    await page.getByTestId("tool-confirm-open-word-review").click();
    await expect(page.locator("[data-docx-anchor-highlight]").first()).toBeVisible();
    await grant.click();

    await expect(apply).toHaveAttribute("aria-label", "Save", { timeout: 120_000 });
    await expect(wordReview).toHaveCount(0);
    await expect(revoke).toBeVisible();
    await expect(grant).toHaveCount(0);
    expect(await currentTexts()).toEqual([EDITED[0], EDITED[1], ORIGINAL[2]]);
    expect((await live(page)).document).toMatchObject({ baselineId: opened.document.baselineId, dirty: true });
    await page.getByTestId("tool-confirm-reject").click();
    await expect(card).toHaveCount(0);
    await expect(revoke).toBeVisible();
    await revoke.click();
    await expect(revoke).toHaveCount(0);
    resumeAfterRevocation();

    await expect(apply).toHaveAttribute("aria-label", "Apply", { timeout: 120_000 });
    await expect(grant).toHaveCount(0);
    await expect(wordReview.getByTestId("tool-confirm-docx-paragraph")).toHaveText(refs[2]!);
    expect(await currentTexts()).toEqual([EDITED[0], EDITED[1], ORIGINAL[2]]);
    await apply.click();
    await expect(apply).toHaveAttribute("aria-label", "Save", { timeout: 120_000 });
    await apply.click();
    await waitLong(page, `document.body.innerText.includes(${scriptValue(COMPLETE)}) || document.body.innerText.includes(${scriptValue(SCRIPT_ERROR)})`, 120_000);
    expect(scriptError).toBeUndefined();

    const saved = (await live(page)).document;
    expect(saved.baselineId).not.toBe(opened.document.baselineId);
    expect(saved.sourceSha256).not.toBe(originalSha);
    expect(saved.dirty).toBe(false);
    expect(await currentTexts()).toEqual(EDITED);
    const receipt = receipts[5] as DocxSaveResult;
    expect(receipt).toMatchObject({
      baselineId: saved.baselineId, sourceSha256: saved.sourceSha256, revision: saved.sessionRevision,
      document: { sessionId, baselineId: saved.baselineId, dirty: false },
    });
    const retained = await retainedWordSource(page, saved);
    const content = strFromU8(unzipSync(retained)["word/document.xml"]);
    const retainedParagraphs = await page.evaluate<{ id: string | null; text: string }[]>(`(() => {
      const word = ${scriptValue(WORD_NS)};
      const xml = new DOMParser().parseFromString(${scriptValue(content)}, "application/xml");
      const body = xml.getElementsByTagNameNS(word, "body")[0];
      return Array.from(body.children).filter(node => node.namespaceURI === word && node.localName === "p").map(node => ({
        id: node.getAttributeNS(${scriptValue(WORD_2010_NS)}, "paraId"),
        text: Array.from(node.getElementsByTagNameNS(word, "t"), run => run.textContent).join(""),
      }));
    })()`);
    expect(retainedParagraphs).toEqual(EDITED.map((text, index) => ({ id: `1A2B3C0${index + 1}`, text })));
    expect(sha256(Buffer.from(await readSource(), "base64"))).toBe(originalSha);
  } finally {
    resumeAfterRevocation();
    await server.close();
  }
});
