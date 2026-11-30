import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import type { TauriPage } from "@srsholmes/tauri-playwright";
import type { DocxDocumentRead } from "../../packages/ai-tools/src/tools";
import type { DocxRender } from "../../src/lib/docx-render";
import type { JournalComponent, JournalWorld } from "../../src/lib/journal-workbench";
import { test, expect } from "../fixtures";
import { chooseDocxAction, createBlankProject, expectJournalPanelReady, openRailTab, openSettings } from "../helpers";
import { placeWordCaret, readWordCaret } from "../helpers/word-workspace";
import { scriptValue } from "../script-value";

const enabled = process.env.OLEAFLY_DOCX_FONT_LAYOUT === "1";
const input = process.env.OLEAFLY_REAL_DOCX;
const inputHash = process.env.OLEAFLY_REAL_DOCX_SHA256;
const microsoftCache = process.env.OLEAFLY_DOCX_MICROSOFT_FONT_CACHE === "1";
const run = process.env.OLEAFLY_DOCX_RECOVERY_RUN;
const dataDir = process.env.OLEAFLY_DATA_DIR;
const python = process.env.OLEAFLY_WORKBENCH_PYTHON ?? resolve("services/research-workbench/.venv/bin/python");
type Page = TauriPage;
const workingFontsPanel = '[data-testid="docx-workspace"] [data-testid="docx-fonts-panel"]';
const PT_SERIF_REGULAR_SHA256 = "a4951fade06ff8f09b7673aa81ffb65a8cd409e24d3289a6dc670bc4dda2557a";
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const output = (name: string) => resolve(run!, name);
const exists = (path: string) => access(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});
const live = (page: Page) => page.evaluate<DocxDocumentRead>(`window.__oleaflyE2EImport('/src/lib/docx-agent-host.ts').then(m => m.DOCX_AGENT_HOST.readDocument())`);

const editorState = (page: Page) => page.evaluate<{
  measurer: string | null; resolving: string | null;
  missingFamilies: string | null;
  registeredFonts: { family: string; status: string }[];
  admittedFonts: { sha256: string | null; family: string; status: FontFaceStatus; registered: boolean }[];
  runs: { text: string | null; family: string }[];
  panelText: string;
}>(`(() => {
  const state = document.querySelector('[data-testid="docx-font-state"]');
  return {
    measurer: state?.getAttribute('data-measurer') ?? null,
    resolving: state?.getAttribute('data-resolving') ?? null,
    missingFamilies: document.querySelector(${scriptValue(`${workingFontsPanel} [data-testid="docx-font-missing-families"]`)})?.textContent ?? null,
    registeredFonts: Array.from(document.fonts).map(font => ({ family: font.family, status: font.status })),
    admittedFonts: (window.__docxFontEvidence ?? []).map(record => ({
      sha256: record.sha256, family: record.face.family, status: record.face.status,
      registered: document.fonts.has(record.face)
    })),
    runs: Array.from(document.querySelectorAll('[data-testid="docx-editor-surface"] .layout-run-text'))
      .filter((run, index) => index < 250 || /[\\u4e00-\\u9fff]/.test(run.textContent ?? ''))
      .map(run => ({ text: run.textContent, family: getComputedStyle(run).fontFamily })),
    panelText: (document.querySelector(${scriptValue(workingFontsPanel)})?.innerText ?? '')
      .replace(/\\s+/g, ' ').trim()
  };
})()`);

function primaryParagraphFonts(page: Page, text: string) {
  return page.evaluate<string[]>(`(() => {
    const [paragraph, duplicate] = Array.from(document.querySelectorAll('[data-testid="docx-editor-surface"] .docx-paragraph-fragment'))
      .filter(node => node.textContent === ${scriptValue(text)});
    if (!paragraph || duplicate) return [];
    return [...new Set(Array.from(paragraph.querySelectorAll('.layout-run-text'))
      .filter(run => run.textContent.trim())
      .map(run => getComputedStyle(run).fontFamily.split(',')[0].trim().replace(/^['"]|['"]$/g, '')))];
  })()`);
}

async function revealParagraph(page: Page, snapshot: DocxDocumentRead, paragraphRef: string) {
  await page.evaluate(`window.__oleaflyE2EImport('/src/lib/docx-agent-host.ts').then(async m => {
    const files = await window.__oleaflyE2EImport('/src/store/files.ts');
    return m.revealDocxWorkspaceTarget({
      projectId: files.useFilesStore.getState().projectId,
      sessionId: ${scriptValue(snapshot.document.sessionId)},
      paragraphRef: ${scriptValue(paragraphRef)},
      sessionRevision: ${snapshot.document.sessionRevision}
    });
  })`);
}

interface LayoutCheck { stage: string; checked: boolean; reason: string | null }

async function verifyTitleLayout(page: Page, stage: string): Promise<LayoutCheck> {
  const snapshot = await live(page);
  const titleTarget = snapshot.paragraphs.find(item => item.text.startsWith("Auditable privacy protection for Hyperledger Fabric"));
  const titlePagePresent = !!titleTarget &&
    snapshot.paragraphs.some(item => item.text.includes("First A. Author")) &&
    snapshot.paragraphs.some(item => item.text.startsWith("Corresponding author:")) &&
    snapshot.paragraphs.some(item => item.text.startsWith("Abstract—"));
  if (!titlePagePresent) return {
    stage,
    checked: false,
    reason: "The selected real sample has no supported Hyperledger title page.",
  };
  await revealParagraph(page, snapshot, titleTarget!.paragraphRef);
  await expect.poll(() => page.evaluate(`Array.from(document.querySelectorAll('[data-testid="docx-editor-surface"] .docx-paragraph-fragment')).some(item => item.textContent.startsWith('Auditable privacy protection for Hyperledger Fabric'))`)).toBe(true);
  const paragraphs = await page.evaluate<{ text: string; page: string | null; box: { x: number; y: number; width: number; bottom: number } }[]>(`Array.from(document.querySelectorAll('[data-testid="docx-editor-surface"] .docx-paragraph-fragment')).map(item => ({
    text: item.textContent, page: item.closest('[data-page-index]')?.getAttribute('data-page-index') ?? null,
    box: item.getBoundingClientRect().toJSON()
  }))`);
  const title = paragraphs.find(item => item.text.startsWith("Auditable privacy protection for Hyperledger Fabric"))!;
  const authors = paragraphs.find(item => item.text.includes("First A. Author"))!;
  const correspondence = paragraphs.find(item => item.text.startsWith("Corresponding author:"))!;
  const abstract = paragraphs.find(item => item.text.startsWith("Abstract—"))!;
  expect(title).toBeDefined();
  expect(authors).toBeDefined();
  expect(correspondence).toBeDefined();
  expect(abstract).toBeDefined();
  expect(title.box.width).toBeGreaterThan(abstract.box.width * 1.7);
  expect(authors.box.width).toBeGreaterThan(abstract.box.width * 1.7);
  expect(authors.box.y).toBeGreaterThanOrEqual(title.box.bottom - 1);
  expect(correspondence.box.y).toBeGreaterThanOrEqual(authors.box.bottom - 1);
  const body = paragraphs.filter(item => item.page === title.page && item.box.width < title.box.width * 0.7 && item.text.trim().length > 40);
  expect(body.some(item => item.box.x > abstract.box.x + abstract.box.width)).toBe(true);
  for (const paragraph of body) expect(paragraph.box.y).toBeGreaterThanOrEqual(correspondence.box.bottom - 1);
  await writeFile(output(`${stage}-title-layout.json`), JSON.stringify(paragraphs.filter(item => item.page === title.page), null, 2));
  await page.screenshot({ path: output(`${stage}-title-layout.png`) });
  return { stage, checked: true, reason: null };
}

async function verifyPdfLatinFonts(render: DocxRender, fonts: PdfFont[]) {
  const faces: FontFace[] = JSON.parse(await readFile(output("native-fonts.json"), "utf8"));
  for (const face of faces) {
    expect(render.manifest.render_record.supplied_fonts?.some(item => item.sha256 === face.sha256 && item.version === face.version)).toBe(true);
    // Both real fixtures use regular/bold TNR. Only the English fixture uses
    // italic TNR prose; unused faces are supplied but need not be embedded.
    if (face.style === "italic" && (face.weight === 700 || inputHash !== "778b76e7abcd01fbd68fa3e09a75bf07a726c6febeb18f758131e2c562027c2d")) continue;
    expect(fonts.some(item => item.name.endsWith(face.postscriptName) && (face.version === null || item.versions.includes(face.version))), `${face.postscriptName} is embedded with the resolved version`).toBe(true);
  }
}

