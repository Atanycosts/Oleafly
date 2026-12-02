import { execFile, spawn } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { OpenedWordDocument } from "../../src/lib/docx-file";
import type { DocxRecoveryListing, DocxRecoverySnapshot } from "../../src/lib/docx-recovery";
import type { JournalConnection, JournalProject } from "../../src/lib/journal-workbench";
import { expect, test } from "../fixtures";
import { createBlankProject } from "../helpers";
import { chooseDocxAction, openDocxMenu } from "../helpers/docx-actions";
import { journalRequest, live, sha256, type Page } from "../helpers/word-manuscript-live";
import { openProjectDocx, placeWordCaret, saveProjectDocx, waitForWordDocument } from "../helpers/word-workspace";
import { scriptValue } from "../script-value";

const CLI = process.env.OLEAFLY_DOCX_MCP_CLI;
const DATA_DIR = process.env.OLEAFLY_DATA_DIR;
const FILE = "mcp-saved-sync.docx";
const ORIGINAL = "Original manuscript paragraph.";
const SECOND = "This paragraph stays unchanged.";
const EXTERNAL = "Saved by the independent client.";
const LOCAL = " Local uncommitted edit.";
const LATER = " Saved by the desktop.";
const APPROVED = "Saved through the desktop approval card.";
const runCli = promisify(execFile);

type Tool = {
  name: string;
  annotations?: { readOnlyHint?: boolean };
  inputSchema?: { required?: string[] };
};
type ToolResult<T> = {
  content: { type: "text"; text: string }[];
  structuredContent?: T;
  isError?: boolean;
};
type BaselineResult = { status: string; request_id: string; result_baseline_id: string | null };
type BaselineRefusal = { http_status: number; workbench: BaselineResult };
type SavedExport = {
  baseline_id: string;
  source_sha256: string;
  content_base64?: string;
  chunk_base64?: string;
  offset: number;
  next_offset: number | null;
  total_bytes: number;
};

function manuscript(first: string, documentPadding = ""): Buffer {
  return Buffer.from(zipSync({
    "[Content_Types].xml": strToU8(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
    "word/document.xml": strToU8(
      `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t xml:space="preserve">${first}</w:t></w:r></w:p><w:p><w:r><w:t>${SECOND}</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr></w:body></w:document>${documentPadding}`,
    ),
  }, documentPadding ? { level: 0 } : {}));
}

function documentXml(bytes: Uint8Array) {
  return strFromU8(unzipSync(bytes)["word/document.xml"]);
}

function stdio(args: string[]) {
  const child = spawn(resolve(CLI!), ["mcp", ...args], { stdio: ["pipe", "pipe", "pipe"] });
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise<void>((complete) => child.once("close", () => complete()));
  let diagnostics = "";
  let nextId = 0;
  child.stderr.setEncoding("utf8").on("data", (text: string) => { diagnostics += text; });
  child.on("error", (error) => { diagnostics += error.message; });
  child.stdin.on("error", (error) => { diagnostics += error.message; });

  async function send(message: Record<string, unknown>) {
    await new Promise<void>((complete, fail) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, (error) => {
        if (error) fail(error);
        else complete();
      });
    });
  }

  async function rpc<T>(method: string, params = {}) {
    const id = ++nextId;
    await send({ id, method, params });
    const line = await replies.next();
    if (line.done) throw new Error(`Oleafly MCP closed during ${method}. ${diagnostics.trim()}`);
    const reply = JSON.parse(line.value) as { id: number; result: T; error?: { message: string } };
    expect(reply.id).toBe(id);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }

  return {
    async initialize() {
      const init = await rpc<{ serverInfo: { name: string } }>("initialize", {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "oleafly-e2e", version: "1" },
      });
      expect(init.serverInfo.name).toBe("oleafly");
      await send({ method: "notifications/initialized", params: {} });
    },
    list: () => rpc<{ tools: Tool[] }>("tools/list"),
    call: <T>(name: string, arguments_: Record<string, unknown> = {}) =>
      rpc<ToolResult<T>>("tools/call", { name, arguments: arguments_ }),
    async close() {
      child.stdin.end();
      child.kill();
      await closed;
    },
  };
}

function result<T>(reply: ToolResult<T>): T {
  expect(reply.isError, reply.content.map(({ text }) => text).join("\n")).not.toBe(true);
  return reply.structuredContent ?? JSON.parse(reply.content[0].text) as T;
}

