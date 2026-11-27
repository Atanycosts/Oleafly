import { tauriExpect as expect } from "@srsholmes/tauri-playwright";
import type { DocxDocumentRead } from "../../packages/ai-tools/src/tools";
import { openRailTab } from "../helpers";
import { scriptValue } from "../script-value";
import { journalRequest, live, sha256, type Page } from "./word-manuscript-live";

export async function saveProjectDocx(page: Page, path: string, bytes: Uint8Array): Promise<string> {
  return page.evaluate<string>(`Promise.all([
    import("/src/store/files.ts"), import("/src/lib/tauri.ts"),
  ]).then(async ([{ useFilesStore }, api]) => {
    const files = useFilesStore.getState();
    await api.saveFileBase64(files.projectId, ${scriptValue(path)}, ${scriptValue(Buffer.from(bytes).toString("base64"))});
    await files.refreshTree();
    return files.projectId;
  })`);
}

export async function openProjectDocx(page: Page, path: string, timeout = 120_000) {
  await openRailTab(page, "Explorer");
  await page.locator(`[role="treeitem"][data-path=${JSON.stringify(path)}]`).click();
  await expect(page.getByTestId("docx-editor-surface")).toBeVisible({ timeout });
}

export async function waitForWordDocument(
  page: Page,
  matches: (document: DocxDocumentRead["document"]) => boolean,
  timeout = 120_000,
): Promise<DocxDocumentRead> {
  let result: DocxDocumentRead | undefined;
  await expect.poll(async () => {
    const read = await live(page).catch(() => undefined);
    if (!read || !matches(read.document)) return false;
    result = read;
    return true;
  }, { timeout }).toBe(true);
  if (!result) throw new Error("The live Word session did not match.");
  return result;
}

export async function retainedWordSource(page: Page, document: DocxDocumentRead["document"]): Promise<Uint8Array> {
  const query = new URLSearchParams({ project_id: document.workbenchProjectId, baseline_id: document.baselineId });
  const source = await journalRequest<{ content_base64: string; source_sha256: string }>(page, `/api/manuscript-source?${query}`);
  const bytes = Buffer.from(source.content_base64, "base64");
  expect(source.source_sha256).toBe(document.sourceSha256);
  expect(sha256(bytes)).toBe(document.sourceSha256);
  return bytes;
}

function wordParagraphScript(text: string) {
  return `Array.from(document.querySelectorAll('[data-testid="docx-editor-surface"] .docx-paragraph-fragment'))
    .filter(node => node.textContent === ${scriptValue(text)})`;
}

export function readWordCaret(page: Page, paragraphText: string) {
  return page.evaluate<{ paragraphId: string | null; offset: number } | null>(`(() => {
    const [fragment, duplicate] = ${wordParagraphScript(paragraphText)};
    const editable = fragment?.closest('[contenteditable="true"]');
    if (!editable || duplicate || document.activeElement !== editable) return null;
    const selection = window.getSelection();
    if (!selection?.isCollapsed || selection.rangeCount !== 1 || !fragment.contains(selection.focusNode)) return null;
    const range = document.createRange();
    range.setStart(fragment, 0);
    range.setEnd(selection.focusNode, selection.focusOffset);
    return { paragraphId: fragment.getAttribute('data-paragraph-id'), offset: range.toString().length };
  })()`);
}

export async function placeWordCaret(page: Page, paragraphText: string, offset: number) {
  if (offset < 0 || offset > paragraphText.length) throw new Error("Invalid Word caret offset.");
  const prefix = paragraphText.slice(0, offset).trimEnd();
  const glyph = Array.from(prefix).at(-1) ?? Array.from(paragraphText)[0];
  if (!glyph) throw new Error("No rendered text to place the Word caret.");
  const start = prefix.length ? prefix.length - glyph.length : 0;
  await page.evaluate(`(async () => {
    const [fragment, duplicate] = ${wordParagraphScript(paragraphText)};
    if (!fragment || duplicate) throw new Error('Expected one rendered Word paragraph.');
    fragment.scrollIntoView({ block: 'center', inline: 'nearest' });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT);
    let remaining = ${start};
    let text = walker.nextNode();
    while (text && remaining >= text.length) {
      remaining -= text.length;
      text = walker.nextNode();
    }
    if (!text) throw new Error('The Word caret glyph is not rendered.');
    const range = document.createRange();
    range.setStart(text, remaining);
    range.setEnd(text, remaining + ${glyph.length});
    const rect = range.getBoundingClientRect();
    const inset = Math.min(1, rect.width / 4);
    const clientX = ${prefix.length === 0} ? rect.left + inset : rect.right - inset;
    const clientY = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(clientX, clientY);
    if (!hit || !fragment.contains(hit)) throw new Error('Word caret glyph is obscured.');
    const event = { clientX, clientY, bubbles: true, cancelable: true, button: 0 };
    const pointer = { ...event, pointerType: 'mouse', pointerId: 1, isPrimary: true };
    hit.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
    hit.dispatchEvent(new MouseEvent('mousedown', { ...event, buttons: 1 }));
    hit.dispatchEvent(new PointerEvent('pointerup', pointer));
    hit.dispatchEvent(new MouseEvent('mouseup', event));
    hit.dispatchEvent(new MouseEvent('click', event));
  })()`);
  await expect.poll(() => readWordCaret(page, paragraphText)).not.toBeNull();
  let caret = (await readWordCaret(page, paragraphText))!;
  const paragraphId = caret.paragraphId;
  for (let step = 0; step < 16 && caret.offset !== offset; step += 1) {
    const previous = caret.offset;
    await page.keyboard.press(previous < offset ? "ArrowRight" : "ArrowLeft");
    await expect.poll(async () => {
      const next = await readWordCaret(page, paragraphText);
      if (!next || next.paragraphId !== paragraphId || next.offset === previous) return false;
      caret = next;
      return true;
    }).toBe(true);
  }
  expect(caret.offset).toBe(offset);
}