interface FontRequest { family: string; weight: number; style: "normal" | "italic" }
interface FontFace {
  requested: FontRequest; family: string; postscriptName: string;
  weight: number; style: string; faceIndex: number; sha256: string;
  computedSha256: string; bytes: number; signature: string; version: string | null;
}
interface FontResolution { faces: FontFace[]; missing: FontRequest[] }
interface PdfFont { name: string; versions: string[] }
interface FontEvidence {
  sha256: string | null; bytes: number; family: string; status: FontFaceStatus; registered: boolean;
}
type FontFaceStatus = "unloaded" | "loading" | "loaded" | "error";
interface FontPanelEntry {
  family: string; state: string | null; actions: { text: string; disabled: boolean }[];
}
interface FontPanelSnapshot {
  visible: boolean; entries: FontPanelEntry[];
  rules: { family: string; basis: string | null; text: string }[];
  mappings: string[]; text: string;
}
interface ComponentInfo {
  id: string; kind: string; installed: boolean; families: string[];
  license: { spdx: string } | null;
}
interface FontPackFile { name: string; sha256: string }
interface FontPack { id: string; families: string[]; files: FontPackFile[] }
interface MicrosoftFont { family: string; id: string; version: string; sha256: string }

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const escapeXml = (value: string) => value.replace(/[<>&"']/g, (character) => ({
  "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;",
})[character]!);

function syntheticDocx(paragraphs: { family: string; text: string }[]) {
  const families = [...new Set(paragraphs.map(({ family }) => family))];
  const body = paragraphs.map(({ family, text }) => `<w:p><w:pPr><w:spacing w:after="120"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="${escapeXml(family)}" w:hAnsi="${escapeXml(family)}" w:cs="${escapeXml(family)}" w:eastAsia="${escapeXml(family)}"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`).join("");
  const defaults = families[0];
  return zipSync({
    "[Content_Types].xml": strToU8(`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/><Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/></Types>`),
    "_rels/.rels": strToU8(`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`),
    "word/_rels/document.xml.rels": strToU8(`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL_NS}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL_NS}/settings" Target="settings.xml"/><Relationship Id="rId3" Type="${REL_NS}/fontTable" Target="fontTable.xml"/></Relationships>`),
    "word/document.xml": strToU8(`${XML}<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`),
    "word/styles.xml": strToU8(`${XML}<w:styles xmlns:w="${WORD_NS}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${escapeXml(defaults)}" w:hAnsi="${escapeXml(defaults)}" w:cs="${escapeXml(defaults)}" w:eastAsia="${escapeXml(defaults)}"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style></w:styles>`),
    "word/settings.xml": strToU8(`${XML}<w:settings xmlns:w="${WORD_NS}"><w:compat/></w:settings>`),
    "word/fontTable.xml": strToU8(`${XML}<w:fonts xmlns:w="${WORD_NS}">${families.map((family) => `<w:font w:name="${escapeXml(family)}"><w:charset w:val="00"/><w:family w:val="auto"/><w:pitch w:val="variable"/></w:font>`).join("")}</w:fonts>`),
  }, { level: 6 });
}

async function resolveFaces(page: Page, requests: FontRequest[]): Promise<FontResolution> {
  return page.evaluate<FontResolution>(`window.__TAURI_INTERNALS__.invoke('resolve_system_font_faces', {
    requests: ${scriptValue(requests)}, cacheForPdf: false
  }).then(async result => ({
    missing: result.missing,
    faces: await Promise.all(result.faces.map(async ({ contentBase64, ...face }) => {
      const bytes = Uint8Array.from(atob(contentBase64), character => character.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return { ...face, computedSha256: Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join(''),
        bytes: bytes.length, signature: String.fromCharCode(...bytes.slice(0, 4)) };
    }))
  }))`);
}

async function probeFamilies(page: Page, families: string[]) {
  return page.evaluate<{ family: string; status: string }[]>(`window.__TAURI_INTERNALS__.invoke('probe_docx_font_families', {
    families: ${scriptValue(families)}
  })`);
}

async function baselineSource(page: Page, snapshot: DocxDocumentRead) {
  const source = await page.evaluate<{ content_base64: string; source_sha256: string }>(`window.__oleaflyE2EImport('/src/lib/journal-workbench.ts').then(m => m.journalRequest(
    '/api/manuscript-source?project_id=' + encodeURIComponent(${scriptValue(snapshot.document.workbenchProjectId)})
      + '&baseline_id=' + encodeURIComponent(${scriptValue(snapshot.document.baselineId)})
  ))`);
  const bytes = Buffer.from(source.content_base64, "base64");
  expect(hash(bytes)).toBe(source.source_sha256);
  return bytes;
}

async function beginFontCapture(page: Page) {
  await page.evaluate(`(() => {
    window.__docxFontEvidence = [];
    if (window.__docxFontCaptureInstalled) return;
    window.__docxFontCaptureInstalled = true;
    const Constructor = window.FontFace;
    window.FontFace = new Proxy(Constructor, { construct(target, args) {
      const face = Reflect.construct(target, args);
      const source = args[1];
      if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
        const bytes = source instanceof ArrayBuffer
          ? new Uint8Array(source)
          : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        const record = { face, sha256: null, bytes: bytes.length };
        window.__docxFontEvidence.push(record);
        crypto.subtle.digest('SHA-256', bytes).then(hash => {
          record.sha256 = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
        });
      }
      return face;
    }});
  })()`);
}

async function fontEvidence(page: Page) {
  return page.evaluate<FontEvidence[]>(`(window.__docxFontEvidence ?? []).map(record => ({
    sha256: record.sha256, bytes: record.bytes, family: record.face.family,
    status: record.face.status, registered: document.fonts.has(record.face)
  }))`);
}

async function paragraphFontEvidence(page: Page, text: string) {
  const families = await primaryParagraphFonts(page, text);
  const faces = (await fontEvidence(page)).filter(({ family, registered, status }) =>
    families.includes(family) && registered && status === "loaded");
  return { families, sha256s: [...new Set(faces.map(({ sha256 }) => sha256))].sort() };
}

async function fontPanel(page: Page): Promise<FontPanelSnapshot> {
  return page.evaluate<FontPanelSnapshot>(`(() => {
    const panel = document.querySelector(${scriptValue(workingFontsPanel)});
    const actions = (root) => Array.from(root.querySelectorAll('button')).map(button => ({
      text: (button.textContent ?? '').replace(/\\s+/g, ' ').trim(), disabled: button.disabled
    }));
    return {
      visible: !!panel && panel.getClientRects().length > 0,
      entries: Array.from(panel?.querySelectorAll('[data-testid="docx-font-issue"]') ?? []).map(item => {
        return {
          family: (item.querySelector(':scope > div > p')?.textContent ?? '').trim(),
          state: item.getAttribute('data-state'),
          actions: actions(item)
        };
      }).filter(entry => entry.family),
      rules: Array.from(panel?.querySelectorAll('[data-testid="docx-font-rule"]') ?? []).map(item => {
        return {
          family: (item.querySelector(':scope > p')?.textContent ?? '').trim(),
          basis: item.getAttribute('data-basis'),
          text: (item.textContent ?? '').replace(/\\s+/g, ' ').trim()
        };
      }).filter(item => item.family),
      mappings: Array.from(panel?.querySelectorAll('[data-testid="docx-font-preview-mapping"]') ?? [])
        .map(item => (item.textContent ?? '').replace(/\\s+/g, ' ').trim()),
      text: (panel?.textContent ?? '').replace(/\\s+/g, ' ').trim()
    };
  })()`);
}

const panelEntry = (panel: FontPanelSnapshot, family: string) => panel.entries.find(entry => entry.family === family);
const hasAction = (panel: FontPanelSnapshot, text: string) => panel.entries.some((entry) =>
  entry.actions.some(action => action.text === text && !action.disabled));

async function waitFontsSettled(page: Page, measurer: "fixed" | "shaped" = "shaped") {
  await expect.poll(() => page.evaluate(`(() => {
    const state = document.querySelector('[data-testid="docx-font-state"]');
    return { resolving: state?.getAttribute('data-resolving'), measurer: state?.getAttribute('data-measurer') };
  })()`), { timeout: 120_000 }).toEqual({ resolving: "false", measurer });
}