async function exportSavedDocx(client: ReturnType<typeof stdio>, projectId: string, baselineId: string) {
  const chunks: Buffer[] = [];
  let offset = 0;
  let sourceSha = "";
  for (;;) {
    const reply = await client.call<SavedExport>("export_saved_docx", {
      project_id: projectId, baseline_id: baselineId, offset,
    });
    const page = result(reply);
    expect(page.baseline_id).toBe(baselineId);
    expect(page.offset).toBe(offset);
    expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(2 * 1024 * 1024);
    sourceSha ||= page.source_sha256;
    expect(page.source_sha256).toBe(sourceSha);
    const encoded = page.chunk_base64 ?? page.content_base64!;
    expect(reply.content[0].text).not.toContain(encoded);
    const chunk = Buffer.from(encoded, "base64");
    chunks.push(chunk);
    offset += chunk.length;
    if (page.next_offset === null) {
      const bytes = Buffer.concat(chunks);
      expect(bytes.length).toBe(page.total_bytes);
      expect(sha256(bytes)).toBe(sourceSha);
      return bytes;
    }
    expect(chunk.length).toBeGreaterThan(0);
    expect(page.next_offset).toBe(offset);
  }
}

async function enableDesktopBridge(page: Page) {
  await page.evaluate(`(async () => {
    const api = await import("/src/lib/tauri.ts");
    const bridge = await import("/src/lib/mcp-bridge.ts");
    await api.setConfig({ ...await api.getConfig(), mcp_approval_policy: 'ask', mcp_read_only: false });
    await api.mcpSetEnabled(true);
    await bridge.startMcpBridge();
    await bridge.refreshMcpRegistry();
  })()`);
}

async function pendingCheckpoint(page: Page, workbenchId: string) {
  const listing = await page.evaluate<DocxRecoveryListing>(
    `import("/src/lib/docx-recovery.ts").then(m => m.listDocxRecovery())`,
  );
  expect(listing.failures).toEqual([]);
  const metadata = listing.snapshots.find((item) => item.workbenchProjectId === workbenchId);
  expect(metadata?.taskState?.pendingSave).toBeDefined();
  return page.evaluate<Omit<DocxRecoverySnapshot, "bytes"> & { bytes: number[] }>(
    `import("/src/lib/docx-recovery.ts").then(async m => {
      const snapshot = await m.readDocxRecovery(${scriptValue(metadata)});
      if (!snapshot) throw new Error('Pending Word save checkpoint is missing');
      return { ...snapshot, bytes: Array.from(snapshot.bytes) };
    })`,
  );
}

test("desktop Word keeps edits and resolves both baseline conflicts with the independent MCP client", async ({ tauriPage: page }, testInfo) => {
  test.skip(!CLI || !DATA_DIR, "Requires OLEAFLY_DOCX_MCP_CLI and an isolated OLEAFLY_DATA_DIR with Workbench running.");
  test.setTimeout(300_000);

  const library = await realpath(join(DATA_DIR!, "journal-library"));
  type Descriptor = {
    instance: { address: string; owner: string; library_root: string; instance_id: string };
    token: string;
  };
  const readDescriptor = async () => JSON.parse(await readFile(join(library, ".oleafly-workbench", "instance.json"), "utf8")) as Descriptor;
  const descriptor = await readDescriptor();
  expect(descriptor.instance).toMatchObject({ library_root: library, owner: "independent" });
  expect(descriptor.instance.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/?$/);
  const replay = async (payload: Record<string, unknown>) => {
    const current = await readDescriptor();
    const response = await fetch(new URL("/api/baseline", current.instance.address), {
      method: "POST",
      headers: { "content-type": "application/json", "X-RFW-Token": current.token },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, workbench: await response.json() as BaselineResult };
  };
  const lifecycle = async (action: "stop" | "start") => {
    const { stdout } = await runCli(resolve(CLI!), ["workbench", action, "--library-root", library, "--json"], { timeout: 35_000 });
    return JSON.parse(stdout) as { state: string; instance?: Descriptor["instance"] };
  };

  const original = manuscript(ORIGINAL);
  const originalSha256 = sha256(original);
  await page.evaluate(`import("/src/store/settings.ts").then(m => m.useSettingsStore.getState().setUiLocalePreference('en'))`);
  await page.waitForFunction(`document.documentElement.lang === 'en'`, 10_000);
  if (await page.evaluate<boolean>(`!!document.querySelector('[title="Back to library"]')`)) {
    await page.click('[title="Back to library"]');
  }
  await createBlankProject(page, `DOCX MCP synchronization ${Date.now()}`);
  await page.evaluate(`import("/src/store/compile.ts").then(m => m.useCompileStore.getState().setAutoCompile(false))`);
  const appProjectId = await saveProjectDocx(page, FILE, original);
  const authorFile = join(DATA_DIR!, "projects", appProjectId, FILE);
  expect(sha256(await readFile(authorFile))).toBe(originalSha256);
  await openProjectDocx(page, FILE);
  const connection = await page.evaluate<JournalConnection>(
    `import("/src/lib/journal-workbench.ts").then(m => m.connectJournalWorkbench())`,
  );
  expect(connection).toMatchObject({ libraryRoot: library, externallyManaged: true });
  const opened = await waitForWordDocument(page, (document) => !document.dirty && document.sourceSha256 === originalSha256);
  const { workbenchProjectId: manuscriptId, baselineId: firstBaseline, sessionId } = opened.document;

  await enableDesktopBridge(page);
  const headlessArgs = ["--library-root", library, "--workbench-project", manuscriptId];
  const headless = stdio(headlessArgs);
  const desktop = stdio(["--bridge", "always"]);
  const reader = stdio([...headlessArgs, "--read-only"]);
  const versions = async () => result(await headless.call<{
    current_baseline_id: string;
    baselines: { baseline_id: string }[];
  }>("list_docx_versions", { project_id: manuscriptId }));
  try {
    await Promise.all([headless.initialize(), desktop.initialize(), reader.initialize()]);
    const headlessTools = (await headless.list()).tools;
    expect(headlessTools.map(({ name }) => name).sort()).toEqual([
      "export_saved_docx", "list_docx_manuscripts", "list_docx_versions", "read_docx_check",
      "read_saved_docx", "run_docx_check", "submit_saved_docx",
    ]);
    expect(headlessTools.find(({ name }) => name === "export_saved_docx")?.annotations?.readOnlyHint).toBe(true);
    expect(headlessTools.find(({ name }) => name === "submit_saved_docx")?.annotations?.readOnlyHint).toBe(false);
    const readerNames = (await reader.list()).tools.map(({ name }) => name);
    expect(readerNames).toContain("export_saved_docx");
    expect(readerNames).not.toContain("submit_saved_docx");
    expect(readerNames).not.toContain("run_docx_check");
    await expect(reader.call("submit_saved_docx")).rejects.toThrow("unknown tool: submit_saved_docx");

    await expect.poll(async () => (await desktop.list()).tools.find(({ name }) => name === "save_docx_document")?.inputSchema?.required, { timeout: 20_000 }).toContain("session_id");
    expect((await desktop.list()).tools.map(({ name }) => name).filter((name) => /(?:create|start|adopt).*candidate/.test(name))).toEqual([]);
    const linked = result(await desktop.call<{ projects: { project_id: string; name: string }[] }>("list_docx_manuscripts"));
    const manuscriptTitle = FILE.slice(0, -".docx".length);
    expect(linked.projects).toMatchObject([{ project_id: manuscriptId, name: manuscriptTitle }]);

    const insert = async (before: typeof opened, marker: string) => {
      const text = before.paragraphs[0].text;
      await expect(page.locator('[data-testid="docx-editor-surface"] .docx-paragraph-fragment').filter({ hasText: text }).first()).toBeVisible();
      await placeWordCaret(page, text, text.length);
      await page.keyboard.insertText(marker);
      const edited = await waitForWordDocument(page, (document) => document.dirty && document.sessionRevision > before.document.sessionRevision);
      expect(edited.paragraphs.map(({ text }) => text)).toEqual([`${text}${marker}`, SECOND]);
      return edited;
    };
    const edited = await insert(opened, LOCAL);
    const invalid = await desktop.call("save_docx_document", { expected_revision: edited.document.sessionRevision });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toContain("session_id");

    const heldSave = desktop.call<BaselineRefusal>("save_docx_document", {
      session_id: sessionId, expected_revision: edited.document.sessionRevision,
    });
    void heldSave.catch(() => {});
    await expect(page.getByTestId("mcp-approval-panel")).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => page.evaluate<string[]>(`window.__mcpQueue()`)).toEqual([
      expect.stringContaining(":save_docx_document"),
    ]);

    const externalBytes = manuscript(EXTERNAL);
    const submitted = result(await headless.call<BaselineResult>("submit_saved_docx", {
      project_id: manuscriptId, expected_baseline_id: firstBaseline,
      request_id: `mcp-external-${Date.now()}`, filename: FILE,
      reason: "Submit an independently saved manuscript", content_base64: externalBytes.toString("base64"),
    }));
    expect(submitted.status).toBe("APPLIED");
    const externalBaseline = submitted.result_baseline_id!;
    expect(externalBaseline).toBeTruthy();
    expect(externalBaseline).not.toBe(firstBaseline);

    await expect(page.getByTestId("docx-newer-saved-version")).toBeVisible({ timeout: 45_000 });
    const observed = await live(page);
    expect(observed.document).toEqual(edited.document);
    expect(observed.paragraphs.map(({ text }) => text)).toEqual([`${ORIGINAL}${LOCAL}`, SECOND]);
    expect(await page.evaluate<string>(`window.__mcpDecide('approve')`)).toContain("approve:save_docx_document");
    const heldResponse = await heldSave;
    expect(heldResponse.isError).toBe(true);
    expect(heldResponse.structuredContent?.http_status).toBe(409);
    await expect(page.getByTestId("docx-workspace").getByRole("alert").filter({ hasText: "A newer draft exists" })).toBeVisible();
    expect(await exportSavedDocx(desktop, manuscriptId, externalBaseline)).toEqual(externalBytes);
    const checkpoint = await pendingCheckpoint(page, manuscriptId);
    const pending = checkpoint.taskState!.pendingSave!;
    const recoveryBytes = Buffer.from(checkpoint.bytes);
    expect(checkpoint.baseBaselineId).toBe(firstBaseline);
    expect(checkpoint.revision).toBe(edited.document.sessionRevision);
    expect(checkpoint.contentSha256).toBe(sha256(recoveryBytes));
    expect(documentXml(recoveryBytes)).toContain(LOCAL.trim());
    expect(documentXml(recoveryBytes)).not.toContain(EXTERNAL);
    const pendingReplay = {
      project_id: pending.projectId, expected_baseline_id: pending.expectedBaselineId,
      request_id: pending.requestId, reason: pending.reason, filename: pending.filename,
      content_base64: recoveryBytes.toString("base64"),
    };
    const refused = await replay(pendingReplay);
    expect(refused).toMatchObject({ status: 409, workbench: {
      status: "BASELINE_CONFLICT", request_id: pending.requestId, result_baseline_id: null,
    } });
    expect(heldResponse.structuredContent).toEqual({ http_status: 409, workbench: refused.workbench });
    expect(await replay(pendingReplay)).toEqual(refused);
    expect((await live(page)).document).toEqual(edited.document);

    const failedDraft = testInfo.outputPath("refused-working-copy.docx");
    await page.evaluate(`window.__e2eSetNextSavePath(${scriptValue(failedDraft)})`);
    await page.getByText("Download DOCX", { exact: true }).click();
    await expect.poll(() => readFile(failedDraft).then(sha256, () => null), { timeout: 15_000 })
      .toBe(checkpoint.contentSha256);
    expect(await readFile(failedDraft)).toEqual(recoveryBytes);

    await openDocxMenu(page);
    await page.getByTestId("docx-open-versions").click();
    const history = page.getByTestId("docx-version-history");
    await expect(history.getByTestId("docx-version-row")).toHaveCount(2);
    await expect(history.locator(`[data-baseline-id="${externalBaseline}"]`)).toContainText("Current saved version");
    await expect(history.locator(`[data-baseline-id="${firstBaseline}"]`)).toBeVisible();
    await page.locator('[data-testid="docx-workspace"] button[aria-label="Close"]').click();
    await page.getByText("Don\u2019t save", { exact: true }).click();
    await expect(page.getByTestId("docx-workspace")).toHaveCount(0, { timeout: 30_000 });
    await openProjectDocx(page, FILE);
    const reopened = await waitForWordDocument(page, (document) => !document.dirty && document.baselineId === externalBaseline);
    expect(reopened.paragraphs.map(({ text }) => text)).toEqual([EXTERNAL, SECOND]);
    expect(reopened.document.sessionId).not.toBe(sessionId);

    let staleSessionFinished = false;
    const staleSessionSave = desktop.call("save_docx_document", {
      session_id: sessionId, expected_revision: reopened.document.sessionRevision,
    }).then((reply) => {
      staleSessionFinished = true;
      return reply;
    });
    void staleSessionSave.catch(() => {});
    await expect.poll(async () => ({
      finished: staleSessionFinished,
      queue: await page.evaluate<string[]>(`window.__mcpQueue()`),
    }), { timeout: 10_000 }).toEqual({ finished: true, queue: [] });
    const staleSession = await staleSessionSave;
    expect(staleSession.isError).toBe(true);
    expect(staleSession.content[0].text).toContain("is not bound to the Agent for this project");
    await expect(page.getByTestId("mcp-approval-panel")).toHaveCount(0);

    const target = reopened.paragraphs[0];
    const replace = desktop.call("replace_docx_text_range", {
      session_id: reopened.document.sessionId,
      expected_revision: reopened.document.sessionRevision,
      paragraph_ref: target.paragraphRef,
      range: { start: 0, end: target.modelText.length },
      expected_text: target.modelText,
      replacement: `${EXTERNAL}${LATER}`,
    });
    void replace.catch(() => {});
    await expect(page.getByTestId("mcp-approval-panel")).toBeVisible({ timeout: 20_000 });
    expect(await page.evaluate<string>(`window.__mcpDecide('approve')`)).toContain("approve:replace_docx_text_range");
    result(await replace);
    const later = await waitForWordDocument(page, (document) =>
      document.dirty && document.sessionId === reopened.document.sessionId
        && document.sessionRevision > reopened.document.sessionRevision,
    );
    expect(later.document.baselineId).toBe(externalBaseline);
    expect(later.paragraphs.map(({ text }) => text)).toEqual([`${EXTERNAL}${LATER}`, SECOND]);

    const latex = "\\hat{x}";
    const math = desktop.call("write_docx_equation", {
      session_id: later.document.sessionId,
      expected_revision: later.document.sessionRevision,
      paragraph_ref: later.paragraphs[0].paragraphRef,
      offset: EXTERNAL.length,
      latex,
      display: false,
    });
    void math.catch(() => {});
    const equationApproval = page.getByTestId("mcp-approval-panel");
    await expect(equationApproval.getByTestId("docx-equation-after")).toContainText(latex);
    await equationApproval.getByTestId("tool-confirm-approve").click();
    result(await math);
    const withEquation = await waitForWordDocument(page, (document) =>
      document.dirty && document.sessionId === later.document.sessionId
        && document.sessionRevision > later.document.sessionRevision,
    );
    expect(withEquation.paragraphs[0].modelText).toBe(`${EXTERNAL}\uFFFC${LATER}`);
    expect(withEquation.paragraphs[0].atoms).toMatchObject([
      { kind: "math", modelRange: { start: EXTERNAL.length, end: EXTERNAL.length + 1 } },
    ]);
    expect(withEquation.paragraphs[1].modelText).toBe(SECOND);

    await test.step("Resume the open Word draft and both MCP routes after Workbench restarts", async () => {
      async function downloadDraft(name: string) {
        const path = testInfo.outputPath(name);
        await page.evaluate(`window.__e2eSetNextSavePath(${scriptValue(path)})`);
        await chooseDocxAction(page, "docx-download");
        await expect.poll(() => readFile(path).then(bytes => bytes.length, () => 0)).toBeGreaterThan(0);
        return readFile(path);
      }
      const before = await downloadDraft("workbench-before-restart.docx");
      const query = new URLSearchParams({ project_id: manuscriptId });
      expect(await lifecycle("stop")).toMatchObject({ state: "stopped" });
      try {
        await expect(journalRequest(page, `/api/project?${query}`)).rejects.toThrow(/independent Workbench is stopped/i);
        expect((await desktop.call("list_docx_versions", { project_id: manuscriptId })).isError).toBe(true);
      } finally {
        const restarted = await lifecycle("start");
        expect(restarted).toMatchObject({ state: "running", instance: {
          library_root: library, owner: "independent", instance_id: expect.any(String),
        } });
        expect(restarted.instance?.instance_id).not.toBe(descriptor.instance.instance_id);
      }

      const metadata = await page.evaluate<OpenedWordDocument>(
        `window.__TAURI_INTERNALS__.invoke('journal_word_open', ${scriptValue({ projectId: appProjectId, path: FILE })})`,
      );
      expect(metadata.project).toMatchObject({ project_id: manuscriptId, baseline_id: externalBaseline });
      expect(await journalRequest<JournalProject>(page, `/api/project?${query}`)).toMatchObject({ baseline_id: externalBaseline });
      const retained = await versions();
      expect(retained.current_baseline_id).toBe(externalBaseline);
      expect(retained.baselines.map(({ baseline_id }) => baseline_id)).toEqual([firstBaseline, externalBaseline]);
      expect(result(await desktop.call("list_docx_versions", { project_id: manuscriptId }))).toEqual(retained);
      expect(await live(page)).toEqual(withEquation);
      expect(await downloadDraft("workbench-after-restart.docx")).toEqual(before);
    });

    const save = page.getByTestId("docx-save");
    await expect(save).toBeEnabled();
    await save.click();
    const desktopSaved = await waitForWordDocument(page, (document) =>
      !document.dirty && document.baselineId !== externalBaseline && document.sessionRevision === withEquation.document.sessionRevision,
    );
    const stale = {
      project_id: manuscriptId, expected_baseline_id: externalBaseline,
      request_id: `mcp-stale-${Date.now()}`, filename: FILE,
      reason: "Submit a stale independent version after the desktop save",
      content_base64: manuscript("This stale edit must not become a version.").toString("base64"),
    };
    const staleResponse = await headless.call<BaselineRefusal>("submit_saved_docx", stale);
    expect(staleResponse.isError).toBe(true);
    expect(staleResponse.structuredContent).toMatchObject({ http_status: 409, workbench: {
      status: "BASELINE_CONFLICT", request_id: stale.request_id, result_baseline_id: null,
    } });
    expect(await replay(stale)).toEqual({ status: 409, workbench: staleResponse.structuredContent!.workbench });
    const savedVersions = await versions();
    expect(savedVersions.current_baseline_id).toBe(desktopSaved.document.baselineId);
    expect(savedVersions.baselines.map(({ baseline_id }) => baseline_id)).toEqual([firstBaseline, externalBaseline, desktopSaved.document.baselineId]);
    const finalBytes = await exportSavedDocx(headless, manuscriptId, desktopSaved.document.baselineId!);
    expect(sha256(finalBytes)).toBe(desktopSaved.document.sourceSha256);
    expect(documentXml(finalBytes)).toContain(LATER.trim());
    expect(documentXml(finalBytes)).toMatch(/<(?:[\w-]+:)?oMath(?:\s|>)/);

    // A stored XML comment makes the request exceed the ordinary 4 MiB frame
    // without replacing the editor content or needing a large fixture file.
    const approvedBytes = manuscript(APPROVED, `<!--${" ".repeat(3_200_000)}-->`);
    const desktopSubmission = {
      project_id: manuscriptId, expected_baseline_id: desktopSaved.document.baselineId,
      request_id: `mcp-desktop-${Date.now()}`, filename: "client-supplied-name.docx",
      reason: "Submit an exact new version of the linked manuscript",
      content_base64: approvedBytes.toString("base64"),
    };
    expect(JSON.stringify(desktopSubmission).length).toBeGreaterThan(4 * 1024 * 1024);
    async function decideSubmission(decision: "approve" | "reject") {
      const request = desktop.call<BaselineResult>("submit_saved_docx", desktopSubmission);
      void request.catch(() => {});
      const approval = page.getByTestId("mcp-approval-panel");
      await expect(approval.getByTestId("tool-confirm-docx-target")).toHaveText(manuscriptTitle, { timeout: 20_000 });
      await expect(approval).toContainText(desktopSubmission.reason);
      expect(await versions()).toEqual(savedVersions);
      expect(await page.evaluate<string>(`window.__mcpDecide(${scriptValue(decision)})`)).toContain(`${decision}:submit_saved_docx`);
      return request;
    }
    const declined = await decideSubmission("reject");
    expect(declined.isError).toBe(true);
    expect(declined.content[0].text).toContain("declined");
    expect(await versions()).toEqual(savedVersions);

    const approved = result(await decideSubmission("approve"));
    expect(approved).toMatchObject({ status: "APPLIED", request_id: desktopSubmission.request_id });
    const approvedBaseline = approved.result_baseline_id!;
    const afterApproval = await versions();
    expect(afterApproval.current_baseline_id).toBe(approvedBaseline);
    expect(afterApproval.baselines.map(({ baseline_id }) => baseline_id)).toEqual([
      firstBaseline, externalBaseline, desktopSaved.document.baselineId, approvedBaseline,
    ]);
    expect(await exportSavedDocx(reader, manuscriptId, approvedBaseline)).toEqual(approvedBytes);
    expect(await exportSavedDocx(desktop, manuscriptId, approvedBaseline)).toEqual(approvedBytes);
    expect(await exportSavedDocx(reader, manuscriptId, firstBaseline!)).toEqual(original);

    await page.locator('[data-testid="docx-workspace"] button[aria-label="Close"]').click();
    await expect(page.getByTestId("docx-workspace")).toHaveCount(0, { timeout: 30_000 });
    await openProjectDocx(page, FILE);
    const beforeDisconnect = await waitForWordDocument(page, (document) =>
      !document.dirty && document.baselineId === approvedBaseline,
    );
    const approvedParagraph = beforeDisconnect.paragraphs[0];
    expect(approvedParagraph.text).toBe(APPROVED);
    const disconnectedEdit = desktop.call("replace_docx_text_range", {
      session_id: beforeDisconnect.document.sessionId,
      expected_revision: beforeDisconnect.document.sessionRevision,
      paragraph_ref: approvedParagraph.paragraphRef,
      range: { start: 0, end: approvedParagraph.modelText.length },
      expected_text: approvedParagraph.modelText,
      replacement: "An interrupted request must not change this paragraph.",
    }).then((reply) => reply.content[0].text, (error: Error) => error.message);
    const approvalPanel = page.getByTestId("mcp-approval-panel");
    await expect(approvalPanel).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => page.evaluate<string[]>(`window.__mcpQueue()`)).toEqual([
      expect.stringContaining(":replace_docx_text_range"),
    ]);
    try {
      await page.evaluate(`window.__mcpDisconnectRenderer()`);
      expect(await disconnectedEdit).toMatch(/authorization was revoked|declined|cancelled/i);
      await expect(approvalPanel).toHaveCount(0);
      expect(await page.evaluate<string>(`window.__mcpDecide('approve')`)).toBe("empty");
    } finally {
      await page.evaluate(`import("/src/lib/mcp-bridge.ts").then(m => m.startMcpBridge())`);
    }
    const afterDisconnect = await live(page);
    expect(afterDisconnect.document).toEqual(beforeDisconnect.document);
    expect(afterDisconnect.paragraphs.map(({ text }) => text)).toEqual([APPROVED, SECOND]);
    expect(await versions()).toEqual(afterApproval);
    expect(await page.evaluate<string[]>(`window.__mcpQueue()`)).toEqual([]);

    const readOnly = (enabled: boolean) => page.evaluate(`import("/src/lib/tauri.ts").then(async (api) => {
      await api.setConfig({ ...await api.getConfig(), mcp_read_only: ${scriptValue(enabled)} });
    })`);
    await readOnly(true);
    try {
      const forbidden = await desktop.call("submit_saved_docx", desktopSubmission);
      expect(forbidden.isError).toBe(true);
      expect(forbidden.content[0].text).toContain("read-only");
      await page.evaluate(`import("/src/lib/mcp-bridge.ts").then(m => m.refreshMcpRegistry())`);
      const names = (await desktop.list()).tools.map(({ name }) => name);
      for (const name of ["submit_saved_docx", "run_docx_check", "replace_docx_text_range", "write_docx_equation", "save_docx_document"]) {
        expect(names).not.toContain(name);
      }
      expect(names).toContain("export_saved_docx");
      expect(await versions()).toEqual(afterApproval);
      await expect(approvalPanel).toHaveCount(0);
    } finally {
      await readOnly(false);
      await page.evaluate(`import("/src/lib/mcp-bridge.ts").then(m => m.refreshMcpRegistry())`);
    }
    expect(sha256(await readFile(authorFile))).toBe(originalSha256);
  } finally {
    await Promise.all([headless.close(), desktop.close(), reader.close()]);
  }
});