async function openFontsPanel(page: Page) {
  const visible = await page.evaluate<boolean>(`!!document.querySelector(${scriptValue(workingFontsPanel)})?.getClientRects().length`);
  if (!visible) {
    const countVisible = await page.evaluate<boolean>(`!!document.querySelector('[data-testid="docx-font-count"]')?.getClientRects().length`);
    if (countVisible) await page.getByTestId("docx-font-count").click();
    else await chooseDocxAction(page, "docx-open-fonts");
  }
  await expect(page.locator(workingFontsPanel)).toBeVisible({ timeout: 30_000 });
}

async function expandFontDetails(page: Page) {
  const details = page.locator(`${workingFontsPanel} [data-testid="docx-font-details"]`);
  await expect(details).toBeVisible({ timeout: 120_000 });
  if (!await details.evaluate<boolean>("el => el.hasAttribute('open')")) {
    await details.locator("summary").click();
  }
  await expect(details).toHaveAttribute("open", "");
}

async function expectRenderedPdf(page: Page, timeout = 150_000) {
  await chooseDocxAction(page, "docx-open-pdf");
  await expect(page.getByTestId("docx-render-preview").locator("canvas").first()).toBeVisible({ timeout });
  await expect(page.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current", { timeout });
}

async function clickFontAction(page: Page, label: string) {
  const action = page.locator(`${workingFontsPanel} button`).filter({ hasText: label });
  await expect(action).toBeVisible({ timeout: 120_000 });
  await expect(action).toBeEnabled({ timeout: 120_000 });
  await action.click();
}

async function minimizeWord(page: Page) {
  await page.evaluate(`window.__oleaflyE2EImport('/src/store/docx-workspace.ts').then(m => m.useDocxWorkspaceStore.getState().minimize())`);
  await expect(page.getByTestId("docx-workspace")).toBeHidden({ timeout: 30_000 });
}

async function selectFontWorld(page: Page, family: string) {
  await minimizeWord(page);
  const journalId = `controlled-font-${family.toLowerCase()}-${Date.now()}`;
  const guide = `Body text must use ${family} font.`;
  const component: JournalComponent = {
    schema_version: "journal-rule-component-1.0.0",
    component_id: "body-font",
    component_version: "1.0.0",
    applicability: {
      journal_ids: [journalId], article_types: ["research_article"], stages: ["initial_submission"], languages: ["en"],
      basis: "The controlled guide names the required body font.",
    },
    sources: [{ source_id: "guide", title: "Controlled font guide", locator: "line:1", quote: guide }],
    rules: [{ property: "body_font_family", unit: "font_family", expected: family, source_refs: ["guide"] }],
  };
  const world = await page.evaluate<JournalWorld>(`window.__oleaflyE2EImport('/src/lib/journal-workbench.ts').then(async m => {
    const base = await m.journalRequest('/api/worlds', ${scriptValue({
      journal_id: journalId, journal_name: `Controlled exact font ${family}`, article_type: "research_article", stage: "initial_submission", language: "en",
      sources: [{ name: "controlled-font-guide.txt", kind: "guide_text", content_base64: Buffer.from(guide).toString("base64") }],
    })});
    return m.journalRequest('/api/world-component', {
      version_id: base.version_id, name: 'body-font.json',
      content_base64: ${scriptValue(Buffer.from(JSON.stringify(component)).toString("base64"))},
      decisions: ${scriptValue([{ property: "body_font_family", expected: family, reason: "Confirmed against the controlled guide." }])},
    });
  })`);
  await openRailTab(page, "Journal checks");
  await expectJournalPanelReady(page);
  await page.click('[aria-label="Refresh journal checks"]');
  await expect.poll(() => page.evaluate(`Array.from(document.querySelectorAll('[data-testid="journal-world-select"] option')).some(option => option.value === ${scriptValue(world.version_id)})`)).toBe(true);
  await expect.poll(() => page.evaluate(`document.querySelector('[data-testid="journal-checks-panel"]')?.getAttribute('aria-busy')`)).toBe("false");
  await page.selectOption('[data-testid="journal-world-select"]', world.version_id);
  await expect.poll(() => page.evaluate(`document.querySelector('[data-testid="journal-checks-panel"]')?.getAttribute('aria-busy')`)).toBe("false");
  await page.getByTestId("journal-edit-manuscript").click();
  await expect(page.getByTestId("docx-workspace")).toBeVisible({ timeout: 90_000 });
  await openFontsPanel(page);
  await waitFontsSettled(page);
  await expandFontDetails(page);
  return world;
}

async function installMicrosoftFontPacks(page: Page, expected: { id: string; family: string }[]) {
  expect(dataDir).toBeTruthy();
  const cache = resolve(dataDir!, "assets", "font-packages");
  const cacheState = async () => Promise.all((await readdir(cache)).sort().map(async name => {
    const file = await stat(resolve(cache, name));
    return { name, size: file.size, modified: file.mtimeMs };
  }));
  const archivesBefore = await cacheState();
  await page.evaluate(`window.__oleaflyE2EImport('/src/lib/tauri.ts').then(async m => {
    window.__fontPackageProgress = [];
    window.__fontPackageUnlisten = await m.onAssetProgress({ component: item => window.__fontPackageProgress.push(item) });
  })`);

  await openSettings(page, "downloads");
  for (const font of expected) {
    const row = page.locator(`[data-e2e-font-pack="${font.id}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    const action = row.locator("button");
    await expect(action).toHaveText("Download");
    await action.click();
    await expect(action).toHaveText("Remove", { timeout: 240_000 });
    await expect(action).toBeEnabled({ timeout: 30_000 });
  }
  await page.getByTestId("settings-close").click();
  await expect(page.locator('[role="dialog"][aria-label="Settings"]')).toHaveCount(0);

  const progress = await page.evaluate<{ component: string }[]>(`window.__fontPackageProgress`);
  await page.evaluate(`window.__fontPackageUnlisten()`);
  const archivesAfter = await cacheState();
  expect(progress).toEqual([]);
  expect(archivesAfter).toEqual(archivesBefore);
  const components = await page.evaluate<ComponentInfo[]>(`window.__TAURI_INTERNALS__.invoke('list_font_components')`);
  for (const font of expected) expect(components.find((component) => component.id === font.id)!.installed).toBe(true);
  return { archivesBefore, archivesAfter, progress };
}

async function importAndOpen(page: Page, name: string, bytes: Uint8Array, marker?: string) {
  await openRailTab(page, "Journal checks");
  await expectJournalPanelReady(page);
  const panel = page.getByTestId("journal-checks-panel");
  await panel.getByText("Import DOCX", { exact: true }).click();
  await page.fill('[role="dialog"] input:not([type="file"])', name);
  await page.setInputFiles('[role="dialog"] input[type="file"]', [{
    name: `${name}.docx`,
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    buffer: Buffer.from(bytes),
  }]);
  await page.click('[role="dialog"] button[type="submit"]');
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  const edit = panel.getByTestId("journal-edit-manuscript");
  await expect(edit).toBeEnabled({ timeout: 90_000 });
  await edit.click();
  await expect(page.getByTestId("docx-workspace")).toBeVisible({ timeout: 90_000 });
  await expect.poll(() => live(page).then(
    (snapshot) => marker === undefined || snapshot.paragraphs.some((paragraph) => paragraph.text.includes(marker)),
    () => false,
  ), { timeout: 90_000 }).toBe(true);
}

async function closeWorkingCopy(page: Page) {
  const workspace = page.getByTestId("docx-workspace");
  await workspace.locator('button[aria-label="Close"]').click();
  await expect(workspace).toHaveCount(0, { timeout: 30_000 });
}

async function clickWorkspaceButton(page: Page, label: string) {
  await page.evaluate(`(() => {
    const button = Array.from(document.querySelectorAll('[data-testid="docx-workspace"] button'))
      .find(item => item.textContent.trim() === ${scriptValue(label)});
    if (!button || button.disabled) throw new Error('Unavailable button: ' + ${scriptValue(label)});
    button.click();
  })()`);
}

async function applyPlainTextEdit(page: Page, suffix: string) {
  const before = await live(page);
  for (const paragraph of before.paragraphs.filter(item => item.text.trim().length > 40 && item.text.length < 400).slice(0, 30)) {
    const result = await page.evaluate<{ ok: boolean; code?: string }>(`window.__oleaflyE2EImport('/src/lib/docx-agent-host.ts').then(async m => {
      const target = await m.DOCX_AGENT_HOST.captureTarget(${scriptValue(before.document.sessionId)}, ${scriptValue(paragraph.paragraphRef)});
      return m.DOCX_AGENT_HOST.applySuggestion({ targetId: target.targetId, expectedRevision: target.revision, text: ${scriptValue(paragraph.text + suffix)} });
    })`);
    if (result.ok) {
      await expect.poll(() => live(page).then(value => value.document.dirty)).toBe(true);
      return { original: paragraph.text, proposed: paragraph.text + suffix };
    }
    expect(result.code).toBe("unsupported-target");
  }
  throw new Error("The manuscript has no supported plain-text paragraph for this edit.");
}

// Real manuscript and opt-in Microsoft package cache path. The package cache is
// seeded by the isolated runner; installation itself goes through Settings.
test("native DOCX uses byte-backed local fonts and preserves source formatting", async ({ tauriPage }) => {
  test.skip(!enabled, "Run with OLEAFLY_DOCX_FONT_LAYOUT=1 and the isolated DOCX runner.");
  test.skip(!input || !inputHash, "Set OLEAFLY_REAL_DOCX and OLEAFLY_REAL_DOCX_SHA256 for the real-manuscript scenario.");
  test.setTimeout(900_000);
  const page = tauriPage as Page;
  expect(run).toBeTruthy();
  expect(dataDir).toBeTruthy();
  expect(inputHash).toMatch(/^[a-f0-9]{64}$/);

  const source = await readFile(input!);
  expect(hash(source)).toBe(inputHash);
  const layoutChecks: LayoutCheck[] = [];
  const requested: FontRequest[] = ["Times New Roman"].flatMap(family => [
    { family, weight: 400, style: "normal" as const },
    { family, weight: 700, style: "normal" as const },
    { family, weight: 400, style: "italic" as const },
    { family, weight: 700, style: "italic" as const },
  ]);
  const resolved = await resolveFaces(page, requested);
  expect(resolved.missing).toEqual([]);
  expect(resolved.faces).toHaveLength(requested.length);
  for (const face of resolved.faces) {
    expect(face.computedSha256).toBe(face.sha256);
    expect(face.family).toBe(face.requested.family);
    expect(face.faceIndex).toBe(0);
    expect(face.postscriptName.length).toBeGreaterThan(0);
    expect(face.bytes).toBeGreaterThan(1_000);
    expect(face.signature).not.toBe("ttcf");
  }
  await writeFile(output("native-fonts.json"), JSON.stringify(resolved.faces, null, 2));
  const missingRequest = { family: "Oleafly Unavailable Journal Font 2026", weight: 400, style: "normal" as const };
  expect(await page.evaluate(`window.__TAURI_INTERNALS__.invoke('resolve_system_font_faces', { requests: [${scriptValue(missingRequest)}] }).then(result => ({ faces: result.faces.length, missing: result.missing }))`)).toEqual({ faces: 0, missing: [missingRequest] });

  await beginFontCapture(page);
  await createBlankProject(page, `DOCX fonts ${basename(input!)} ${Date.now()}`);
  await importAndOpen(page, `Typography ${basename(input!)}`, source);
  await expect(page.locator(workingFontsPanel)).toHaveCount(0);
  await openFontsPanel(page);
  await waitFontsSettled(page);

  const fonts = await editorState(page);
  expect(fonts.missingFamilies).toMatch(/宋体|SimSun/);
  expect(fonts.panelText).not.toMatch(/Noto|Liberation|Carlito/);
  expect(fonts.registeredFonts.some(face => face.status === "loaded")).toBe(true);
  await expect.poll(async () => {
    const captured = await editorState(page);
    return resolved.faces.every(face => captured.admittedFonts.some(
      loaded => loaded.sha256 === face.sha256 && loaded.status === "loaded" && loaded.registered,
    ));
  }, { timeout: 60_000 }).toBe(true);
  const rendered = await editorState(page);
  const timesHashes = new Set(resolved.faces.map(face => face.sha256));
  const timesAliases = rendered.admittedFonts.filter(face => timesHashes.has(face.sha256 ?? "")).map(face => face.family);
  expect(rendered.runs.some(run => timesAliases.some(alias => run.family.includes(alias))), "Times New Roman is used by an actual text run").toBe(true);
  const paragraphs = await page.evaluate(`Array.from(document.querySelectorAll('[data-testid="docx-editor-surface"] .docx-paragraph-fragment')).slice(0, 15).map(item => ({ text: item.textContent, box: item.getBoundingClientRect().toJSON() }))`);
  await writeFile(output("editor-font-state.json"), JSON.stringify({ ...await editorState(page), paragraphs }, null, 2));
  await page.screenshot({ path: output("opened.png") });
  layoutChecks.push(await verifyTitleLayout(page, "opened"));

  const beforeClose = await live(page);
  const sourceBefore = await baselineSource(page, beforeClose);
  expect(beforeClose.document.dirty).toBe(false);
  expect(beforeClose.document.sourceSha256).toBe(hash(sourceBefore));
  const originalExport = output("no-change.docx");
  await page.evaluate(`window.__e2eSetNextSavePath(${scriptValue(originalExport)})`);
  await chooseDocxAction(page, "docx-download");
  await expect.poll(() => readFile(originalExport).then(bytes => bytes.length, () => 0), { timeout: 60_000 }).toBeGreaterThan(0);
  const comparison = JSON.parse(execFileSync(python, [resolve("e2e/tests/docx-real-package.py"), input!, originalExport], {
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  }));
  await writeFile(output("package-comparison.json"), JSON.stringify(comparison, null, 2));
  expect(comparison.missingParts).toEqual([]);
  expect(comparison.addedParts).toEqual([]);
  expect(comparison.changedMedia).toEqual([]);
  expect(comparison.changedRelationships).toEqual([]);
  expect(comparison.lostOrModifiedProtectedNodes).toEqual({});
  expect(comparison.paragraphTextChanges).toEqual([]);
  expect(comparison.paragraphCount.after).toBe(comparison.paragraphCount.before);
  const format = execFileSync(python, ["-c", `
import sys,zipfile,xml.etree.ElementTree as E
def semantic(node):
 return (node.tag,sorted(node.attrib.items()),node.text if node.text and node.text.strip() else None,[semantic(child) for child in node])
with zipfile.ZipFile(sys.argv[1]) as source,zipfile.ZipFile(sys.argv[2]) as exported:
 for name in ['word/styles.xml','word/fontTable.xml']:
  if name in source.namelist(): assert semantic(E.fromstring(source.read(name)))==semantic(E.fromstring(exported.read(name))),name
 ns={'w':'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}
 before=E.fromstring(source.read('word/document.xml'));after=E.fromstring(exported.read('word/document.xml'))
 for kind in ['sectPr','framePr','rFonts']:
  assert [semantic(n) for n in before.findall('.//w:'+kind,ns)]==[semantic(n) for n in after.findall('.//w:'+kind,ns)],kind
print('authored styles, font table, section, frame and font properties retained')
`, input!, originalExport], { encoding: "utf8" });
  await writeFile(output("format-comparison.txt"), format);

  await closeWorkingCopy(page);
  await openRailTab(page, "Journal checks");
  await expectJournalPanelReady(page);
  await page.getByTestId("journal-edit-manuscript").click();
  await expect(page.getByTestId("docx-workspace")).toBeVisible({ timeout: 90_000 });
  await expect(page.locator(workingFontsPanel)).toHaveCount(0);
  await openFontsPanel(page);
  await waitFontsSettled(page);
  const snapshot = await live(page);
  expect(snapshot.document.sessionId).not.toBe(beforeClose.document.sessionId);
  expect(snapshot.document.baselineId).toBe(beforeClose.document.baselineId);
  expect(snapshot.document.dirty).toBe(false);
  expect(hash(await baselineSource(page, snapshot))).toBe(hash(sourceBefore));
  expect((await editorState(page)).missingFamilies).toMatch(/宋体|SimSun/);
  layoutChecks.push(await verifyTitleLayout(page, "reopened"));
  expect(hash(await readFile(input!))).toBe(inputHash);

  let microsoftEvidence: unknown = null;
  if (microsoftCache) {
    const expected: MicrosoftFont[] = [
      { family: "SimSun", id: "microsoft-simsun", version: "Version 5.04i", sha256: "e72e26043ece0a899366f93e3fd48ca0aa9f285f9e81e3573f076813bb96d0ff" },
      { family: "SimHei", id: "microsoft-simhei", version: "Version 5.03i", sha256: "ef70e6bba293c9d30bdeb0dba2dd6019cceacbfddab3fb0c550ff14d9127c813" },
      { family: "KaiTi", id: "microsoft-kaiti", version: "Version 5.01i", sha256: "483c7cdec7874dcc6c39d278c367c512a1b909b34d2776fd72c2a941fc3cfd2e" },
      { family: "DengXian", id: "microsoft-dengxian", version: "Version 1.14", sha256: "a3057626822c986aff0d2c9ec3b90a1a64180f29cbbb5708116e0489ac3355f9" },
    ];
    await expectRenderedPdf(page);
    const rendersBeforeRefresh = await page.evaluate<DocxRender[]>(`window.__oleaflyE2EImport('/src/lib/docx-render.ts').then(m => m.loadDocxRenders(${scriptValue(snapshot.document.workbenchProjectId)}, ${scriptValue(snapshot.document.baselineId)}))`);
    for (const font of expected) {
      const request = { family: font.family, weight: 400, style: "normal" as const };
      const missing = await resolveFaces(page, [request]);
      expect(missing.faces).toEqual([]);
      expect(missing.missing).toEqual([request]);
    }

    const archives = await installMicrosoftFontPacks(page, expected);
    await clickWorkspaceButton(page, "Back to document");
    await openFontsPanel(page);
    await waitFontsSettled(page);
    await expandFontDetails(page);
    const refresh = page.locator(workingFontsPanel).getByTestId("docx-font-refresh");
    await expect(refresh).toBeEnabled({ timeout: 120_000 });
    await refresh.click();
    await waitFontsSettled(page);

    const nativeFaces: FontFace[] = [];
    for (const font of expected) {
      const request = { family: font.family, weight: 400, style: "normal" as const };
      const face = await resolveFaces(page, [request]);
      expect(face.missing).toEqual([]);
      expect(face.faces).toHaveLength(1);
      expect(face.faces[0]).toMatchObject({
        family: font.family, weight: 400, style: "normal", sha256: font.sha256, version: font.version,
      });
      nativeFaces.push(face.faces[0]);
      const current = await live(page);
      expect(current.document.sessionId).toBe(snapshot.document.sessionId);
      expect(current.document.sessionRevision).toBe(snapshot.document.sessionRevision);
      expect(current.document.dirty).toBe(false);
      expect(hash(await baselineSource(page, current))).toBe(hash(sourceBefore));
      const receipt = JSON.parse(await readFile(resolve(dataDir!, "assets", "fonts", font.id, "source.json"), "utf8"));
      expect(receipt.files.some((file: { sha256: string }) => file.sha256 === font.sha256)).toBe(true);
      await writeFile(output(`${font.id}-receipt.json`), JSON.stringify(receipt, null, 2));
    }
    await expect.poll(async () => (await fontEvidence(page)).some((evidence) =>
      evidence.sha256 === expected[0].sha256 && evidence.status === "loaded" && evidence.registered), { timeout: 60_000 }).toBe(true);

    const requirementEvidence: unknown[] = [];
    for (const font of expected) {
      const world = await selectFontWorld(page, font.family);
      await expect.poll(async () => {
        const panel = await fontPanel(page);
        return panel.rules.find((item) => item.family === font.family)?.basis ?? null;
      }, { timeout: 120_000 }).toBe("confirmed");
      expect(await probeFamilies(page, [font.family])).toContainEqual({
        family: font.family, status: "available",
      });
      const current = await live(page);
      expect(current.document.sessionId).toBe(snapshot.document.sessionId);
      expect(current.document.sessionRevision).toBe(snapshot.document.sessionRevision);
      expect(current.document.dirty).toBe(false);
      expect(hash(await baselineSource(page, current))).toBe(hash(sourceBefore));
      requirementEvidence.push({ family: font.family, world: world.version_id });

      if (font.family === "SimSun") {
        const paragraph = current.paragraphs.find(item => /[\u4e00-\u9fff]/.test(item.text));
        expect(paragraph).toBeDefined();
        await revealParagraph(page, current, paragraph!.paragraphRef);
        if (inputHash === "778b76e7abcd01fbd68fa3e09a75bf07a726c6febeb18f758131e2c562027c2d") {
          await page.evaluate(`(() => {
            const surface = document.querySelector('[data-testid="docx-editor-surface"]');
            for (let node = surface.querySelector('.docx-pages'); node && surface.contains(node); node = node.parentElement) {
              if (node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) node.scrollTop = node.scrollHeight;
            }
          })()`);
        }
        await writeFile(output("cjk-navigation.json"), JSON.stringify(await page.evaluate(`({
          paragraphRef: ${scriptValue(paragraph!.paragraphRef)},
          paragraphs: Array.from(document.querySelectorAll('[data-testid="docx-editor-surface"] .docx-paragraph-fragment')).map(item => item.textContent).slice(-20)
        })`), null, 2));
        await expect.poll(() => editorState(page).then(value => value.runs.some(run => /[\u4e00-\u9fff]/.test(run.text ?? ""))), { timeout: 30_000 }).toBe(true);
        const applied = await editorState(page);
        const aliases = applied.admittedFonts.filter(item => item.sha256 === font.sha256).map(item => item.family);
        expect(applied.runs.some(run => aliases.some(alias => run.family.includes(alias)))).toBe(true);
      }
    }

    await expectRenderedPdf(page);
    await clickWorkspaceButton(page, "Back to document");
    await expect.poll(async () => {
      const renders = await page.evaluate<DocxRender[]>(`window.__oleaflyE2EImport('/src/lib/docx-render.ts').then(m => m.loadDocxRenders(${scriptValue(snapshot.document.workbenchProjectId)}, ${scriptValue(snapshot.document.baselineId)}))`);
      return renders.some(item => !rendersBeforeRefresh.some(previous => previous.bundle_id === item.bundle_id)
        && expected.every(font => item.manifest.render_record.supplied_fonts?.some(face => face.sha256 === font.sha256)));
    }, { timeout: 150_000 }).toBe(true);
    const renders = await page.evaluate<DocxRender[]>(`window.__oleaflyE2EImport('/src/lib/docx-render.ts').then(m => m.loadDocxRenders(${scriptValue(snapshot.document.workbenchProjectId)}, ${scriptValue(snapshot.document.baselineId)}))`);
    const render = [...renders].reverse().find(item => item.manifest.render_record.supplied_fonts?.some(face => face.sha256 === expected[0].sha256))!;
    expect(render.manifest.render_record.pdf_font_names?.some(name => /SimSun/.test(name))).toBe(true);
    const pdf = await page.evaluate<number[]>(`window.__oleaflyE2EImport('/src/lib/docx-render.ts').then(async m => Array.from(await m.loadDocxPdf(${scriptValue(snapshot.document.workbenchProjectId)}, ${scriptValue(render)})))`);
    expect(hash(Uint8Array.from(pdf))).toBe(render.manifest.pdf_sha256);
    await writeFile(output("exact-fonts-real-manuscript.pdf"), Uint8Array.from(pdf));
    await writeFile(output("exact-fonts-real-render.json"), JSON.stringify(render, null, 2));
    const pdfFonts = JSON.parse(execFileSync(python, [resolve("e2e/tests/docx-pdf-fonts.py"), output("exact-fonts-real-manuscript.pdf")], { encoding: "utf8" }));
    expect(pdfFonts.some((font: PdfFont) => /SimSun/.test(font.name) && font.versions.includes(expected[0].version))).toBe(true);
    await verifyPdfLatinFonts(render, pdfFonts);
    layoutChecks.push(await verifyTitleLayout(page, "exact-fonts"));
    await writeFile(output("exact-fonts-pdf-fonts.json"), JSON.stringify(pdfFonts, null, 2));

    const exported = output("exact-fonts-no-change.docx");
    await page.evaluate(`window.__e2eSetNextSavePath(${scriptValue(exported)})`);
    await chooseDocxAction(page, "docx-download");
    await expect.poll(() => readFile(exported).then(bytes => bytes.length, () => 0), { timeout: 60_000 }).toBeGreaterThan(0);
    const comparisonAfterFonts = JSON.parse(execFileSync(python, [resolve("e2e/tests/docx-real-package.py"), originalExport, exported], {
      encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
    }));
    expect(comparisonAfterFonts.missingParts).toEqual([]);
    expect(comparisonAfterFonts.addedParts).toEqual([]);
    expect(comparisonAfterFonts.changedMedia).toEqual([]);
    expect(comparisonAfterFonts.changedRelationships).toEqual([]);
    expect(comparisonAfterFonts.lostOrModifiedProtectedNodes).toEqual({});
    expect(comparisonAfterFonts.paragraphTextChanges).toEqual([]);
    await writeFile(output("exact-fonts-package.json"), JSON.stringify(comparisonAfterFonts, null, 2));

    await closeWorkingCopy(page);
    await openRailTab(page, "Journal checks");
    await expectJournalPanelReady(page);
    await page.getByTestId("journal-edit-manuscript").click();
    await expect(page.getByTestId("docx-workspace")).toBeVisible({ timeout: 90_000 });
    await openFontsPanel(page);
    await waitFontsSettled(page);
    await expectRenderedPdf(page, 90_000);
    await clickWorkspaceButton(page, "Back to document");
    const reopened = await page.evaluate<DocxRender[]>(`window.__oleaflyE2EImport('/src/lib/docx-render.ts').then(m => m.loadDocxRenders(${scriptValue(snapshot.document.workbenchProjectId)}, ${scriptValue(snapshot.document.baselineId)}))`);
    expect(reopened).toHaveLength(renders.length);
    microsoftEvidence = {
      archives,
      nativeFaces,
      requirements: requirementEvidence,
      sessionId: snapshot.document.sessionId,
      progress: [],
      scope: "Complete Microsoft package archives were seeded in the isolated cache. Installation used the explicit Settings Downloads action. No network progress events occurred; native faces, receipts, editor bytes and PDF subsets were checked.",
    };
    await writeFile(output("microsoft-fonts.json"), JSON.stringify(microsoftEvidence, null, 2));
  }

  const reopenSnapshot = await live(page);
  const beforeDirtyRefresh = await baselineSource(page, reopenSnapshot);
  const edited = await applyPlainTextEdit(page, " FONT SAVE CHECK");
  const dirty = await live(page);
  expect(dirty.document.dirty).toBe(true);
  await selectFontWorld(page, "SimSun");
  const afterWorldSwitch = await live(page);
  expect(afterWorldSwitch.document.sessionId).toBe(dirty.document.sessionId);
  expect(afterWorldSwitch.document.sessionRevision).toBe(dirty.document.sessionRevision);
  expect(afterWorldSwitch.document.dirty).toBe(true);
  expect(afterWorldSwitch.paragraphs.map(item => item.text)).toEqual(dirty.paragraphs.map(item => item.text));
  expect(hash(await baselineSource(page, afterWorldSwitch))).toBe(hash(beforeDirtyRefresh));
  await expandFontDetails(page);
  const refresh = page.locator(workingFontsPanel).getByTestId("docx-font-refresh");
  await expect(refresh).toBeEnabled({ timeout: 120_000 });
  await refresh.click();
  await waitFontsSettled(page);
  const afterDirtyRefresh = await live(page);
  expect(afterDirtyRefresh.document.sessionId).toBe(dirty.document.sessionId);
  expect(afterDirtyRefresh.document.sessionRevision).toBe(dirty.document.sessionRevision);
  expect(afterDirtyRefresh.document.dirty).toBe(true);
  expect(afterDirtyRefresh.paragraphs.map(item => item.text)).toEqual(dirty.paragraphs.map(item => item.text));
  expect(hash(await baselineSource(page, afterDirtyRefresh))).toBe(hash(beforeDirtyRefresh));
  const undo = page.getByTestId("word-formatting-toolbar").locator('button[aria-label="Undo (Mod+Z)"]');
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect.poll(() => live(page).then(value => value.paragraphs.map(item => item.text)))
    .toEqual(reopenSnapshot.paragraphs.map(item => item.text));
  const undone = await live(page);
  expect(undone.document.sessionId).toBe(dirty.document.sessionId);
  expect(undone.document.sessionRevision).toBeGreaterThan(dirty.document.sessionRevision);
  expect(undone.document.savedRevision).toBe(dirty.document.savedRevision);
  expect(hash(await baselineSource(page, undone))).toBe(hash(beforeDirtyRefresh));

  const savedEdit = await applyPlainTextEdit(page, " FONT SAVE CHECK");
  expect(savedEdit).toEqual(edited);
  await page.getByTestId("docx-save").click();
  await expect.poll(() => live(page).then(value => value.document.dirty), { timeout: 120_000 }).toBe(false);
  const saved = await live(page);
  expect(saved.document.baselineId).not.toBe(reopenSnapshot.document.baselineId);
  const savedPath = output("exact-fonts-saved.docx");
  const savedSource = await baselineSource(page, saved);
  await writeFile(savedPath, savedSource);
  expect(hash(savedSource)).toBe(saved.document.sourceSha256);
  const savedComparison = JSON.parse(execFileSync(python, [resolve("e2e/tests/docx-real-package.py"), input!, savedPath], {
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  }));
  expect(savedComparison.missingParts).toEqual([]);
  expect(savedComparison.addedParts).toEqual([]);
  expect(savedComparison.changedMedia).toEqual([]);
  expect(savedComparison.changedRelationships).toEqual([]);
  expect(savedComparison.lostOrModifiedProtectedNodes).toEqual({});
  expect(savedComparison.paragraphTextChanges).toHaveLength(1);
  await writeFile(output("exact-fonts-saved-package.json"), JSON.stringify({ edited, comparison: savedComparison }, null, 2));
  await expectRenderedPdf(page);
  const savedRenders = await page.evaluate<DocxRender[]>(`window.__oleaflyE2EImport('/src/lib/docx-render.ts').then(m => m.loadDocxRenders(${scriptValue(saved.document.workbenchProjectId)}, ${scriptValue(saved.document.baselineId)}))`);
  const savedRender = savedRenders[savedRenders.length - 1];
  expect(savedRender.manifest.source_sha256).toBe(saved.document.sourceSha256);
  const savedPdf = await page.evaluate<number[]>(`window.__oleaflyE2EImport('/src/lib/docx-render.ts').then(async m => Array.from(await m.loadDocxPdf(${scriptValue(saved.document.workbenchProjectId)}, ${scriptValue(savedRender)})))`);
  await writeFile(output("exact-fonts-saved.pdf"), Uint8Array.from(savedPdf));
  await writeFile(output("exact-fonts-saved-render.json"), JSON.stringify(savedRender, null, 2));
  const savedPdfFonts = JSON.parse(execFileSync(python, [resolve("e2e/tests/docx-pdf-fonts.py"), output("exact-fonts-saved.pdf")], { encoding: "utf8" }));
  if (microsoftCache) {
    expect(savedPdfFonts.some((font: PdfFont) => /SimSun/.test(font.name) && font.versions.includes("Version 5.04i"))).toBe(true);
  }
  await verifyPdfLatinFonts(savedRender, savedPdfFonts);
  await clickWorkspaceButton(page, "Back to document");
  layoutChecks.push(await verifyTitleLayout(page, "saved"));
  await writeFile(output("exact-fonts-saved-pdf-fonts.json"), JSON.stringify(savedPdfFonts, null, 2));
  expect(hash(await readFile(input!))).toBe(inputHash);
  await writeFile(output("result.json"), JSON.stringify({
    outcome: "EXACT_FONT_SOURCES_AND_ROUNDTRIP_PASSED",
    inputHash,
    format: format.trim(),
    microsoftPackageCache: microsoftCache,
    microsoft: microsoftEvidence,
    layoutChecks,
    scope: "macOS native font IPC and actual editor FontFace bytes; exact Times New Roman supply and PDF subset versions; explicit Settings installation from a seeded Microsoft package cache; same-session font refresh, actual edit/save and structural round trip. Title-layout checks are content-gated and their actual coverage is recorded in layoutChecks. LibreOffice and Office layout equivalence remain unverified.",
  }, null, 2));
  await closeWorkingCopy(page);
});

test("native DOCX fixes fonts in one click and keeps preview mappings session-local", async ({ tauriPage }, testInfo) => {
  test.skip(!enabled, "Run with OLEAFLY_DOCX_FONT_LAYOUT=1 and the isolated DOCX runner.");
  test.setTimeout(600_000);
  const page = tauriPage as Page;
  expect(run).toBeTruthy();
  expect(dataDir).toBeTruthy();

  const calibriMarker = "Calibri preview mapping probe for the current Word session.";
  const isolatedMarker = "A separate Word session must not inherit the earlier preview mapping.";
  const fontProbe = (marker: string) => syntheticDocx([
    { family: "PT Serif", text: "PT Serif exact font acquisition probe for the native working copy." },
    { family: "Calibri", text: marker },
  ]);
  const primary = fontProbe(calibriMarker);
  const secondary = fontProbe(isolatedMarker);
  const primaryPath = output("font-probe.docx");
  const secondaryPath = output("font-session-isolation.docx");
  await writeFile(primaryPath, primary);
  await writeFile(secondaryPath, secondary);
  const primaryHash = hash(primary);
  const secondaryHash = hash(secondary);

  const catalog = JSON.parse(await readFile(resolve("src-tauri/resources/font-packs.json"), "utf8")) as FontPack[];
  const ptSerif = catalog.find((pack) => pack.id === "ptserif")!;
  const ptSerifDir = resolve(dataDir!, "assets", "fonts", "ptserif");
  expect(await exists(ptSerifDir)).toBe(false);

  const host = Object.fromEntries((await probeFamilies(page, ["PT Serif", "Calibri", "Arial", "Carlito"]))
    .map(({ family, status }) => [family, status]));
  expect(host).toMatchObject({ "PT Serif": "unsupported", Calibri: "missing", Arial: "available", Carlito: "available" });
  const carlitoRequest: FontRequest = { family: "Carlito", weight: 400, style: "normal" };
  const carlitoFaces = await resolveFaces(page, [carlitoRequest]);
  expect(carlitoFaces.missing).toEqual([]);
  expect(carlitoFaces.faces).toHaveLength(1);
  const [regularCarlito] = carlitoFaces.faces;
  expect(regularCarlito.computedSha256).toBe(regularCarlito.sha256);

  await page.evaluate(`window.__oleaflyE2EImport('/src/lib/tauri.ts').then(async m => {
    window.__fontEvents = [];
    window.__fontUnlisten = await m.onAssetProgress({ component: progress => window.__fontEvents.push(progress) });
  })`);
  await beginFontCapture(page);

  await createBlankProject(page, `DOCX font E2E ${Date.now()}`);
  await importAndOpen(page, "Font acquisition probe", primary, "PT Serif exact font acquisition");
  const fixFonts = page.getByTestId("docx-fix-fonts");
  await expect(fixFonts).toHaveText("Fix fonts", { timeout: 120_000 });
  await expect(fixFonts).toBeEnabled({ timeout: 120_000 });
  await expect(page.locator(workingFontsPanel)).toHaveCount(0);
  await expect(page.getByTestId("docx-font-count")).toBeVisible({ timeout: 120_000 });
  await expect(page.getByTestId("docx-font-state")).toHaveAttribute("data-resolving", "false", { timeout: 120_000 });
  await expect(page.locator('[data-testid="docx-editor-surface"] .docx-paragraph-fragment')
    .filter({ hasText: calibriMarker })).toBeVisible({ timeout: 120_000 });
  await placeWordCaret(page, calibriMarker, 1);
  const focusBeforeFontPanel = await readWordCaret(page, calibriMarker);
  expect(focusBeforeFontPanel).toMatchObject({ offset: 1 });
  const missingPanel = page.locator(workingFontsPanel);
  const toggleWithoutMovingCaret = () => page.evaluate<boolean>(`(() => {
    const button = document.querySelector('[data-testid="docx-font-count"]');
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 });
    const preserved = !button.dispatchEvent(press);
    button.click();
    return preserved;
  })()`);
  expect(await toggleWithoutMovingCaret()).toBe(true);
  await expect(missingPanel).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => readWordCaret(page, calibriMarker)).toEqual(focusBeforeFontPanel);
  expect(await toggleWithoutMovingCaret()).toBe(true);
  await expect(missingPanel).toHaveCount(0);
  await expect.poll(() => readWordCaret(page, calibriMarker)).toEqual(focusBeforeFontPanel);
  expect(await page.evaluate(`window.__fontEvents`)).toEqual([]);
  expect(await exists(ptSerifDir)).toBe(false);
  const componentsBefore = await page.evaluate<ComponentInfo[]>(`window.__TAURI_INTERNALS__.invoke('list_font_components')`);
  expect(componentsBefore.find((component) => component.id === "ptserif")!.installed).toBe(false);

  const beforeInstall = await live(page);
  const sourceBeforeInstall = await baselineSource(page, beforeInstall);
  const paragraphsBeforeInstall = beforeInstall.paragraphs.map(({ text }) => text);
  expect(beforeInstall.document.dirty).toBe(false);
  expect(beforeInstall.document.sourceSha256).toBe(hash(sourceBeforeInstall));
  const initialFonts = await paragraphFontEvidence(page, calibriMarker);
  expect(initialFonts.families).toHaveLength(1);
  expect(initialFonts.sha256s).not.toContain(null);
  expect(initialFonts.sha256s).not.toContain(regularCarlito.sha256);

  await fixFonts.click();
  const panel = page.locator(workingFontsPanel);
  await expect(page.getByTestId("docx-font-summary")).toHaveText("Fonts updated", { timeout: 180_000 });
  await expect(page.getByTestId("docx-font-count")).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId("docx-font-error")).toHaveCount(0);
  await expect.poll(async () => {
    const components = await page.evaluate<ComponentInfo[]>(`window.__TAURI_INTERNALS__.invoke('list_font_components')`);
    return components.find(({ id }) => id === "ptserif")?.installed;
  }, { timeout: 180_000 }).toBe(true);
  await openFontsPanel(page);
  await expect(panel).toHaveAttribute("data-active-missing", "false");
  await expect(panel.locator('details[open]')).toHaveCount(0);
  await expect.poll(async () => {
    const fonts = await fontPanel(page);
    return { entries: fonts.entries, mappings: fonts.mappings };
  }, { timeout: 120_000 }).toEqual({ entries: [], mappings: ["Calibri shown in Carlito"] });
  await waitFontsSettled(page);

  const ptRequests: FontRequest[] = [400, 700].flatMap((weight) => [
    { family: "PT Serif", weight, style: "normal" as const },
    { family: "PT Serif", weight, style: "italic" as const },
  ]);
  const ptFaces = await resolveFaces(page, ptRequests);
  expect(ptFaces.missing).toEqual([]);
  expect(ptFaces.faces).toHaveLength(4);
  const regularPtSerif = ptFaces.faces.find((face) => face.weight === 400 && face.style === "normal")!;
  expect(regularPtSerif.sha256).toBe(PT_SERIF_REGULAR_SHA256);
  for (const face of ptFaces.faces) {
    expect(face.computedSha256).toBe(face.sha256);
    expect(face.family).toBe("PT Serif");
    expect(face.faceIndex).toBe(0);
    expect(face.signature).not.toBe("ttcf");
    expect(ptSerif.files.some((file) => file.sha256 === face.sha256)).toBe(true);
  }
  for (const file of ptSerif.files) {
    expect(hash(await readFile(resolve(ptSerifDir, file.name)))).toBe(file.sha256);
  }
  expect(await page.evaluate<{ component: string }[]>(`window.__fontEvents`)).toEqual(
    expect.arrayContaining([expect.objectContaining({ component: "ptserif" })]),
  );

  await expect.poll(async () => (await fontEvidence(page)).some((evidence) =>
    evidence.sha256 === regularPtSerif.sha256 && evidence.bytes === regularPtSerif.bytes
      && evidence.status === "loaded" && evidence.registered), { timeout: 60_000 }).toBe(true);
  const registeredCarlitoFamily = async () => (await fontEvidence(page)).find((evidence) =>
    evidence.sha256 === regularCarlito.sha256 && evidence.bytes === regularCarlito.bytes
      && evidence.status === "loaded" && evidence.registered)?.family;
  const expectPaintedCarlito = () => expect.poll(async () => {
    const alias = await registeredCarlitoFamily();
    const primaryFamilies = await primaryParagraphFonts(page, calibriMarker);
    return { alias, primaryFamilies, mapped: !!alias && alias !== "Calibri" && primaryFamilies.length === 1 && primaryFamilies[0] === alias };
  }, { timeout: 60_000 }).toMatchObject({ mapped: true });
  await expectPaintedCarlito();
  const mappedFace = (await fontEvidence(page)).find((evidence) =>
    evidence.sha256 === regularCarlito.sha256 && evidence.registered && evidence.status === "loaded")!;
  const mapped = await live(page);
  expect(mapped.document).toMatchObject({
    sessionId: beforeInstall.document.sessionId,
    sessionRevision: beforeInstall.document.sessionRevision,
    baselineId: beforeInstall.document.baselineId,
    sourceSha256: beforeInstall.document.sourceSha256,
    dirty: false,
  });
  expect(mapped.paragraphs.map(({ text }) => text)).toEqual(paragraphsBeforeInstall);
  expect(hash(await baselineSource(page, mapped))).toBe(hash(sourceBeforeInstall));
  const mappedXml = new TextDecoder().decode(unzipSync(sourceBeforeInstall)["word/document.xml"]);
  expect(mappedXml).toContain('w:ascii="Calibri"');
  expect(mappedXml).not.toContain('w:ascii="Carlito"');

  const workbenchSourcePath = output("workbench-source.docx");
  await writeFile(workbenchSourcePath, sourceBeforeInstall);
  const exportedPath = output("font-roundtrip.docx");
  await page.evaluate(`window.__e2eSetNextSavePath(${scriptValue(exportedPath)})`);
  await chooseDocxAction(page, "docx-download");
  await expect.poll(() => readFile(exportedPath).then(hash, () => null), { timeout: 60_000 }).toBe(beforeInstall.document.sourceSha256);
  const comparison = JSON.parse(execFileSync(python, [resolve("e2e/tests/docx-real-package.py"), workbenchSourcePath, exportedPath], {
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  }));
  await writeFile(output("font-roundtrip-package.json"), JSON.stringify(comparison, null, 2));
  expect(comparison.missingParts).toEqual([]);
  expect(comparison.addedParts).toEqual([]);
  expect(comparison.changedMedia).toEqual([]);
  expect(comparison.changedRelationships).toEqual([]);
  expect(comparison.lostOrModifiedProtectedNodes).toEqual({});
  expect(comparison.paragraphTextChanges).toEqual([]);
  expect(comparison.paragraphCount).toEqual({ before: paragraphsBeforeInstall.length, after: paragraphsBeforeInstall.length });
  const exportedXml = new TextDecoder().decode(unzipSync(await readFile(exportedPath))["word/document.xml"]);
  expect(exportedXml).toContain('w:ascii="Calibri"');
  expect(exportedXml).not.toContain('w:ascii="Carlito"');
  expect(hash(await readFile(primaryPath))).toBe(primaryHash);
  expect(hash(await baselineSource(page, await live(page)))).toBe(hash(sourceBeforeInstall));

  await panel.getByTestId("docx-font-preview-mapping")
    .locator('button[aria-label="Undo font change for Calibri"]').click();
  await expect.poll(async () => (await fontPanel(page)).mappings, { timeout: 60_000 }).toEqual([]);
  await expect.poll(async () => hasAction(await fontPanel(page), "Show in Carlito"), { timeout: 60_000 }).toBe(true);
  await expect(panel.getByTestId("docx-font-fix-all")).toHaveCount(0);
  await expect(page.getByTestId("docx-fix-fonts")).toBeVisible();
  await waitFontsSettled(page);
  const undoFonts = await paragraphFontEvidence(page, calibriMarker);
  const undone = await live(page);
  expect(undone.document).toMatchObject({
    sessionId: beforeInstall.document.sessionId,
    sessionRevision: beforeInstall.document.sessionRevision,
    baselineId: beforeInstall.document.baselineId,
    sourceSha256: beforeInstall.document.sourceSha256,
    dirty: false,
  });
  expect(hash(await baselineSource(page, undone))).toBe(hash(sourceBeforeInstall));
  const firstSourcePath = output("first-session-source.docx");
  await writeFile(firstSourcePath, await baselineSource(page, undone));

  await beginFontCapture(page);
  await clickFontAction(page, "Show in Carlito");
  await expect.poll(async () => (await fontPanel(page)).mappings, { timeout: 60_000 }).toHaveLength(1);
  await waitFontsSettled(page);
  await expectPaintedCarlito();
  await closeWorkingCopy(page);
  expect(hash(await readFile(primaryPath))).toBe(primaryHash);

  await beginFontCapture(page);
  await importAndOpen(page, "Font session isolation", secondary, "separate Word session");
  await expect(page.locator(workingFontsPanel)).toHaveCount(0);
  await openFontsPanel(page);
  await expect.poll(async () => {
    const panel = await fontPanel(page);
    const calibri = panelEntry(panel, "Calibri");
    return {
      state: calibri?.state ?? null,
      mappings: panel.mappings.length,
      preview: calibri?.actions.some((action) => action.text === "Show in Carlito" && !action.disabled) ?? false,
    };
  }, { timeout: 120_000 }).toEqual({ state: "missing", mappings: 0, preview: true });
  await waitFontsSettled(page);
  expect((await fontEvidence(page)).some((evidence) => evidence.sha256 === regularCarlito.sha256)).toBe(false);
  const isolatedFonts = await paragraphFontEvidence(page, isolatedMarker);
  const isolated = await live(page);
  expect(isolated.document.sessionId).not.toBe(beforeInstall.document.sessionId);
  expect(isolated.document.dirty).toBe(false);
  const isolatedSource = await baselineSource(page, isolated);
  expect(isolated.document.sourceSha256).toBe(hash(isolatedSource));
  expect(new TextDecoder().decode(unzipSync(isolatedSource)["word/document.xml"])).toContain('w:ascii="Calibri"');
  expect(hash(await readFile(secondaryPath))).toBe(secondaryHash);
  expect(hash(await readFile(primaryPath))).toBe(primaryHash);

  const verify = expect.configure({ soft: true });
  verify(undoFonts.families).toHaveLength(1);
  verify(undoFonts.families).not.toContain(mappedFace.family);
  verify(undoFonts.sha256s).not.toContain(regularCarlito.sha256);
  verify(undoFonts, "Undo must match an unmapped document with the same installed fonts").toEqual(isolatedFonts);

  await writeFile(output("native-font-faces.json"), JSON.stringify({ ptSerif: ptFaces, carlito: carlitoFaces }, null, 2));
  await writeFile(output("result-synthetic.json"), JSON.stringify({
    outcome: testInfo.errors.length ? "FAILED" : "MACOS_FONT_DETECTION_ONE_CLICK_INSTALL_AND_SESSION_PREVIEW_PASSED",
    host,
    automaticDownload: {
      beforeConsent: false,
      progressEvents: 0,
      packInstalled: false,
      cachePresent: false,
    },
    initialFonts,
    installed: {
      family: "PT Serif",
      pack: "ptserif",
      cache: ptSerifDir,
      files: ptSerif.files.map((file) => file.name),
      nativeFaces: ptFaces.faces,
      sessionId: beforeInstall.document.sessionId,
      sourceSha256: beforeInstall.document.sourceSha256,
    },
    preview: {
      from: "Calibri",
      to: "Carlito",
      metricCompatible: true,
      nativeFace: regularCarlito,
      fontFace: mappedFace,
      sourceSha256: mapped.document.sourceSha256,
      sourceXmlKeptCalibri: true,
    },
    undo: {
      mappingRemoved: true,
      primaryFamilies: undoFonts.families,
      fontFaceSha256s: undoFonts.sha256s,
      sourceSha256: undone.document.sourceSha256,
    },
    roundtrip: {
      comparison,
      sourceHashUnchanged: true,
      previewFamilyNotWritten: true,
    },
    sessionIsolation: {
      firstSessionId: beforeInstall.document.sessionId,
      secondSessionId: isolated.document.sessionId,
      mappingCount: 0,
      primaryFamilies: isolatedFonts.families,
      fontFaceSha256s: isolatedFonts.sha256s,
      firstSource: firstSourcePath,
      secondSource: secondaryPath,
    },
    scope: "Synthetic DOCX through the macOS desktop app, native font IPC, isolated application font cache, editor FontFace bytes and Workbench import/export. One toolbar click installs PT Serif and previews Calibri with Carlito without a manual refresh. The source keeps Calibri. Microsoft proprietary packages and the Settings-only acquisition path, Word/WPS fidelity, PDF rendering and journal compliance are outside this run.",
  }, null, 2));
  await page.evaluate(`window.__fontUnlisten?.()`);
});
