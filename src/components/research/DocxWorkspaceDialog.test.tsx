// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";
import { StrictMode } from "react";
import { openTreeSession } from "@docx-editor.dev/core/binding";
import type { TreeDocxSessionView } from "@docx-editor.dev/core/editor";
import { JournalWorkbenchError, type JournalCheck, type JournalProject, type JournalState, type JournalWorld } from "@/lib/journal-workbench";
import type { DocxParagraph, DocxSession, DocxTarget } from "@/lib/docx-session";
import type { EditorSnapshot } from "@docx-editor.dev/core/contracts/editor";
import type { DocxSave, DocxSource } from "@/lib/docx-workbench";
import type { DocxCandidateReviewRecord, DocxCandidateReviewView } from "@/lib/docx-format-candidate-review";
import type { DocxRecoveryMetadata, DocxRecoverySaveOperation, DocxRecoverySnapshot } from "@/lib/docx-recovery";
import type { DocxSaveResult } from "@oleafly/ai-tools";
import en from "@/i18n/locales/en/researchTools.json" with { type: "json" };
import enEditor from "@/i18n/locales/en/editor.json" with { type: "json" };
import { projectLeaveAllowed } from "@/lib/project-leave-guards";
import { acquireEditorMutationLease } from "@/lib/editor-mutation-lease";
import { runDocxHistory } from "@/lib/docx-history";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useDocxWorkspaceStore } from "@/store/docx-workspace";
import { useFontPacksStore } from "@/store/font-packs";
import { useWorkspaceSurfaceStore } from "@/store/workspace-surface";
import { useZenStore } from "@/store/zen";
import { useAgentWorkspaceStore } from "@/store/agent-workspace";
import { useMaterialAnnotationsStore } from "@/store/material-annotations";
import { i18n } from "@/i18n";

const mocks = vi.hoisted(() => ({
  loadSource: vi.fn(),
  readCandidateReview: vi.fn(),
  loadCandidateReviewView: vi.fn(),
  prepareFormatCandidate: vi.fn(),
  saveCandidateReview: vi.fn(),
  wordOriginalSha256: vi.fn(),
  adoptFormatCandidate: vi.fn(),
  validateFormatCandidate: vi.fn(),
  prepareSave: vi.fn(),
  saveBaseline: vi.fn(),
  commitRecovery: vi.fn(),
  resumeRecovery: vi.fn(),
  saveRecovery: vi.fn(),
  readRecovery: vi.fn(),
  clearRecovery: vi.fn(),
  discardRecovery: vi.fn(),
  listRecovery: vi.fn(),
  contentHash: vi.fn(),
  settleActivity: vi.fn(),
  bindTask: vi.fn(),
  retainFormat: vi.fn(),
  templateCheck: vi.fn(),
  inspectFonts: vi.fn(),
  probeFonts: vi.fn(),
  fontOptions: null as null | Parameters<typeof import("@/lib/docx-fonts").createDocxFontResolver>[0],
  workingFontOptions: [] as Parameters<typeof import("@/lib/docx-fonts").createDocxFontResolver>[0][],
  fontErrors: null as null | ((cause: Error) => void),
  editorDocument: null as Uint8Array | null,
  fontShaping: undefined as { maxFontBytes: number } | undefined,
  runInlineCompletion: vi.fn(),
  createSession: vi.fn(),
  getConfig: vi.fn(),
  journalRequest: vi.fn(),
  editorSave: vi.fn(),
  prepareEditorSave: vi.fn(),
  downloadCopy: vi.fn(),
  downloadSavedPdf: vi.fn(),
  editorMounted: vi.fn(),
  editorUnmounted: vi.fn(),
  renderFonts: vi.fn(),
  loadPdf: vi.fn(),
  pdfSelection: null as import("@/components/pdf/PdfViewer").PdfTextSelection | null,
  findRenderer: vi.fn(),
  applySuggestion: vi.fn(),
  registerAgentSession: vi.fn(),
  revokeWordApproval: vi.fn(),
  updateAgentSession: vi.fn(),
  unregisterAgentSession: vi.fn(),
  editorMounts: [] as { document: Uint8Array; mode: "edit" | "view" | "suggesting"; colorMode?: string; fonts?: unknown }[],
  editorListeners: new Map<string, (value: unknown) => void>(),
  editor: {
    captureSnapshot: () => ({
      revision: mocks.createSession.mock.results.at(-1)?.value.revision(),
      bytes: mocks.editorSave(),
    }),
    prepareSave: (options: { refreshFields: boolean }) => mocks.prepareEditorSave(options),
    exec: vi.fn(),
    getEditingMode: vi.fn(() => "editing"),
    setEditingMode: vi.fn(() => ({ ok: true })),
    setFonts: vi.fn(),
    scrollToAnchor: vi.fn(),
    highlightAnchor: vi.fn(),
    clearAnchorHighlight: vi.fn(),
    on: vi.fn((event: string, listener: (value: unknown) => void) => {
      mocks.editorListeners.set(event, listener);
      return () => { mocks.editorListeners.delete(event); };
    }),
    query: vi.fn(() => ""),
    measurement: { measurer: "fixed" as "fixed" | "shaped", resolving: false, producer: undefined as string | undefined },
    fontMeasurement: () => mocks.editor.measurement,
    surface: null as { session: TreeDocxSessionView } | null,
    editorSnapshot: {
      isLoading: false,
      isOpening: false,
      parseError: null,
      page: { current: 1, total: 1 },
      selection: null as EditorSnapshot["selection"],
      selectionCollapsed: true,
    },
    snapshot: () => mocks.editor.editorSnapshot,
  },
}));

vi.mock("@docx-editor.dev/react", async () => {
  const React = await import("react");
  return {
    useDocxEditor: () => mocks.editor,
    useFonts: (source: unknown) => source,
    useEditorState: (selector: (snapshot: ReturnType<typeof mocks.editor.snapshot>) => unknown) => selector(mocks.editor.snapshot()),
    useScopedChromeAnchor: () => ({ ref: () => {}, style: { visibility: "hidden" } }),
    useEditorCommand: (slot: string) => ({ isEnabled: true, isActive: false,
      execute: () => mocks.editor.exec({ type: slot === "history.redo" ? "redo" : slot === "history.undo" ? "undo" : slot }),
    }),
    useEditorValueCommand: () => ({ value: 22, isEnabled: true, execute: vi.fn() }),
    useFontFamily: () => ({ value: "Cambria", options: ["Cambria"], isEnabled: true, setValue: vi.fn() }),
    DocxEditor: { Root: function MockDocxEditorRoot(
      props: {
        children?: React.ReactNode;
        document: Uint8Array;
        fontShaping: { maxFontBytes: number };
        mode: "edit" | "view" | "suggesting";
        colorMode?: string;
        fonts?: unknown;
        onFontError?: (cause: Error) => void;
      },
    ) {
      mocks.editorDocument = props.document;
      mocks.fontShaping = props.fontShaping;
      if (props.mode === "edit") mocks.fontErrors = props.onFontError ?? null;
      React.useEffect(() => {
        mocks.editorMounts.push({ document: props.document, mode: props.mode, colorMode: props.colorMode, fonts: props.fonts });
        mocks.editorMounted();
        return () => mocks.editorUnmounted();
      }, []);
      return <div data-testid="mock-docx-editor">{props.children}</div>;
    }, Viewport: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
      Content: () => null, Loading: () => null, OpenFailure: () => null,
      HeaderFooterChrome: () => null, NotesChrome: () => null },
  };
});

vi.mock("./DocxTaskActivity", () => ({ DocxTaskActivity: () => <div data-testid="task-panel" />, DocxActivitySource: ({ activity }: { activity: { origin: { taskId: string } } }) => <span>{activity.origin.taskId}</span> }));
vi.mock("@/lib/docx-task-activity", () => ({ settleDocxTaskActivity: mocks.settleActivity, bindDocxTask: mocks.bindTask }));
vi.mock("@/lib/docx-template-client", async (original) => ({
  ...await original<typeof import("@/lib/docx-template-client")>(),
  retainDocxFormat: mocks.retainFormat,
  checkJournalTemplate: mocks.templateCheck,
}));
vi.mock("@/lib/docx-prepare-fonts", async (original) => ({
  ...await original<typeof import("@/lib/docx-prepare-fonts")>(),
  inspectRequiredDocxFonts: mocks.inspectFonts,
}));
vi.mock("@/lib/docx-fonts", async (original) => ({
  ...await original<typeof import("@/lib/docx-fonts")>(),
  probeDocxFontFamilies: mocks.probeFonts,
  createDocxFontResolver: (options: NonNullable<typeof mocks.fontOptions>) => {
    if (options.onStatus) {
      mocks.fontOptions = options;
      mocks.workingFontOptions.push(options);
    }
    return options;
  },
}));
vi.mock("@/lib/ai-inline", () => ({ runInlineCompletion: mocks.runInlineCompletion }));
vi.mock("@/lib/docx-session", () => ({ createDocxSession: mocks.createSession }));
vi.mock("@/lib/docx-agent-host", () => ({
  registerDocxAgentSession: mocks.registerAgentSession,
  revokeDocxTurnApproval: mocks.revokeWordApproval,
  updateDocxAgentSession: mocks.updateAgentSession,
  unregisterDocxAgentSession: mocks.unregisterAgentSession,
}));
vi.mock("@/lib/docx-workbench", () => ({
  loadDocxSource: mocks.loadSource,
  prepareDocxSave: mocks.prepareSave,
  saveDocxBaseline: mocks.saveBaseline,
}));
vi.mock("@/lib/docx-format-candidate-review", () => ({
  readCandidateReview: mocks.readCandidateReview,
  loadCandidateReviewView: mocks.loadCandidateReviewView,
  saveCandidateReview: mocks.saveCandidateReview,
  retainedReviewItems: (items: unknown[]) => items,
}));
vi.mock("@/lib/docx-format-candidate-flow", () => ({ prepareDocxFormatCandidate: mocks.prepareFormatCandidate }));
vi.mock("@/lib/docx-format-candidate", () => ({
  adoptDocxFormatCandidate: mocks.adoptFormatCandidate,
  validateDocxFormatCandidateBytes: mocks.validateFormatCandidate,
}));
vi.mock("@/lib/docx-file", () => ({ wordOriginalSha256: mocks.wordOriginalSha256 }));
vi.mock("@/lib/docx-recovery", () => ({
  saveDocxRecovery: mocks.saveRecovery,
  commitDocxRecovery: mocks.commitRecovery,
  resumeDocxRecovery: mocks.resumeRecovery,
  recoveryPendingSave: (save: DocxSave, operation?: DocxRecoverySaveOperation) => ({ projectId: save.project_id, expectedBaselineId: save.expected_baseline_id, filename: save.filename, reason: save.reason, requestId: save.request_id, revision: save.revision, ...(operation ? { operation } : {}) }),
  readDocxRecovery: mocks.readRecovery,
  clearDocxRecovery: mocks.clearRecovery,
  discardDocxRecovery: mocks.discardRecovery,
  docxContentSha256: mocks.contentHash,
  listDocxRecovery: mocks.listRecovery,
}));
vi.mock("@/lib/journal-workbench", async (original) => ({
  ...await original<typeof import("@/lib/journal-workbench")>(),
  journalRequest: mocks.journalRequest,
}));
vi.mock("@tauri-apps/api/event", async (original) => ({
  ...await original<typeof import("@tauri-apps/api/event")>(), listen: async () => () => {},
}));
vi.mock("@/lib/tauri", async (original) => ({
  ...await original<typeof import("@/lib/tauri")>(),
  getConfig: mocks.getConfig,
}));
vi.mock("@/lib/docx-render", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/docx-render")>(),
  findDocxRenderer: mocks.findRenderer, ensureDocxRender: mocks.renderFonts, loadDocxPdf: mocks.loadPdf,
}));
vi.mock("@/components/pdf/PdfViewer", async () => {
  const { forwardRef, useImperativeHandle } = await import("react");
  return { PdfViewer: forwardRef(function PdfViewer({ documentIdentity, onPageChange }: {
    documentIdentity: string; onPageChange?(page: number, total: number): void;
  }, ref) {
    useImperativeHandle(ref, () => ({ getTextSelection: () => mocks.pdfSelection, gotoPage: vi.fn() }));
    const pageLabel = "PDF page 3";
    const selectedText = "Saved PDF text";
    return <div data-testid="saved-pdf-viewer" data-document-identity={documentIdentity}>
      <button type="button" onClick={() => onPageChange?.(3, 4)}>{pageLabel}</button>
      <span>{selectedText}</span>
    </div>;
  }) };
});
vi.mock("@/lib/docx-download", () => ({ downloadDocxCopy: mocks.downloadCopy, downloadSavedDocxPdf: mocks.downloadSavedPdf }));

import DocxWorkspaceDialog, { DocxWorkspaceHost } from "./DocxWorkspaceDialog";

const text = en.docx;
const INITIAL_BASELINE = "baseline-initial";
const SAVED_BASELINE = "baseline-saved";
const WORLD_VERSION = "world-current";

const PROJECT = {
  project_id: "project-manuscript",
  name: "Retained paper",
  baseline_id: INITIAL_BASELINE,
  binding: null,
  latest_check: null,
} satisfies JournalProject;

const WORLD = {
  version_id: WORLD_VERSION,
  journal_id: "journal-example",
  journal_name: "Example Journal",
  version_ordinal: 1,
  created_at: "2026-11-15T00:00:00Z",
  scope: { article_type: "research", stage: "submission", language: "en" },
  sources: [],
  rules: [],
  coverage_gaps: [],
  limitations: [],
} satisfies JournalWorld;

const SOURCE: DocxSource = {
  project_id: PROJECT.project_id,
  baseline_id: INITIAL_BASELINE,
  source_sha256: "a".repeat(64),
  filename: "retained-paper.docx",
  bytes: Uint8Array.from([80, 75, 3, 4]),
};

function paragraph(ref: string, body: string): DocxParagraph {
  return {
    handle: { kind: "paragraph", ref: ref as DocxParagraph["handle"]["ref"] },
    text: body,
    paraId: `para-${ref}`,
  };
}

function exactFontDocx(family = "Exact Face"): Uint8Array {
  const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const relationships =
    "http://schemas.openxmlformats.org/package/2006/relationships";
  const officeDocument =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";
  return zipSync({
    "[Content_Types].xml": strToU8(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ),
    "_rels/.rels": strToU8(
      `<Relationships xmlns="${relationships}"><Relationship Id="doc" Type="${officeDocument}" Target="word/document.xml"/></Relationships>`,
    ),
    "word/_rels/document.xml.rels": strToU8(
      `<Relationships xmlns="${relationships}"/>`,
    ),
    "word/document.xml": strToU8(
      `<w:document xmlns:w="${word}"><w:body><w:p><w:r><w:rPr><w:rFonts w:ascii="${family}" w:hAnsi="${family}"/></w:rPr><w:t>Exact Face</w:t></w:r></w:p><w:sectPr/></w:body></w:document>`,
    ),
  });
}

function declareEditorFont(family: string) {
  const opened = openTreeSession(exactFontDocx(family));
  if (!opened.ok) throw new Error(opened.reason);
  mocks.editor.surface = { session: opened.session };
}

function sessionHarness(initial: readonly DocxParagraph[]) {
  let current = [...initial];
  let revision = 0;
  const listeners = new Set<(next: number) => void>();
  const emit = () => {
    for (const listener of listeners) listener(revision);
  };
  const session: DocxSession = {
    revision: () => revision,
    listParagraphHandles: () => current.map(({ handle }) => handle),
    listParagraphs: () => current,
    readParagraph: (handle) => {
      const target = current.find((item) => item.handle.ref === handle.ref);
      if (!target) throw new Error("missing paragraph");
      return { paragraphRef: handle.ref, revision, paraId: target.paraId,
        modelText: target.text, displayText: target.text, atoms: [],
        editableRanges: [{ start: 0, end: target.text.length }] };
    },
    replaceParagraphRange: () => ({ ok: false, code: "unsupported-target",
      message: "Range editing is outside this dialog fixture.", revision, changed: false }),
    captureTarget: (handle): DocxTarget => {
      const target = current.find((item) => item.handle.ref === handle.ref);
      if (!target) throw new Error("missing paragraph");
      return {
        paragraph: target.handle,
        original: target.text,
        revision,
        paraId: target.paraId,
      };
    },
    applySuggestion: mocks.applySuggestion,
    isSuggestionApplied: (target, proposed) =>
      current.find((item) => item.handle.ref === target.paragraph.ref)?.text === proposed,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: vi.fn(),
  };
  return {
    session,
    edit(ref: string, body: string) {
      current = current.map((item) => (item.handle.ref === ref ? { ...item, text: body } : item));
      revision += 1;
      emit();
    },
    remove(ref: string) {
      current = current.filter((item) => item.handle.ref !== ref);
      revision += 1;
      emit();
    },
    setRevision(next: number) {
      revision = next;
      emit();
    },
    revision: () => revision,
    text: (ref: string) => current.find((item) => item.handle.ref === ref)?.text ?? null,
  };
}

function saveRequest(revision: number, expectedBaselineId = SOURCE.baseline_id): DocxSave {
  return {
    project_id: SOURCE.project_id,
    expected_baseline_id: expectedBaselineId,
    filename: SOURCE.filename,
    content_base64: "UEsDBA==",
    reason: `User saved revision ${revision}.`,
    request_id: "docx-request-fixed",
    revision,
  };
}

async function renderReady(harness: ReturnType<typeof sessionHarness>, onSaved = vi.fn(async () => {}), waitForSession = true, options: { recovery?: DocxRecoverySnapshot; project?: JournalProject; world?: JournalWorld | null; sourcePath?: string } = {}) {
  mocks.createSession.mockReturnValue(harness.session);
  const onClose = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (
    <QueryClientProvider client={client}>
    <DocxWorkspaceDialog
      appProjectId="app-project"
      project={options.project ?? PROJECT}
      recovery={options.recovery}
      world={options.world === undefined ? WORLD : options.world}
      sourcePath={options.sourcePath}
      onClose={onClose}
      onSaved={onSaved}
    />
    </QueryClientProvider>
  );
  const view = render(tree);
  if (waitForSession) await waitFor(() => expect(mocks.createSession).toHaveBeenCalled());
  return { onClose, onSaved, rerender: () => view.rerender(tree), unmount: view.unmount };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.editorListeners.clear();
  mocks.editorMounts.length = 0;
  mocks.workingFontOptions.length = 0;
  mocks.fontOptions = null;
  mocks.fontErrors = null;
  mocks.editor.surface = null;
  useFontPacksStore.setState({ packs: [], status: "ready", revision: 0, installing: null, progress: null });
  useWorkspaceSurfaceStore.setState({ active: "word", journalOpen: false, journalDocument: null });
  useAgentWorkspaceStore.setState({ views: {}, operations: [], paused: false, navigation: null });
  useMaterialAnnotationsStore.getState().close();
  mocks.findRenderer.mockResolvedValue(null);
  mocks.loadPdf.mockResolvedValue(Uint8Array.from([37, 80, 68, 70]));
  mocks.pdfSelection = null;
  mocks.editor.measurement = { measurer: "fixed", resolving: false, producer: undefined };
  useDocxWorkspaceStore.setState({ request: null, context: null, minimized: false, recoveryOpen: false,
    draftCheck: null, savedVersion: 0, closeRequested: 0, closingBlocked: false });
  mocks.settleActivity.mockResolvedValue({});
  mocks.bindTask.mockResolvedValue(undefined);
  mocks.retainFormat.mockResolvedValue(undefined);
  mocks.inspectFonts.mockResolvedValue({ families: [] });
  mocks.probeFonts.mockImplementation(async (families: string[]) => families.map((family) => ({ family, status: "available" })));
  mocks.validateFormatCandidate.mockResolvedValue({ status: "accepted", issues: [] });
  mocks.getConfig.mockReset().mockResolvedValue({
    ai_provider: "openai", ai_model: "gpt-4o", ai_keys: { openai: "test-key" },
  });
  mocks.listRecovery.mockResolvedValue({ snapshots: [], failures: [] });
  mocks.prepareFormatCandidate.mockReset();
  mocks.saveCandidateReview.mockReset();
  mocks.editor.editorSnapshot = {
    isLoading: false,
    isOpening: false,
    parseError: null,
    page: { current: 1, total: 1 },
    selection: null,
    selectionCollapsed: true,
  };
  mocks.loadSource.mockResolvedValue(SOURCE);
  mocks.readCandidateReview.mockResolvedValue({ review: null });
  mocks.wordOriginalSha256.mockResolvedValue(null);
  mocks.editorSave.mockResolvedValue(Uint8Array.from([80, 75, 5, 6]).buffer);
  mocks.prepareEditorSave.mockResolvedValue(undefined);
  mocks.renderFonts.mockReset();
  mocks.downloadCopy.mockResolvedValue({ status: "cancelled" });
  mocks.downloadSavedPdf.mockResolvedValue({ status: "cancelled" });
  mocks.editor.scrollToAnchor.mockReturnValue(true);
  mocks.prepareSave.mockImplementation((source: DocxSource, revision: number, bytes: ArrayBuffer) => ({
    ...saveRequest(revision, source.baseline_id), content_base64: btoa(String.fromCharCode(...new Uint8Array(bytes))),
  }));
  mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 0 });
  mocks.resumeRecovery.mockResolvedValue([]);
  mocks.commitRecovery.mockImplementation(async () => {
    const save = mocks.prepareSave.mock.results.at(-1)?.value;
    const result = await mocks.saveBaseline(save);
    return { ...result, sourceSha256: "d".repeat(64) };
  });
  mocks.saveRecovery.mockResolvedValue({
    recoveryKey: "b".repeat(64),
    appProjectId: "app-project",
    workbenchProjectId: PROJECT.project_id,
    baseBaselineId: INITIAL_BASELINE,
    sourceSha256: SOURCE.source_sha256,
    revision: 0,
    updatedAt: "2026-11-11T08:30:15.123Z",
    contentSha256: "c".repeat(64),
  });
  mocks.readRecovery.mockResolvedValue(null);
  mocks.clearRecovery.mockResolvedValue(true);
  mocks.discardRecovery.mockResolvedValue(true);
  mocks.contentHash.mockResolvedValue("d".repeat(64));
  mocks.applySuggestion.mockReturnValue({ ok: true, revision: 1, changed: true });
});

afterEach(() => useZenStore.getState().end());

function retainedCandidateFixture(overrides: Partial<DocxCandidateReviewRecord> = {}, status: "ready" | "conflict" = "ready") {
  const item = { id: "change-first", para_id: "para-first", role: "body", property: "run.fontSizePt", group: { category: "body", action: "size" } } as const;
  const record = {
    candidate_project_id: "candidate", candidate_baseline_id: "candidate-final", candidate_source_sha256: "c".repeat(64),
    candidate_binding_id: "candidate-binding", candidate_check_id: "candidate-check", world_version_id: "ijam-world",
    input_baseline_id: "candidate-input", input_source_sha256: SOURCE.source_sha256,
    snapshot_artifact_version_id: "artifact-version-review", snapshot_method_version: "docx-core-format-snapshot-1.4.0",
    target_baseline_id: SOURCE.baseline_id, target_source_sha256: SOURCE.source_sha256, target_binding_id: "another-default-binding",
    original_source_sha256: "e".repeat(64), confirmed_items: [item], unconfirmed_items: [], ...overrides,
  } satisfies DocxCandidateReviewRecord;
  const review = {
    filename: SOURCE.filename, bytes: Uint8Array.from([8, 9]), world: { ...WORLD, version_id: "ijam-world", journal_name: "IJAM" },
    changes: [{ id: item.id, paraId: item.para_id, role: item.role, property: item.property, group: item.group }],
    unconfirmedChanges: [], refreshed: false, findingReview: { checkId: record.candidate_check_id, groups: [] },
  } satisfies DocxCandidateReviewView;
  mocks.readCandidateReview.mockResolvedValue({ status, review: record });
  mocks.loadCandidateReviewView.mockResolvedValue(review);
  mocks.wordOriginalSha256.mockResolvedValue(record.original_source_sha256);
  return { record, review };
}

it("keeps an older candidate available for inspection but refuses to offer adoption if it fails today's byte check", async () => {
  const { review } = retainedCandidateFixture();
  mocks.validateFormatCandidate.mockResolvedValueOnce({
    status: "rejected", issues: [{ detail: "Protected document structure changed beyond formatting." }],
  });
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  expect(await screen.findByText(text.formatCandidate.structureChanged)).toBeVisible();
  expect(mocks.validateFormatCandidate).toHaveBeenCalledExactlyOnceWith(SOURCE.bytes, review.bytes);
  expect(screen.queryByTestId("docx-adopt-format-candidate")).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("docx-format-candidate-change-location"));
  const preview = screen.getByTestId("docx-format-candidate-preview");
  expect(preview).toBeVisible();
  expect(preview).toHaveAttribute("data-docx-history", "readonly");
  expect(screen.getByTestId("docx-editor-surface")).toBeVisible();
  await selectDocxExport(text.formatCandidate.download);
  expect(mocks.downloadCopy).toHaveBeenCalledWith(review.bytes, SOURCE.filename);
  expect(mocks.adoptFormatCandidate).not.toHaveBeenCalled();
});

it("restores the retained candidate independently of the default template, locates it, and adopts the exact review", async () => {
  const { record, review } = retainedCandidateFixture();
  const next = { ...SOURCE, baseline_id: SAVED_BASELINE, source_sha256: record.candidate_source_sha256, bytes: review.bytes };
  mocks.adoptFormatCandidate.mockResolvedValue({ source: next });
  const view = await renderReady(sessionHarness([paragraph("first", "Original")]), undefined, true, { sourcePath: "中文稿/批注.docx" });
  const adopt = await screen.findByTestId("docx-adopt-format-candidate");
  expect(await screen.findByText(/IJAM/)).toBeVisible();
  expect(mocks.wordOriginalSha256).toHaveBeenCalledWith("app-project", SOURCE.project_id, "中文稿/批注.docx");
  expect(mocks.loadCandidateReviewView).toHaveBeenCalledWith(record, SOURCE.filename);
  fireEvent.click(screen.getByTestId("docx-format-candidate-change-location"));
  await waitFor(() => expect(mocks.editor.scrollToAnchor).toHaveBeenCalledWith({ paraId: "para-first" }));
  fireEvent.click(adopt);
  await screen.findByTestId("docx-format-candidate-adopted");
  expect(mocks.adoptFormatCandidate).toHaveBeenCalledExactlyOnceWith(SOURCE, record);
  await selectDocxExport(text.export.currentDocx);
  await waitFor(() => expect(mocks.downloadCopy).toHaveBeenCalledExactlyOnceWith(review.bytes, SOURCE.filename));
  expect(mocks.editorSave).not.toHaveBeenCalled();
  view.unmount();
  mocks.readCandidateReview.mockResolvedValue({ review: null });
  mocks.loadSource.mockResolvedValue(next);
  await renderReady(sessionHarness([paragraph("first", "Original")]), undefined, true, { project: { ...PROJECT, baseline_id: SAVED_BASELINE } });
  expect(screen.queryByTestId("docx-format-candidate")).not.toBeInTheDocument();
});

it.each(["external file", "saved baseline", "discarded edits", "template binding"])("restores a read-only, downloadable review when the %s changed", async (reason) => {
  const { review } = retainedCandidateFixture(
    reason === "saved baseline" ? { target_baseline_id: "baseline-older" }
      : reason === "discarded edits" ? { input_source_sha256: "b".repeat(64) } : {},
    reason === "template binding" ? "conflict" : "ready",
  );
  if (reason === "external file") mocks.wordOriginalSha256.mockResolvedValue("f".repeat(64));
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  expect(await screen.findByTestId("docx-format-candidate")).toHaveAttribute("data-phase", "conflict");
  expect(screen.queryByTestId("docx-adopt-format-candidate")).not.toBeInTheDocument();
  await selectDocxExport(text.formatCandidate.download);
  expect(mocks.downloadCopy).toHaveBeenCalledExactlyOnceWith(review.bytes, SOURCE.filename);
  expect(mocks.adoptFormatCandidate).not.toHaveBeenCalled();
});

it("reformats a conflicted candidate with its own template, not the current selection", async () => {
  const { review } = retainedCandidateFixture({}, "conflict");
  mocks.journalRequest.mockResolvedValue({ projects: [PROJECT], worlds: [] });
  mocks.prepareFormatCandidate.mockRejectedValueOnce(new Error("End at candidate launch"));
  await renderReady(sessionHarness([paragraph("first", "Original")]), undefined, true, { world: TEMPLATE_WORLD });

  fireEvent.click(await screen.findByRole("button", { name: text.formatCandidate.reformat }));

  await waitFor(() => expect(mocks.prepareFormatCandidate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    worldVersionId: review.world.version_id,
  })));
  expect(mocks.adoptFormatCandidate).not.toHaveBeenCalled();
});

it("refuses adoption when the original changes after the review was restored", async () => {
  retainedCandidateFixture();
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  const adopt = await screen.findByTestId("docx-adopt-format-candidate");
  mocks.wordOriginalSha256.mockResolvedValue("f".repeat(64));
  fireEvent.click(adopt);
  await waitFor(() => expect(screen.getByTestId("docx-format-candidate")).toHaveAttribute("data-phase", "conflict"));
  expect(mocks.adoptFormatCandidate).not.toHaveBeenCalled();
});

it.each(["baseline_conflict", "binding_conflict", "candidate_review_conflict"])(
  "keeps the retained review after %s and restores the original editing session",
  async (code) => {
    const { record, review } = retainedCandidateFixture();
    const harness = sessionHarness([paragraph("first", "Original")]);
    await renderReady(harness);
    const adopt = await screen.findByTestId("docx-adopt-format-candidate");
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    mocks.unregisterAgentSession.mockReturnValueOnce(registration);
    mocks.adoptFormatCandidate.mockRejectedValueOnce(new JournalWorkbenchError({ code, error: "Retained review changed" }));

    fireEvent.click(adopt);
    await waitFor(() => expect(screen.getByTestId("docx-format-candidate")).toHaveAttribute("data-phase", "conflict"));
    expect(mocks.adoptFormatCandidate).toHaveBeenCalledExactlyOnceWith(SOURCE, record);
    expect(mocks.editor.setEditingMode.mock.calls).toEqual([["viewing"], ["editing"]]);
    expect(mocks.registerAgentSession).toHaveBeenLastCalledWith(registration);
    expect(screen.queryByTestId("docx-adopt-format-candidate")).not.toBeInTheDocument();
    await selectDocxExport(text.formatCandidate.download);
    expect(mocks.downloadCopy).toHaveBeenCalledExactlyOnceWith(review.bytes, SOURCE.filename);
    expect(harness.text("first")).toBe("Original");
  },
);

async function selectDocxAction(name: string) {
  fireEvent.keyDown(screen.getByTestId("docx-more"), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}

async function selectDocxExport(name: string) {
  fireEvent.keyDown(screen.getByTestId("docx-export"), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name }));
}

async function chooseMaterialView(label: string) {
  fireEvent.keyDown(screen.getByTestId("docx-more"), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: label }));
}

function versionHistoryFixture(project: JournalProject = PROJECT) {
  const saved = { ...SOURCE, bytes: exactFontDocx("Current font") };
  const older = { ...SOURCE, baseline_id: "baseline-older", source_sha256: "e".repeat(64), bytes: exactFontDocx("Earlier font") };
  const entry = (source: DocxSource, time: string, reason: string, initial = false) => ({
    project_id: source.project_id,
    baseline_id: source.baseline_id,
    source_sha256: source.source_sha256,
    created_at: time,
    source_kind: initial ? "initial_import" : "trusted_rebaseline",
    confirmation_reason: reason,
  });
  const original = entry(older, "2026-11-15T00:00:00Z", "Captured manuscript", true);
  const current = entry(saved, "2026-11-16T00:00:00Z", "Captured from the desktop surface: User saved the Oleafly DOCX working copy at session revision 1.");
  let retained = [original, current];
  mocks.loadSource.mockImplementation((_: string, baselineId: string) => Promise.resolve(baselineId === older.baseline_id ? older : saved));
  mocks.journalRequest.mockImplementation(async (path: string) => {
    const baseline = retained.at(-1)!;
    const latest = { ...project, baseline_id: baseline.baseline_id };
    if (path === "/api/state") return { projects: [latest], worlds: [WORLD] };
    if (path === `/api/manuscript?project_id=${project.project_id}&baseline_id=current`) {
      return { project: latest, baseline, baselines: retained };
    }
    throw new Error(`Unexpected Workbench request ${path}`);
  });
  return {
    older, saved,
    applied(reason: string) {
      const restored = { ...older, baseline_id: SAVED_BASELINE };
      retained = [...retained, entry(restored, "2026-11-17T00:00:00Z", reason)];
      return { baselineId: restored.baseline_id, sourceSha256: restored.source_sha256, revision: 0 };
    },
    saveNewerVersion() {
      retained = [...retained, entry({ ...saved, baseline_id: "baseline-concurrent", source_sha256: "f".repeat(64) },
        "2026-11-18T00:00:00Z", "Saved by another client")];
    },
  };
}

async function previewEarlierVersion() {
  await selectDocxAction(text.versions);
  const rows = await screen.findAllByTestId("docx-version-row");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent(text.versionHistory.current);
  expect(rows[0]).toHaveTextContent(text.versionHistory.saved);
  expect(rows[1]).toHaveTextContent(text.versionHistory.imported);
  expect(rows[1].querySelector("time")).toHaveAttribute("datetime", "2026-11-15T00:00:00Z");
  fireEvent.click(rows[1]);
  return screen.findByTestId("docx-version-preview");
}

it("previews an older retained version without replacing unsaved working edits or their undo session", async () => {
  const { older } = versionHistoryFixture();
  const harness = sessionHarness([paragraph("first", "Current text")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Unsaved revision"));
  const preview = await previewEarlierVersion();
  expect(preview).toHaveAttribute("data-baseline-id", older.baseline_id);
  expect(mocks.editorMounts.at(-1)).toMatchObject({ document: older.bytes, mode: "view" });
  expect(screen.getByTestId("docx-version-changed-scope")).toHaveTextContent(text.versionHistory.parts.document);
  expect(screen.getByTestId("docx-version-restore")).toBeDisabled();
  expect(screen.getByTestId("docx-version-history")).toHaveTextContent(text.versionHistory.saveFirst);
  expect(runDocxHistory(preview, false)).toBe(true);
  expect(mocks.editor.exec).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("docx-version-back"));
  expect(screen.queryByTestId("docx-version-preview")).not.toBeInTheDocument();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  expect(harness.text("first")).toBe("Unsaved revision");
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
  expect(mocks.editorSave).not.toHaveBeenCalled();
});

it("restores exact retained bytes as a new baseline, preserving the selected template and invalidating the current check", async () => {
  const binding = { binding_id: "binding-current", baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION } as JournalProject["binding"];
  const latestCheck = { baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, validity: "CURRENT" } as JournalCheck;
  const project = { ...PROJECT, binding, latest_check: latestCheck };
  const fixture = versionHistoryFixture(project);
  const originalSession = sessionHarness([paragraph("first", "Current text")]);
  const newSession = sessionHarness([paragraph("first", "Earlier text")]);
  const { onSaved } = await renderReady(originalSession, undefined, true, { project });
  mocks.createSession.mockReturnValue(newSession.session);
  mocks.commitRecovery.mockImplementationOnce(async () => fixture.applied(mocks.prepareSave.mock.results.at(-1)?.value.reason));
  expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "current");

  await previewEarlierVersion();
  fireEvent.click(screen.getByTestId("docx-version-restore"));
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
  fireEvent.click(screen.getByTestId("docx-version-confirm-restore"));

  await waitFor(() => expect(mocks.registerAgentSession).toHaveBeenLastCalledWith(expect.objectContaining({
    baselineId: SAVED_BASELINE, sourceSha256: fixture.older.source_sha256, session: newSession.session, savedRevision: 0,
  })));
  expect(mocks.registerAgentSession.mock.calls[0][0].sessionId).not.toBe(mocks.registerAgentSession.mock.calls.at(-1)![0].sessionId);
  expect(mocks.editorMounts.at(-1)).toMatchObject({ document: fixture.older.bytes, mode: "edit" });
  expect(mocks.prepareSave).toHaveBeenCalledExactlyOnceWith(fixture.saved, 0, fixture.older.bytes.buffer);
  const checkpoint = mocks.saveRecovery.mock.calls[0];
  expect(checkpoint[0]).toMatchObject({ baseBaselineId: INITIAL_BASELINE, sourceSha256: fixture.saved.source_sha256 });
  expect(checkpoint[3].pendingSave.reason).toContain(fixture.older.baseline_id);
  expect(mocks.editorSave).not.toHaveBeenCalled();
  expect(mocks.journalRequest.mock.calls.some(([path]) => path === "/api/bind")).toBe(false);
  expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "earlier");
  expect(onSaved).toHaveBeenCalledOnce();
  await waitFor(() => expect(screen.getAllByTestId("docx-version-row")).toHaveLength(3));
  expect(screen.getAllByTestId("docx-version-row")[0]).toHaveTextContent("Restored version 1");
});

it.each(["external source", "baseline conflict", "unknown save outcome"] as const)(
  "keeps the working session until restore settles after a change or failure: %s", async (failure) => {
    const fixture = versionHistoryFixture();
    const harness = sessionHarness([paragraph("first", "Current text")]);
    await renderReady(harness, undefined, true, { sourcePath: "draft.docx" });
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    mocks.unregisterAgentSession.mockReturnValueOnce(registration);
    mocks.wordOriginalSha256.mockResolvedValueOnce("a".repeat(64));
    await previewEarlierVersion();
    if (failure === "external source") mocks.wordOriginalSha256.mockResolvedValueOnce("b".repeat(64));
    else {
      mocks.wordOriginalSha256.mockResolvedValueOnce("a".repeat(64));
      if (failure === "baseline conflict") mocks.commitRecovery.mockResolvedValueOnce({ refusal: "BASELINE_CONFLICT" });
      else mocks.commitRecovery.mockRejectedValueOnce(new Error("Connection ended after submission"));
    }
    fireEvent.click(screen.getByTestId("docx-version-restore"));
    fireEvent.click(screen.getByTestId("docx-version-confirm-restore"));
    const message = failure === "external source" ? text.versionHistory.sourceChanged
      : failure === "baseline conflict" ? text.versionHistory.newBaseline : text.versionHistory.retryRestoreHelp;
    expect(await screen.findByText(message)).toHaveAttribute("role", "alert");
    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(harness.text("first")).toBe("Current text");
    expect(mocks.commitRecovery).toHaveBeenCalledTimes(failure === "external source" ? 0 : 1);
    if (failure === "unknown save outcome") {
      expect(mocks.editor.setEditingMode.mock.calls).toEqual([["viewing"]]);
      mocks.createSession.mockReturnValue(sessionHarness([paragraph("first", "Earlier text")]).session);
      mocks.commitRecovery.mockImplementationOnce(async () => fixture.applied(mocks.prepareSave.mock.results.at(-1)?.value.reason));
      fireEvent.click(screen.getByRole("button", { name: text.versionHistory.retryRestore }));
      await waitFor(() => expect(screen.queryByTestId("docx-version-confirm-restore")).not.toBeInTheDocument());
      expect(mocks.prepareSave).toHaveBeenCalledOnce();
      expect(mocks.commitRecovery.mock.calls[0]).toEqual(mocks.commitRecovery.mock.calls[1]);
    } else {
      expect(mocks.editor.setEditingMode.mock.calls).toEqual([["viewing"], ["editing"]]);
      expect(mocks.registerAgentSession).toHaveBeenLastCalledWith(registration);
      expect(screen.queryByTestId("docx-version-confirm-restore")).not.toBeInTheDocument();
    }
  },
);

it("keeps a replayed restore in history when another save has superseded it", async () => {
  const fixture = versionHistoryFixture();
  const harness = sessionHarness([paragraph("first", "Current text")]);
  const { onSaved } = await renderReady(harness);
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  mocks.unregisterAgentSession.mockReturnValueOnce(registration);
  await previewEarlierVersion();
  mocks.commitRecovery.mockImplementationOnce(async () => {
    const committed = fixture.applied(mocks.prepareSave.mock.results.at(-1)?.value.reason);
    mocks.commitRecovery.mockResolvedValueOnce(committed);
    throw new Error("Connection ended after submission");
  });
  fireEvent.click(screen.getByTestId("docx-version-restore"));
  fireEvent.click(screen.getByTestId("docx-version-confirm-restore"));
  const retry = await screen.findByRole("button", { name: text.versionHistory.retryRestore });
  fixture.saveNewerVersion();
  fireEvent.click(retry);

  expect(await screen.findByText(text.newBaseline)).toHaveAttribute("role", "alert");
  expect(screen.queryByTestId("docx-version-confirm-restore")).not.toBeInTheDocument();
  expect(screen.getByTestId("docx-version-restore")).toBeDisabled();
  expect(mocks.commitRecovery).toHaveBeenCalledTimes(2);
  expect(mocks.commitRecovery.mock.calls[1]).toEqual(mocks.commitRecovery.mock.calls[0]);
  expect(mocks.prepareSave).toHaveBeenCalledOnce();
  expect(mocks.clearRecovery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ baseBaselineId: INITIAL_BASELINE }), fixture.older.bytes);
  expect(mocks.discardRecovery).not.toHaveBeenCalled();
  expect(onSaved).toHaveBeenCalledOnce();
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(mocks.registerAgentSession).toHaveBeenLastCalledWith(registration);
  expect(mocks.editor.setEditingMode.mock.calls).toEqual([["viewing"], ["editing"]]);
  expect(harness.text("first")).toBe("Current text");
});

it("keeps editing tools above document controls and takes them out of Zen without reopening the editor", async () => {
  await renderReady(sessionHarness([paragraph("first", "Working copy")]));
  const workspace = screen.getByTestId("docx-workspace");
  const toolbar = within(workspace).getByRole("toolbar", { name: enEditor.toolbar.authoring });
  const save = within(workspace).getByTestId("docx-save");
  expect(within(workspace.firstElementChild as HTMLElement).getByRole("toolbar")).toBe(toolbar);
  expect(toolbar).not.toContainElement(save);
  expect(within(toolbar).getByRole("button", { name: enEditor.toolbar.bold })).toBeEnabled();
  expect(within(toolbar).getByTestId("docx-open-equation")).toBeDisabled();

  act(() => useZenStore.setState({ active: true }));
  expect(within(workspace).queryByRole("toolbar")).not.toBeInTheDocument();
  expect(save).toBeVisible();
  act(() => useZenStore.getState().end());
  expect(within(workspace).getByRole("toolbar", { name: enEditor.toolbar.authoring })).toBeVisible();
  expect(mocks.editorMounted).toHaveBeenCalledOnce();
  expect(mocks.editorUnmounted).not.toHaveBeenCalled();
});

it("publishes the viewed revision and live selection separately from original reference data", async () => {
  const harness = sessionHarness([paragraph("first", "Selected text")]);
  await renderReady(harness);
  mocks.editor.editorSnapshot = { ...mocks.editor.editorSnapshot,
    selection: { from: { paraId: "para-first" }, to: { paraId: "para-first" } }, selectionCollapsed: false };
  mocks.editor.query.mockReturnValue("Selected text");
  act(() => mocks.editorListeners.get("selectionChange")?.(mocks.editor.editorSnapshot));
  const current = () => useAgentWorkspaceStore.getState().views["app-project"];
  expect(current()).toMatchObject({ role: "working", revision: "0", sessionRevision: 0, dirty: false,
    selection: { revision: "0", paraId: "para-first", quote: "Selected text" } });
  expect(current().selection?.paragraphRef).toBeUndefined();
  expect(screen.getByTestId("docx-open-equation")).toBeEnabled();
  act(() => harness.edit("first", "New working text"));
  expect(current()).toMatchObject({ role: "working", revision: "1", dirty: true,
    selection: { revision: "1", paraId: "para-first" } });

  await chooseMaterialView(enEditor.materials.docxOriginal);
  expect(mocks.revokeWordApproval).toHaveBeenCalledWith(mocks.registerAgentSession.mock.calls[0][0].sessionId);
  expect(current()).toMatchObject({ role: "original", revision: SOURCE.source_sha256,
    selection: { revision: SOURCE.source_sha256, paraId: "para-first" } });
  expect(current().sessionId).toBeUndefined();
  expect(current().selection?.paragraphRef).toBeUndefined();
  expect(screen.queryByTestId("word-formatting-toolbar")).not.toBeInTheDocument();
  expect(screen.queryByTestId("docx-open-equation")).not.toBeInTheDocument();

  const evidence = { projectId: "app-project", documentId: "evidence", kind: "pdf" as const,
    title: "Evidence", role: "evidence" as const, revision: "exact-evidence" };
  act(() => {
    useWorkspaceSurfaceStore.setState({ active: "material" });
    useAgentWorkspaceStore.getState().publishView(evidence);
  });
  act(() => harness.edit("first", "Background update"));
  expect(current()).toEqual(evidence);
});

it("handles repeated caret and selection changes without reading the full document or exporting bytes", async () => {
  const harness = sessionHarness(Array.from({ length: 1000 }, (_, index) => paragraph(index === 0 ? "first" : `p${index}`, "Synthetic long document paragraph")));
  const readParagraphs = vi.spyOn(harness.session, "listParagraphs");
  await renderReady(harness);
  readParagraphs.mockClear();
  mocks.editorSave.mockClear();
  mocks.editor.query.mockClear().mockReturnValue("Selected text");
  for (let index = 0; index < 20; index += 1) {
    mocks.editor.editorSnapshot = { ...mocks.editor.editorSnapshot,
      selection: { from: { paraId: "para-first" }, to: { paraId: "para-first" } }, selectionCollapsed: index % 2 === 0 };
    act(() => mocks.editorListeners.get("selectionChange")?.(mocks.editor.editorSnapshot));
  }
  // Editing publishes a new revision through the same path, without an eager paragraph scan.
  act(() => harness.edit("first", "New working text"));
  expect(readParagraphs).not.toHaveBeenCalled();
  expect(mocks.editorSave).not.toHaveBeenCalled();
  expect(mocks.editor.query).toHaveBeenCalledTimes(11);
  expect(useAgentWorkspaceStore.getState().views["app-project"].selection).toMatchObject({ revision: "1", paraId: "para-first" });
});

it("starts a saved PDF preview only after a direct user request", async () => {
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  mocks.renderFonts.mockResolvedValue({ bundle_id: "render-requested", baseline_id: INITIAL_BASELINE,
    manifest: { page_count: 1, render_record: { renderer_version: "LibreOffice 26.8" } } });
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  expect(mocks.findRenderer).not.toHaveBeenCalled();
  expect(mocks.renderFonts).not.toHaveBeenCalled();
  await selectDocxAction(text.render.open);
  expect(screen.getByTestId("docx-render-preview")).toBeVisible();
  expect(screen.queryByTestId("word-formatting-toolbar")).not.toBeInTheDocument();
  await waitFor(() => expect(mocks.renderFonts).toHaveBeenCalledExactlyOnceWith(PROJECT.project_id, INITIAL_BASELINE, "/opt/soffice", false));
  expect(mocks.editorSave).not.toHaveBeenCalled();
});

it("exports the retained PDF of the saved version while leaving the unsaved Word session in place", async () => {
  const render = { bundle_id: "render-exported", baseline_id: INITIAL_BASELINE,
    manifest: { source_sha256: SOURCE.source_sha256, page_count: 1 } };
  const pdf = Uint8Array.of(37, 80, 68, 70);
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  mocks.renderFonts.mockResolvedValue(render);
  mocks.loadPdf.mockResolvedValue(pdf);
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Unsaved Word edit"));

  await selectDocxExport(text.export.savedPdf);

  await waitFor(() => expect(mocks.downloadSavedPdf).toHaveBeenCalledExactlyOnceWith(pdf, SOURCE.filename));
  expect(mocks.renderFonts).toHaveBeenCalledExactlyOnceWith(PROJECT.project_id, INITIAL_BASELINE, "/opt/soffice", false);
  expect(mocks.loadPdf).toHaveBeenCalledExactlyOnceWith(PROJECT.project_id, render);
  expect(screen.getByTestId("docx-render-preview")).not.toBeVisible();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  expect(harness.text("first")).toBe("Unsaved Word edit");
  expect(mocks.editorSave).not.toHaveBeenCalled();
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
});

it("shows the annotated PDF's pages and waits for explicit export of the reviewed bundle", async () => {
  const render = { bundle_id: "render-review", baseline_id: INITIAL_BASELINE,
    manifest: { source_sha256: SOURCE.source_sha256, page_count: 2, publication_review: {
      method_version: "docx-pdf-publication-review-1.1.0",
      findings: [{ code: "pdf_review_annotations", pages: [2] }],
    } } };
  const bytes = Uint8Array.of(37, 80, 68, 70, 50);
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  mocks.renderFonts.mockResolvedValue(render);
  mocks.loadPdf.mockResolvedValue(bytes);
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Unsaved Word edit"));

  await selectDocxExport(text.export.savedPdf);
  const confirm = await screen.findByRole("dialog", { name: text.publication.confirmPdf });
  expect(within(confirm).getByText(new RegExp(text.publication.findings.pdf_review_annotations))).toBeVisible();
  expect(within(confirm).getByText("Pages 2")).toBeVisible();
  expect(mocks.downloadSavedPdf).not.toHaveBeenCalled();
  fireEvent.click(within(confirm).getByRole("button", { name: text.publication.exportAnyway }));

  await waitFor(() => expect(mocks.downloadSavedPdf).toHaveBeenCalledExactlyOnceWith(bytes, SOURCE.filename));
  expect(mocks.loadPdf).toHaveBeenCalledExactlyOnceWith(PROJECT.project_id, render);
  expect(mocks.renderFonts).toHaveBeenCalledTimes(1);
  expect(mocks.saveBaseline).not.toHaveBeenCalled();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
});

it("warns about the current exported Word bytes without interrupting working-copy download", async () => {
  const bytes = zipSync({ "word/document.xml": strToU8(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:ins w:id="4"><w:r><w:t>Revised results</w:t></w:r></w:ins></w:p></w:body></w:document>',
  ) });
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Revised results"));
  mocks.editorSave.mockResolvedValueOnce(bytes.buffer);

  await selectDocxExport(text.export.currentDocx);

  await waitFor(() => expect(mocks.downloadCopy).toHaveBeenCalledExactlyOnceWith(bytes, SOURCE.filename));
  const notice = screen.getByTestId("docx-publication-review");
  expect(within(notice).getByText(text.publication.docx)).toBeVisible();
  expect(within(notice).getByText(new RegExp(text.publication.findings.docx_revisions))).toBeInTheDocument();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(mocks.saveBaseline).not.toHaveBeenCalled();
});

it("updates the open preview to the newly resolved render used by the download", async () => {
  const prior = { bundle_id: "render-before-change", baseline_id: INITIAL_BASELINE,
    manifest: { source_sha256: SOURCE.source_sha256, pdf_sha256: "e".repeat(64), page_count: 1 } };
  const next = { ...prior, bundle_id: "render-after-change",
    manifest: { ...prior.manifest, pdf_sha256: "f".repeat(64) } };
  const bytes = Uint8Array.of(37, 80, 68, 70, 50);
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  mocks.renderFonts.mockResolvedValue(prior);
  mocks.loadPdf.mockImplementation(async (_project: string, render: typeof prior) =>
    render.bundle_id === prior.bundle_id ? Uint8Array.of(37, 80, 68, 70, 49) : bytes);
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  await selectDocxAction(text.render.open);
  expect(await screen.findByTestId("saved-pdf-viewer")).toHaveAttribute("data-document-identity", expect.stringContaining(`:${prior.bundle_id}:`));

  mocks.renderFonts.mockResolvedValue(next);
  await selectDocxExport(text.export.savedPdf);

  await waitFor(() => {
    expect(mocks.downloadSavedPdf).toHaveBeenCalledExactlyOnceWith(bytes, SOURCE.filename);
    expect(screen.getByTestId("saved-pdf-viewer")).toHaveAttribute("data-document-identity", expect.stringContaining(`:${next.bundle_id}:`));
  });
  expect(mocks.renderFonts).toHaveBeenCalledTimes(2);
});

it("keeps a PDF with confirmed clipped text available for preview without opening the save dialog", async () => {
  const clipped = { bundle_id: "render-clipped", baseline_id: INITIAL_BASELINE,
    manifest: { source_sha256: SOURCE.source_sha256, pdf_sha256: "e".repeat(64), page_count: 2,
      layout: { status: "findings", findings: [{ code: "container_text_missing", pages: [2],
        location: { part: "/word/header2.xml", path: [0, 0] } }] } } };
  const unchecked = { ...clipped, bundle_id: "unexpected-render",
    manifest: { ...clipped.manifest, layout: undefined } };
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  mocks.renderFonts.mockResolvedValue(unchecked).mockResolvedValueOnce(clipped);
  mocks.loadPdf.mockResolvedValue(Uint8Array.of(37, 80, 68, 70));
  await renderReady(sessionHarness([paragraph("first", "Original")]));

  await selectDocxExport(text.export.savedPdf);

  expect(await screen.findByText(text.export.layoutBlocked)).toBeVisible();
  expect(await screen.findByTestId("saved-pdf-viewer")).toHaveAttribute("data-document-identity", expect.stringContaining(`:${clipped.bundle_id}:`));
  expect(mocks.renderFonts).toHaveBeenCalledExactlyOnceWith(PROJECT.project_id, INITIAL_BASELINE, "/opt/soffice", false);
  expect(mocks.loadPdf).toHaveBeenCalledExactlyOnceWith(PROJECT.project_id, clipped);
  expect(mocks.downloadSavedPdf).not.toHaveBeenCalled();
});

it("publishes the saved PDF identity, page and selection while preserving the separate Word session", async () => {
  const pdfHash = "e".repeat(64);
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  mocks.renderFonts.mockResolvedValue({ bundle_id: "render-selected", baseline_id: INITIAL_BASELINE,
    manifest: { pdf_sha256: pdfHash, page_count: 4, render_record: { renderer_version: "LibreOffice 26.8" } } });
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  await selectDocxAction(text.render.open);
  expect(await screen.findByTestId("saved-pdf-viewer")).toBeVisible();
  const current = () => useAgentWorkspaceStore.getState().views["app-project"];
  await waitFor(() => expect(current()).toMatchObject({
    documentId: `docx-render:${PROJECT.project_id}:${INITIAL_BASELINE}:render-selected`,
    kind: "pdf", role: "result", revision: pdfHash,
  }));
  expect(current().sessionId).toBeUndefined();
  expect(current().sessionRevision).toBeUndefined();
  fireEvent.click(screen.getByRole("button", { name: "PDF page 3" }));
  expect(current().selection).toEqual({ revision: pdfHash, anchor: { kind: "page", page: 3, rects: [] } });
  mocks.pdfSelection = { documentIdentity: "render-selected", text: "Selected saved sentence", rotation: 0,
    pages: [{ page: 3, rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }] }] };
  fireEvent.mouseUp(screen.getByText("Saved PDF text"));
  expect(current().selection).toEqual({ revision: pdfHash, anchor: { kind: "pdf", rotation: 0,
    pages: mocks.pdfSelection.pages, quote: "Selected saved sentence" } });
  expect(current().selection?.paragraphRef).toBeUndefined();

  act(() => harness.edit("first", "Unsaved working text"));
  expect(current()).toMatchObject({ kind: "pdf", revision: pdfHash,
    selection: { anchor: { quote: "Selected saved sentence" } } });
  expect(screen.getByTestId("docx-render-preview")).toHaveTextContent(text.render.unsaved);
  const evidence = { projectId: "app-project", documentId: "other-evidence", kind: "pdf" as const,
    title: "Other evidence", role: "evidence" as const, revision: "other-hash" };
  act(() => {
    useWorkspaceSurfaceStore.setState({ active: "material" });
    useAgentWorkspaceStore.getState().publishView(evidence);
  });
  act(() => harness.edit("first", "More background work"));
  expect(current()).toEqual(evidence);
  act(() => useWorkspaceSurfaceStore.setState({ active: "word" }));
  expect(current()).toMatchObject({ kind: "pdf", revision: pdfHash });
  fireEvent.click(screen.getByRole("button", { name: en.workspace.backToDocument }));
  expect(current()).toMatchObject({ kind: "docx", role: "working", revision: "2", sessionRevision: 2, dirty: true });
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(mocks.editorSave).not.toHaveBeenCalled();
});

it("reveals the existing work session from history without focusing or rebinding it", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Unsaved working text"));
  await chooseMaterialView(enEditor.materials.docxOriginal);
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  await expect(registration.reveal({ paragraphRef: "first", expectedRevision: 0 })).rejects.toThrow("earlier revision");
  expect(screen.getByTestId("docx-original-surface")).toBeVisible();
  expect(mocks.editor.scrollToAnchor).not.toHaveBeenCalled();
  await expect(registration.reveal({ paragraphRef: "missing", expectedRevision: 1 })).rejects.toThrow("no longer present");

  const focused = screen.getByTestId("docx-more");
  await waitFor(() => expect(document.activeElement).toBe(focused));
  focused.focus();
  await act(async () => { await registration.reveal({ paragraphRef: "first", expectedRevision: 1 }); });
  expect(screen.getByTestId("docx-editor-surface")).toBeVisible();
  expect(mocks.editor.scrollToAnchor).toHaveBeenCalledWith({ paraId: "para-first" });
  expect(mocks.editor.highlightAnchor).toHaveBeenCalledWith({ paraId: "para-first" });
  expect(document.activeElement).toBe(focused);
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(mocks.registerAgentSession).toHaveBeenCalledOnce();
  expect(mocks.editorUnmounted).not.toHaveBeenCalled();
  expect(harness.text("first")).toBe("Unsaved working text");
  expect(runDocxHistory(screen.getByTestId("docx-editor-surface"), false)).toBe(true);
  expect(mocks.editor.exec).toHaveBeenCalledWith({ type: "undo" });

  mocks.editor.scrollToAnchor.mockReturnValueOnce(false);
  await expect(registration.reveal({ paraId: "para-first", expectedRevision: 1 })).rejects.toThrow("no visible layout");
});

it("commits the working surface before waiting for the editor navigation frame", async () => {
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  await chooseMaterialView(enEditor.materials.docxOriginal);
  expect(screen.getByTestId("docx-editor-surface")).not.toBeVisible();
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  let frame: FrameRequestCallback | undefined;
  const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    expect(screen.getByTestId("docx-editor-surface")).toBeVisible();
    expect(screen.getByTestId("docx-original-surface")).not.toBeVisible();
    frame = callback;
    return 1;
  });
  try {
    await act(async () => {
      const navigation = registration.reveal({ paragraphRef: "first", expectedRevision: 0 });
      expect(mocks.editor.scrollToAnchor).not.toHaveBeenCalled();
      if (!frame) throw new Error("Navigation did not request its measurement frame.");
      frame(0);
      await navigation;
    });
    expect(mocks.editor.scrollToAnchor).toHaveBeenCalledExactlyOnceWith({ paraId: "para-first" });
  } finally {
    frames.mockRestore();
  }
});

it("returns actual font resolution and export outcomes through the registered business callbacks", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  const missing = [{ family: "SimSun", weight: 400, style: "normal" as const }];
  mocks.editor.setFonts.mockImplementationOnce(async () => {
    mocks.fontOptions?.onStatus?.({ probed: true, missing, aliases: [] });
  });
  let prepared: unknown;
  await act(async () => { prepared = await registration.prepareFonts(); });
  expect(prepared).toMatchObject({ status: { probed: true, missing }, measurement: { measurer: "fixed", resolving: false } });
  mocks.editor.setFonts.mockImplementationOnce(async () => { mocks.fontOptions?.onError?.(new Error("font read failed")); });
  await act(async () => { await expect(registration.prepareFonts()).rejects.toThrow("font read failed"); });

  act(() => harness.edit("first", "Current export"));
  expect(await registration.exportDocument()).toMatchObject({ result: { status: "cancelled" },
    filename: SOURCE.filename, sessionRevision: 1, byteLength: 4 });
  expect(mocks.downloadCopy).toHaveBeenCalledWith(Uint8Array.from([80, 75, 5, 6]), SOURCE.filename);
  mocks.downloadCopy.mockResolvedValueOnce({ status: "saved", path: "/chosen/working.docx" });
  expect(await registration.exportDocument()).toMatchObject({ result: { status: "saved", path: "/chosen/working.docx" } });
  mocks.downloadCopy.mockRejectedValueOnce(new Error("disk full"));
  await act(async () => { await expect(registration.exportDocument()).rejects.toThrow("disk full"); });
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
});

it("reads exact live run fonts through the registered format contract", async () => {
  mocks.editorSave.mockResolvedValue(exactFontDocx().buffer);
  await renderReady(sessionHarness([paragraph("first", "Exact Face")]));
  const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];

  const first = await registration.readFormat({
    kind: "objects",
    objectKind: "run",
    limit: 10,
  });
  const second = await registration.readFormat({
    kind: "objects",
    objectKind: "run",
    limit: 10,
  });

  expect(first.document).toMatchObject({
    sessionId: registration.sessionId,
    filename: SOURCE.filename,
    baselineId: INITIAL_BASELINE,
    sessionRevision: 0,
    savedRevision: 0,
    dirty: false,
  });
  expect(first.objects).toContainEqual(
    expect.objectContaining({
      kind: "run",
      text: "Exact Face",
      properties: expect.objectContaining({
        run: expect.objectContaining({ fontFamily: "Exact Face" }),
      }),
    }),
  );
  expect(second.sourceSha256).toBe(first.sourceSha256);
  expect(mocks.editorSave).toHaveBeenCalledOnce();
  expect(mocks.createSession).toHaveBeenCalledOnce();
});

it("re-exports format facts after an edit and caches them for the new revision", async () => {
  const harness = sessionHarness([paragraph("first", "Exact Face")]);
  mocks.editorSave.mockResolvedValue(exactFontDocx().buffer);
  await renderReady(harness);
  const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
  const query = { kind: "objects" as const, objectKind: "run", limit: 10 };

  const initial = await registration.readFormat(query);
  act(() => harness.edit("first", "Exact Face after edit"));
  const changed = await registration.readFormat(query);
  const cached = await registration.readFormat(query);

  expect(initial.document).toMatchObject({ sessionRevision: 0, dirty: false });
  expect(changed.document).toMatchObject({ sessionRevision: 1, dirty: true });
  expect(cached.document).toMatchObject({ sessionRevision: 1, dirty: true });
  expect(cached.sourceSha256).toBe(changed.sourceSha256);
  expect(mocks.editorSave).toHaveBeenCalledTimes(2);
});

it("re-exports format facts after a failed snapshot and succeeds on retry", async () => {
  mocks.editorSave
    .mockRejectedValueOnce(new Error("format export unavailable"))
    .mockResolvedValueOnce(exactFontDocx().buffer);
  await renderReady(sessionHarness([paragraph("first", "Exact Face")]));
  const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
  const query = { kind: "objects" as const, objectKind: "run", limit: 10 };

  await expect(registration.readFormat(query)).rejects.toThrow(
    "format export unavailable",
  );
  const retry = await registration.readFormat(query);
  const cached = await registration.readFormat(query);

  expect(retry.objects).toContainEqual(
    expect.objectContaining({
      kind: "run",
      properties: expect.objectContaining({
        run: expect.objectContaining({ fontFamily: "Exact Face" }),
      }),
    }),
  );
  expect(cached.sourceSha256).toBe(retry.sourceSha256);
  expect(mocks.editorSave).toHaveBeenCalledTimes(2);
});

it("serializes concurrent Agent font preparations without remounting the editor", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  let finishFirst!: () => void;
  mocks.editor.setFonts
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = () => {
            mocks.fontOptions?.onStatus?.({
              probed: true,
              missing: [{ family: "SimSun", weight: 400, style: "normal" }],
              aliases: [],
            });
            resolve();
          };
        }),
    )
    .mockImplementationOnce(async () => {
      mocks.fontOptions?.onStatus?.({
        probed: true,
        missing: [],
        aliases: [],
      });
    });
  await renderReady(harness);
  const document = mocks.editorDocument;
  const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];

  let first!: ReturnType<typeof registration.prepareFonts>;
  let second!: ReturnType<typeof registration.prepareFonts>;
  act(() => {
    first = registration.prepareFonts();
    second = registration.prepareFonts();
  });
  await waitFor(() => expect(mocks.editor.setFonts).toHaveBeenCalledOnce());

  let firstResult!: Awaited<typeof first>;
  await act(async () => {
    finishFirst();
    firstResult = await first;
  });
  await waitFor(() => expect(mocks.editor.setFonts).toHaveBeenCalledTimes(2));
  const secondResult = await second;

  expect(firstResult.status.missing).toEqual([
    { family: "SimSun", weight: 400, style: "normal" },
  ]);
  expect(secondResult.status).toEqual({ probed: true, missing: [], aliases: [] });
  expect(mocks.editorDocument).toBe(document);
  expect(harness.text("first")).toBe("Original");
  expect(mocks.createSession).toHaveBeenCalledOnce();
});

it("stops an Agent font preparation once its working copy has closed", async () => {
  const view = await renderReady(
    sessionHarness([paragraph("first", "Original")]),
  );
  const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];

  view.unmount();

  await expect(registration.prepareFonts()).rejects.toThrow(
    "closed during font preparation",
  );
  expect(mocks.editor.setFonts).not.toHaveBeenCalled();
});

it("stops an in-flight Agent font preparation when the working copy closes", async () => {
  let finishInspection!: () => void;
  mocks.inspectFonts.mockImplementationOnce(
    () =>
      new Promise<{ families: [] }>((resolve) => {
        finishInspection = () => resolve({ families: [] });
      }),
  );
  const view = await renderReady(
    sessionHarness([paragraph("first", "Original")]),
  );
  const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
  let preparation!: ReturnType<typeof registration.prepareFonts>;
  act(() => {
    preparation = registration.prepareFonts();
  });
  await waitFor(() => expect(mocks.inspectFonts).toHaveBeenCalledOnce());

  view.unmount();
  await act(async () => {
    finishInspection();
    await expect(preparation).rejects.toThrow(
      "closed during font preparation",
    );
  });
  expect(mocks.editor.setFonts).not.toHaveBeenCalled();
  expect(mocks.createSession).toHaveBeenCalledOnce();
});

it("cancels a reveal before or during the next frame without a late scroll", async () => {
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  await chooseMaterialView(enEditor.materials.docxOriginal);
  const controller = new AbortController();
  controller.abort();
  await registration.reveal({ paragraphRef: "first", expectedRevision: 0, signal: controller.signal });
  expect(screen.getByTestId("docx-original-surface")).toBeVisible();

  let nextFrame: FrameRequestCallback | undefined;
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextFrame = callback;
    return 1;
  });
  const pendingController = new AbortController();
  try {
    await act(async () => {
      const reveal = registration.reveal({ paragraphRef: "first", expectedRevision: 0, signal: pendingController.signal });
      pendingController.abort();
      nextFrame?.(0);
      await reveal;
    });
    expect(mocks.editor.scrollToAnchor).not.toHaveBeenCalled();
    expect(mocks.editor.highlightAnchor).not.toHaveBeenCalled();
  } finally { requestFrame.mockRestore(); }
});

it("rejects a reveal when the live revision changes before its next frame", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  let nextFrame: FrameRequestCallback | undefined;
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextFrame = callback;
    return 1;
  });
  try {
    await act(async () => {
      const reveal = registration.reveal({ paragraphRef: "first", expectedRevision: 0 });
      harness.edit("first", "User edited before navigation");
      nextFrame?.(0);
      await expect(reveal).rejects.toThrow("changed before navigation");
    });
    expect(mocks.editor.scrollToAnchor).not.toHaveBeenCalled();
    expect(mocks.editor.highlightAnchor).not.toHaveBeenCalled();
  } finally { requestFrame.mockRestore(); }
});

it("rejects a pending reveal when the working session closes before its frame", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const view = await renderReady(harness);
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  let nextFrame: FrameRequestCallback | undefined;
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextFrame = callback;
    return 1;
  });
  try {
    let navigation!: Promise<void>;
    act(() => {
      navigation = registration.reveal({ paragraphRef: "first", expectedRevision: 0 });
    });
    expect(nextFrame).toBeTypeOf("function");
    view.unmount();
    await act(async () => {
      nextFrame?.(0);
      await expect(navigation).rejects.toThrow("closed before navigation completed");
    });
    expect(harness.session.dispose).toHaveBeenCalledOnce();
    expect(mocks.editor.scrollToAnchor).not.toHaveBeenCalled();
    expect(mocks.editor.highlightAnchor).not.toHaveBeenCalled();
  } finally { requestFrame.mockRestore(); }
});

it("keeps the check label fixed and marks the previous check after an edit", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const checked = { baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, validity: "CURRENT" };
  mocks.journalRequest.mockImplementation(async (path: string) => {
    if (path === "/api/state") return { projects: [{ ...PROJECT, binding: {
      binding_id: "binding-current", baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION,
    } }] };
    if (path === "/api/check") return checked;
    throw new Error(`Unexpected request ${path}`);
  });
  await renderReady(harness);
  const action = screen.getByRole("button", { name: text.check });
  fireEvent.click(action);
  await waitFor(() => expect(action).toHaveAttribute("data-check-state", "current"));
  expect(action).toHaveAccessibleName(text.check);
  act(() => harness.edit("first", "Changed since check"));
  expect(action).toHaveAttribute("data-check-state", "earlier");
  expect(action).toHaveAccessibleName(text.check);
  expect(checked.validity).toBe("CURRENT");
});

it("asks to save a dirty draft before checking its format", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onSaved } = await renderReady(harness);
  act(() => harness.edit("first", "My draft"));
  fireEvent.click(screen.getByRole("button", { name: text.check }));

  expect(await screen.findByRole("alert")).toHaveTextContent(text.checkSaveFirst);
  expect(mocks.prepareEditorSave).not.toHaveBeenCalled();
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
  expect(mocks.journalRequest).not.toHaveBeenCalledWith("/api/check", expect.anything());
  expect(mocks.templateCheck).not.toHaveBeenCalled();
  expect(onSaved).not.toHaveBeenCalled();
  expect(useWorkspaceSurfaceStore.getState().active).toBe("word");
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  expect(harness.text("first")).toBe("My draft");
});

it("keeps a mid-save edit out of the next check until that edit is saved", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const committed = { baselineId: SAVED_BASELINE, revision: 1, sourceSha256: "d".repeat(64) };
  let finishSave!: (result: typeof committed) => void;
  mocks.commitRecovery.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
  act(() => harness.edit("first", "Edit to save"));
  const check = screen.getByRole("button", { name: text.check });
  fireEvent.click(screen.getByTestId("docx-save"));
  await waitFor(() => expect(mocks.commitRecovery).toHaveBeenCalledOnce());
  expect(check).toHaveAccessibleName(text.check);
  expect(check).toBeDisabled();
  act(() => harness.edit("first", "Additional edit during save"));
  await act(async () => finishSave(committed));
  fireEvent.click(check);

  expect(screen.getByRole("alert")).toHaveTextContent(text.checkSaveFirst);
  expect(mocks.updateAgentSession).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ baselineId: SAVED_BASELINE, savedRevision: 1 }));
  expect(mocks.journalRequest).not.toHaveBeenCalledWith("/api/check", expect.anything());
  expect(check).toBeEnabled();
  expect(harness.text("first")).toBe("Additional edit during save");
});

it.each(["draft", "template"] as const)("does not show another %s's late check as current", async (change) => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  mocks.createSession.mockReturnValue(harness.session);
  const onSaved = vi.fn(async () => {});
  useDocxWorkspaceStore.getState().open({ appProjectId: "app-project", project: PROJECT, world: WORLD, onSaved });
  const checked = { baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, validity: "CURRENT" } satisfies Partial<JournalCheck>;
  let finishCheck!: (result: typeof checked) => void;
  mocks.journalRequest.mockImplementation(async (path: string) => {
    if (path === "/api/state") return { projects: [PROJECT] };
    if (path === "/api/bind") return { baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION };
    if (path === "/api/check") return new Promise((resolve) => { finishCheck = resolve; });
    throw new Error(`Unexpected request ${path}`);
  });
  render(<QueryClientProvider client={new QueryClient()}><DocxWorkspaceHost /></QueryClientProvider>);
  await waitFor(() => expect(screen.getByRole("button", { name: text.check })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: text.check }));
  await waitFor(() => expect(finishCheck).toBeTypeOf("function"));
  const nextWorld = { ...WORLD, version_id: "world-other", journal_name: "Other Journal" };
  act(() => {
    if (change === "draft") harness.edit("first", "Updated during check");
    else useDocxWorkspaceStore.getState().updateContext({ world: nextWorld, onSaved });
  });
  await act(async () => finishCheck(checked));

  expect(screen.getByRole("alert")).toHaveTextContent(change === "draft" ? text.checkDraftChanged : text.checkTemplateChanged);
  expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "earlier");
  expect(screen.getByRole("button", { name: text.check })).toBeEnabled();
  expect(useDocxWorkspaceStore.getState().context?.world).toEqual(change === "draft" ? WORLD : nextWorld);
  expect(useWorkspaceSurfaceStore.getState().active).toBe("word");
  expect(onSaved).toHaveBeenCalledOnce();
});

it.each([false, true])("closes only when Save in the close prompt commits (refused: %s)", async (refused) => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onClose } = await renderReady(harness);
  mocks.commitRecovery.mockResolvedValueOnce(refused ? { refusal: "BASELINE_CONFLICT" }
    : { baselineId: SAVED_BASELINE, revision: 1, sourceSha256: "d".repeat(64) });
  act(() => harness.edit("first", "Edits to keep"));
  fireEvent.click(screen.getByRole("button", { name: en.workspace.closeDocument }));
  fireEvent.click(within(screen.getByRole("dialog", { name: text.closeTitle })).getByRole("button", { name: text.save }));
  if (refused) {
    const dialog = within(screen.getByRole("dialog", { name: text.closeTitle }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(text.recovery.conflict);
    expect(dialog.getByRole("button", { name: text.discard })).toBeEnabled();
    expect(dialog.queryByRole("button", { name: text.save })).not.toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: text.download }));
    await waitFor(() => expect(mocks.downloadCopy).toHaveBeenCalledOnce());
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(onClose).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved);
    expect(screen.queryByRole("dialog", { name: text.closeTitle })).not.toBeInTheDocument();
  }
  expect(mocks.commitRecovery).toHaveBeenCalledOnce();
  expect(harness.text("first")).toBe("Edits to keep");
});

it("retries an interrupted close save from the same prompt with the same request", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onClose } = await renderReady(harness);
  mocks.commitRecovery.mockRejectedValueOnce(new Error("Connection interrupted"))
    .mockResolvedValueOnce({ baselineId: SAVED_BASELINE, revision: 1, sourceSha256: "d".repeat(64) });
  act(() => harness.edit("first", "Edits to keep"));
  fireEvent.click(screen.getByRole("button", { name: en.workspace.closeDocument }));
  const dialog = within(screen.getByRole("dialog", { name: text.closeTitle }));
  fireEvent.click(dialog.getByRole("button", { name: text.save }));

  expect(await dialog.findByRole("alert")).toHaveTextContent(text.pendingSaveCloseHelp);
  expect(dialog.getByRole("button", { name: text.keepEditing })).toBeEnabled();
  expect(dialog.queryByRole("button", { name: text.discard })).not.toBeInTheDocument();
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.click(dialog.getByRole("button", { name: text.save }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.commitRecovery).toHaveBeenCalledTimes(2);
  expect(mocks.commitRecovery.mock.calls[1][0]).toEqual(mocks.commitRecovery.mock.calls[0][0]);
  expect(mocks.editorSave).toHaveBeenCalledOnce();
});

it("closes a saved manuscript without prompting about an unapplied suggestion", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onClose } = await renderReady(harness);
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  const target = harness.session.captureTarget(harness.session.listParagraphs()[0].handle);
  act(() => registration.onSuggestion({ target, proposed: "Not yet applied", phase: "reviewing", controller: new AbortController() }));

  expect(screen.getByTestId("docx-save")).toBeDisabled();
  expect(screen.getByTestId("docx-save-state")).toBeVisible();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved);
  fireEvent.click(screen.getByRole("button", { name: en.workspace.closeDocument }));

  expect(onClose).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
  expect(harness.text("first")).toBe("Original");
});

it("opens template selection using the same check button without saving unsaved edits", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness, undefined, true, { world: null });
  act(() => harness.edit("first", "Draft edit"));
  fireEvent.click(screen.getByRole("button", { name: text.check }));

  expect(useWorkspaceSurfaceStore.getState()).toMatchObject({ active: "journal", journalDocument: {
    manuscriptId: PROJECT.project_id, versionId: null,
  } });
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
  expect(harness.text("first")).toBe("Draft edit");
});

it("saves once with the Word shortcut and ignores repeated, composing and inactive-surface keys", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  mocks.saveBaseline.mockResolvedValueOnce({ baselineId: SAVED_BASELINE, revision: 1 });
  act(() => harness.edit("first", "Saved from the keyboard"));
  const target = screen.getByTestId("mock-docx-editor");
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const shortcut = { key: "s", metaKey: isMac, ctrlKey: !isMac };
  act(() => useWorkspaceSurfaceStore.getState().openJournal());
  fireEvent.keyDown(target, shortcut);
  act(() => useWorkspaceSurfaceStore.getState().showWord());
  fireEvent.keyDown(target, { ...shortcut, isComposing: true });
  fireEvent.keyDown(target, { ...shortcut, repeat: true });
  expect(mocks.editorSave).not.toHaveBeenCalled();

  expect(fireEvent.keyDown(target, shortcut)).toBe(false);
  await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
  expect(mocks.commitRecovery).toHaveBeenCalledOnce();
});

it("retries a failed saved-version check only after the user asks again", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const checked = {
    baseline_id: INITIAL_BASELINE,
    world_version_id: WORLD_VERSION,
    validity: "CURRENT",
  } satisfies Partial<JournalCheck>;
  const boundProject = {
    ...PROJECT,
    binding: {
      binding_id: "binding-current",
      baseline_id: INITIAL_BASELINE,
      world_version_id: WORLD_VERSION,
    },
  };
  let checkAttempts = 0;
  mocks.journalRequest.mockImplementation(async (path: string) => {
    if (path === "/api/state") return { projects: [boundProject] };
    if (path === "/api/check") {
      checkAttempts += 1;
      if (checkAttempts === 1) throw new Error("Checker unavailable");
      return checked;
    }
    throw new Error(`Unexpected request ${path}`);
  });
  const view = await renderReady(harness);
  fireEvent.click(screen.getByRole("button", { name: text.check }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text.checkFailed));
  expect(screen.getByRole("button", { name: text.check })).toBeEnabled();
  expect(screen.getByTestId("docx-check")).toHaveTextContent(text.check);
  expect(view.onSaved).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: text.check }));
  await waitFor(() => expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "current"));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(mocks.journalRequest.mock.calls.map(([path]) => path)).toEqual([
    "/api/state",
    "/api/check",
    "/api/state",
    "/api/check",
  ]);
  expect(view.onSaved).toHaveBeenCalledOnce();
});

it("keeps font preparation in the background", async () => {
  mocks.editor.measurement = { measurer: "fixed", resolving: true, producer: undefined };
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  expect(screen.getByTestId("docx-font-state")).toHaveAttribute("data-resolving", "true");
  expect(screen.queryByTestId("docx-fix-fonts")).not.toBeInTheDocument();
  mocks.editor.measurement = { measurer: "shaped", resolving: false, producer: "font-hash-producer" };
  act(() => harness.edit("first", "Changed"));
  await waitFor(() => expect(screen.getByTestId("docx-font-state")).toHaveAttribute("data-resolving", "false"));
  expect(screen.getByTestId("docx-font-state")).toHaveAttribute("data-measurer", "shaped");
  expect(screen.getByTestId("docx-font-state")).not.toHaveAttribute("data-producer");
  mocks.editor.measurement = { measurer: "fixed", resolving: false, producer: undefined };
  act(() => harness.edit("first", "Changed again"));
  await waitFor(() => expect(screen.getByTestId("docx-font-state")).toHaveAttribute("data-measurer", "fixed"));
  expect(screen.getByTestId("docx-font-state")).not.toHaveAttribute("data-producer");
});

it("keeps the 64 MiB shaping limit stable across editor updates", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const configured = mocks.fontShaping;
  expect(configured).toEqual({ maxFontBytes: 64 * 1024 * 1024 });
  act(() => harness.edit("first", "Updated"));
  expect(mocks.fontShaping).toBe(configured);
  expect(mocks.createSession).toHaveBeenCalledOnce();
});

it("shows missing document families and a native font failure", async () => {
  declareEditorFont("SimSun");
  mocks.probeFonts.mockImplementation(async (families: string[]) => families.map((family) => ({ family, status: "missing" })));
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  await selectDocxAction(text.fonts.title);
  expect(await screen.findByTestId("docx-font-missing-families")).toHaveTextContent("SimSun");
  act(() => mocks.fontOptions?.onError?.(new Error("Native read failed")));
  expect(screen.getByRole("alert")).toHaveTextContent(text.fonts.editorFontFailed);
  expect(screen.queryByText("Native read failed")).not.toBeInTheDocument();
});

it("refreshes fonts in the existing edited session without changing its dirty state or document", async () => {
  declareEditorFont("PT Serif");
  mocks.probeFonts.mockImplementation(async (families: string[]) => families.map((family) => ({ family, status: "missing" })));
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const bytes = mocks.editorDocument;
  act(() => harness.edit("first", "Unsaved edit"));
  await selectDocxAction(text.fonts.title);
  fireEvent.click(screen.getByText(text.fonts.details));
  fireEvent.click(screen.getByTestId("docx-font-refresh"));
  await waitFor(() => expect(mocks.editor.setFonts).toHaveBeenCalledOnce());
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(mocks.editorDocument).toBe(bytes);
  expect(harness.text("first")).toBe("Unsaved edit");
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
});

it("keeps the edited session and retries a failed font refresh", async () => {
  declareEditorFont("PT Serif");
  mocks.probeFonts.mockImplementation(async (families: string[]) => families.map((family) => ({ family, status: "missing" })));
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const bytes = mocks.editorDocument;
  act(() => harness.edit("first", "Unsaved edit"));
  await selectDocxAction(text.fonts.title);
  fireEvent.click(screen.getByText(text.fonts.details));
  const refresh = screen.getByTestId("docx-font-refresh");
  mocks.editor.setFonts.mockImplementationOnce(async () => {
    mocks.fontOptions?.onError?.(new Error("font read failed"));
  });
  fireEvent.click(refresh);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text.fonts.editorFontFailed));
  await waitFor(() => expect(screen.getByTestId("docx-font-retry")).toBeEnabled());

  mocks.editor.setFonts.mockImplementationOnce(async () => {
    mocks.fontOptions?.onStatus?.({ probed: true, missing: [], aliases: [] });
  });
  mocks.probeFonts.mockImplementation(async (families: string[]) => families.map((family) => ({ family, status: "available" })));
  fireEvent.click(screen.getByTestId("docx-font-retry"));
  await waitFor(() => expect(mocks.editor.setFonts).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByTestId("docx-fonts-panel")).toHaveTextContent(en.docx.fonts.noneMissing));
  expect(mocks.editorDocument).toBe(bytes);
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(harness.text("first")).toBe("Unsaved edit");
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  expect(mocks.editorSave).not.toHaveBeenCalled();
});

it("uses the newly resolved PDF bundle after refreshing fonts without saving or remounting the editor", async () => {
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  const initialBundle = {
    bundle_id: "render-initial", baseline_id: INITIAL_BASELINE,
    manifest: { pdf_sha256: "e".repeat(64), page_count: 1, render_record: { renderer_version: "LibreOffice 26.8" } },
  };
  mocks.renderFonts
    .mockResolvedValueOnce(initialBundle)
    .mockResolvedValueOnce({ ...initialBundle, bundle_id: "render-refreshed" });
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  await selectDocxAction(text.fonts.title);
  expect(mocks.findRenderer).not.toHaveBeenCalled();
  await selectDocxAction(text.render.open);
  await waitFor(() => expect(mocks.renderFonts).toHaveBeenCalledWith(PROJECT.project_id, INITIAL_BASELINE, "/opt/soffice", false));
  const bytes = mocks.editorDocument;
  act(() => harness.edit("first", "Unsaved edit"));
  act(() => useFontPacksStore.setState({ revision: 1 }));
  await waitFor(() => expect(mocks.renderFonts).toHaveBeenNthCalledWith(2, PROJECT.project_id, INITIAL_BASELINE, "/opt/soffice", false));
  expect(mocks.editorDocument).toBe(bytes);
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(mocks.saveBaseline).not.toHaveBeenCalled();
  expect(harness.text("first")).toBe("Unsaved edit");
});

describe("DocxWorkspaceDialog editing lifecycle", () => {
  it("ignores an earlier source load after StrictMode replays initialization", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.createSession.mockReturnValue(harness.session);
    let finishEarlier!: (source: DocxSource) => void;
    let finishCurrent!: (source: DocxSource) => void;
    mocks.loadSource
      .mockImplementationOnce(() => new Promise<DocxSource>((resolve) => { finishEarlier = resolve; }))
      .mockImplementationOnce(() => new Promise<DocxSource>((resolve) => { finishCurrent = resolve; }));
    render(<StrictMode><QueryClientProvider client={new QueryClient()}>
      <DocxWorkspaceDialog appProjectId="app-project" project={PROJECT} world={WORLD} onClose={vi.fn()} onSaved={vi.fn()} />
    </QueryClientProvider></StrictMode>);
    expect(mocks.loadSource).toHaveBeenCalledTimes(2);
    const current = { ...SOURCE, bytes: Uint8Array.from(SOURCE.bytes) };
    await act(async () => finishCurrent(current));
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledOnce());
    act(() => harness.edit("first", "Unsaved edit"));
    await act(async () => finishEarlier({ ...SOURCE, bytes: Uint8Array.from([80, 75, 1, 2]) }));
    expect(mocks.editorDocument).toBe(current.bytes);
    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(harness.session.dispose).not.toHaveBeenCalled();
    expect(harness.text("first")).toBe("Unsaved edit");
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    await chooseMaterialView(enEditor.materials.docxOriginal);
    expect(mocks.editorMounts.at(-1)).toMatchObject({ document: current.bytes, mode: "view" });
  });

  const recovery: DocxRecoverySnapshot = {
    appProjectId: "app-project", workbenchProjectId: PROJECT.project_id,
    baseBaselineId: INITIAL_BASELINE, sourceSha256: SOURCE.source_sha256,
    recoveryKey: "b".repeat(64), contentSha256: "c".repeat(64),
    revision: 9, updatedAt: "2026-11-12T02:00:00.000Z", bytes: Uint8Array.from([80, 75, 9, 9]),
  };

  it("honors a tab close requested before the Word surface has mounted", async () => {
    useDocxWorkspaceStore.getState().open({ appProjectId: "app-project", project: PROJECT, world: WORLD, onSaved: vi.fn() });
    useDocxWorkspaceStore.getState().requestClose();
    render(<QueryClientProvider client={new QueryClient()}><DocxWorkspaceHost /></QueryClientProvider>);
    await waitFor(() => expect(useDocxWorkspaceStore.getState().request).toBeNull());
    expect(screen.queryByTestId("docx-workspace")).not.toBeInTheDocument();
  });

  it("routes a normal open with existing unsaved work to recovery before loading the editor", async () => {
    mocks.listRecovery.mockResolvedValue({ snapshots: [recovery], failures: [] });
    useDocxWorkspaceStore.getState().open({ appProjectId: "app-project", project: PROJECT, world: WORLD, onSaved: vi.fn() });
    render(<DocxWorkspaceHost />);
    await waitFor(() => expect(useDocxWorkspaceStore.getState().recoveryOpen).toBe(true));
    expect(useDocxWorkspaceStore.getState().request).toBeNull();
    expect(mocks.loadSource).not.toHaveBeenCalled();
  });

  it.each([null, WORLD])("refreshes a minimized workspace's world from %j without replacing its dirty session", async (initialWorld) => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.createSession.mockReturnValue(harness.session);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
    const previousSaved = vi.fn(async () => {});
    const nextSaved = vi.fn(async () => {});
    const otherSaved = vi.fn(async () => {});
    const request = { appProjectId: "app-project", project: PROJECT, world: initialWorld, onSaved: previousSaved };
    useDocxWorkspaceStore.getState().open(request);
    render(<QueryClientProvider client={new QueryClient()}><DocxWorkspaceHost /></QueryClientProvider>);
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledOnce());
    const editorNode = screen.getByTestId("mock-docx-editor");
    const document = mocks.editorDocument;
    const sessionId = mocks.registerAgentSession.mock.calls[0][0].sessionId;
    const unregisterCount = mocks.unregisterAgentSession.mock.calls.length;
    act(() => harness.edit("first", "Unsaved text"));
    act(() => useWorkspaceSurfaceStore.getState().openJournal());
    expect(useWorkspaceSurfaceStore.getState().active).toBe("journal");
    const nextWorld = { ...WORLD, version_id: "world-next", journal_name: "Next journal" };
    act(() => useDocxWorkspaceStore.getState().open({ ...request, world: nextWorld, onSaved: nextSaved }));
    expect(useDocxWorkspaceStore.getState().context?.world?.version_id).toBe("world-next");
    expect(useDocxWorkspaceStore.getState().request).toBe(request);
    expect(screen.getByTestId("mock-docx-editor")).toBe(editorNode);
    expect(mocks.editorDocument).toBe(document);
    expect(mocks.editorMounted).toHaveBeenCalledOnce();
    expect(mocks.editorUnmounted).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(harness.session.dispose).not.toHaveBeenCalled();
    expect(mocks.unregisterAgentSession).toHaveBeenCalledTimes(unregisterCount);
    expect(mocks.loadSource).toHaveBeenCalledOnce();
    expect(mocks.listRecovery).toHaveBeenCalledOnce();
    expect(harness.text("first")).toBe("Unsaved text");
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    act(() => useDocxWorkspaceStore.getState().open({ ...request, project: { ...PROJECT, project_id: "other-document" }, world: null, onSaved: otherSaved }));
    expect(useDocxWorkspaceStore.getState().context?.world?.version_id).toBe("world-next");
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(nextSaved).toHaveBeenCalledOnce());
    expect(previousSaved).not.toHaveBeenCalled();
    expect(otherSaved).not.toHaveBeenCalled();
    expect(mocks.updateAgentSession).toHaveBeenCalledWith(sessionId, expect.objectContaining({ savedRevision: 1 }));
  });

  it("offers template formatting when a selected template arrives in an open working copy", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.createSession.mockReturnValue(harness.session);
    mocks.journalRequest.mockResolvedValue({ projects: [PROJECT], worlds: [] });
    const onSaved = vi.fn(async () => {});
    const request = { appProjectId: "app-project", project: PROJECT, world: null, onSaved };
    useDocxWorkspaceStore.getState().open(request);
    render(<QueryClientProvider client={new QueryClient()}><DocxWorkspaceHost /></QueryClientProvider>);
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledOnce());
    const editorNode = screen.getByTestId("mock-docx-editor");
    expect(screen.queryByTestId("docx-start-format-candidate")).not.toBeInTheDocument();

    const selectedWorld: JournalWorld = {
      ...WORLD,
      version_id: "world-imported-template",
      journal_name: "Imported Journal",
      version_ordinal: 2,
      template: {
        source_id: "template-original",
        normalized_source_id: "template-normalized",
        snapshot_source_id: "template-format",
        original_sha256: "1".repeat(64),
        source_sha256: "2".repeat(64),
        provenance: null,
      },
    };
    act(() => useDocxWorkspaceStore.getState().updateContext({ world: selectedWorld, onSaved }));

    const start = await screen.findByTestId("docx-start-format-candidate");
    await waitFor(() => expect(start).toBeEnabled());
    expect(screen.getByTestId("mock-docx-editor")).toBe(editorNode);
    expect(useDocxWorkspaceStore.getState().request).toBe(request);
    expect(useDocxWorkspaceStore.getState().request?.project.binding).toBeNull();
    expect(mocks.createSession).toHaveBeenCalledOnce();
    expect(mocks.editorMounted).toHaveBeenCalledOnce();
  });

  it("uses the latest onSaved context when a save finishes after the world changes", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.createSession.mockReturnValue(harness.session);
    let finishSave!: (result: { baselineId: string; revision: number; sourceSha256: string }) => void;
    mocks.commitRecovery.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
    const previousSaved = vi.fn(async () => {});
    const nextSaved = vi.fn(async () => {});
    const request = { appProjectId: "app-project", project: PROJECT, world: WORLD, onSaved: previousSaved };
    useDocxWorkspaceStore.getState().open(request);
    render(<QueryClientProvider client={new QueryClient()}><DocxWorkspaceHost /></QueryClientProvider>);
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledOnce());
    act(() => harness.edit("first", "Pending save"));
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(mocks.commitRecovery).toHaveBeenCalledOnce());
    act(() => useDocxWorkspaceStore.getState().open({ ...request, world: null, onSaved: nextSaved }));
    await act(async () => finishSave({ baselineId: SAVED_BASELINE, revision: 1, sourceSha256: "d".repeat(64) }));
    await waitFor(() => expect(nextSaved).toHaveBeenCalledOnce());
    expect(previousSaved).not.toHaveBeenCalled();
    expect(screen.queryByTestId("docx-font-world")).not.toBeInTheDocument();
    expect(mocks.editorMounted).toHaveBeenCalledOnce();
    expect(mocks.editorUnmounted).not.toHaveBeenCalled();
  });

  it("checks and closes the same session after its external workspace context changes", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.createSession.mockReturnValue(harness.session);
    const previousSaved = vi.fn(async () => {});
    const nextSaved = vi.fn(async () => {});
    const request = {
      appProjectId: "app-project",
      project: PROJECT,
      world: WORLD,
      onSaved: previousSaved,
    };
    useDocxWorkspaceStore.getState().open(request);
    render(<QueryClientProvider client={new QueryClient()}><DocxWorkspaceHost /></QueryClientProvider>);
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledOnce());
    const editorNode = screen.getByTestId("mock-docx-editor");
    const document = mocks.editorDocument;
    const nextWorld = { ...WORLD, version_id: "world-next" };
    act(() => {
      useDocxWorkspaceStore.getState().updateContext({
        world: nextWorld,
        onSaved: nextSaved,
      });
    });
    expect(useDocxWorkspaceStore.getState().request).toBe(request);
    expect(useDocxWorkspaceStore.getState().context).toEqual({
      world: nextWorld,
      onSaved: nextSaved,
    });
    expect(screen.getByTestId("mock-docx-editor")).toBe(editorNode);
    expect(mocks.editorDocument).toBe(document);

    const checked = {
      baseline_id: INITIAL_BASELINE,
      world_version_id: nextWorld.version_id,
      validity: "CURRENT",
    } satisfies Partial<JournalCheck>;
    mocks.journalRequest.mockImplementation(async (path: string) => {
      if (path === "/api/state") {
        return {
          projects: [{
            ...PROJECT,
            binding: {
              binding_id: "binding-current",
              baseline_id: INITIAL_BASELINE,
              world_version_id: WORLD_VERSION,
            },
          }],
        };
      }
      if (path === "/api/bind") return { baseline_id: INITIAL_BASELINE, world_version_id: nextWorld.version_id };
      if (path === "/api/check") return checked;
      throw new Error(`Unexpected request ${path}`);
    });
    fireEvent.click(screen.getByRole("button", { name: text.check }));
    await waitFor(() => expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "current"));
    expect(mocks.journalRequest).toHaveBeenCalledWith("/api/bind", {
      project_id: PROJECT.project_id,
      world_version_id: nextWorld.version_id,
      expected_binding_id: "binding-current",
    });
    expect(previousSaved).not.toHaveBeenCalled();
    expect(nextSaved).toHaveBeenCalledOnce();
    expect(mocks.templateCheck).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: en.workspace.closeDocument }));
    await waitFor(() => expect(useDocxWorkspaceStore.getState().request).toBeNull());
    await waitFor(() => expect(mocks.editorUnmounted).toHaveBeenCalledOnce());
  });

  it("keeps the live package and session when the application language changes", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    await renderReady(harness);
    act(() => harness.edit("first", "Unsaved text"));
    const document = mocks.editorDocument;
    const locale = i18n.language;
    await act(async () => { await i18n.changeLanguage("zh-Hans"); });
    expect(mocks.loadSource).toHaveBeenCalledTimes(1);
    expect(mocks.editorDocument).toBe(document);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(harness.text("first")).toBe("Unsaved text");
    await act(async () => { await i18n.changeLanguage(locale); });
  });

  it("lazily mounts the exact opening version as read-only without remounting the working editor", async () => {
    const harness = sessionHarness([paragraph("first", "Unsaved working text")]);
    await renderReady(harness);
    const workingEditor = screen.getByTestId("mock-docx-editor");
    act(() => harness.edit("first", "Unsaved working text"));

    await chooseMaterialView(enEditor.materials.docxOriginal);

    await waitFor(() => expect(mocks.editorMounts).toHaveLength(2));
    expect(mocks.editorMounts[0]).toMatchObject({ document: SOURCE.bytes, mode: "edit", colorMode: "system" });
    expect(mocks.editorMounts[1]).toMatchObject({ document: SOURCE.bytes, mode: "view", colorMode: "system" });
    expect(screen.getByTestId("docx-editor-surface")).not.toBeVisible();
    expect(screen.getByTestId("docx-original-surface")).toBeVisible();
    expect(screen.getByTestId("docx-editor-surface").querySelector('[data-testid="mock-docx-editor"]')).toBe(workingEditor);
    expect(mocks.editorUnmounted).not.toHaveBeenCalled();
    expect(mocks.registerAgentSession).toHaveBeenCalledOnce();
    expect(harness.text("first")).toBe("Unsaved working text");

    await chooseMaterialView(enEditor.materials.docxCompare);
    expect(screen.getByTestId("word-surface")).toHaveAttribute("data-view", "compare");
    expect(screen.getByTestId("docx-editor-surface").closest('[data-word-surface-layer="current"]')).toHaveAttribute("inert");
    expect(screen.queryByTestId("word-formatting-toolbar")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: enEditor.materials.docxWorking }));
    expect(screen.getByRole("toolbar", { name: enEditor.toolbar.authoring })).toBeVisible();
    expect(screen.getByTestId("docx-editor-surface").closest('[data-word-surface-layer="current"]')).not.toHaveAttribute("inert");
    expect(screen.getByTestId("docx-original-surface").closest('[data-word-surface-layer="previous"]')).toHaveAttribute("inert");
    expect(screen.getByTestId("docx-editor-surface").querySelector('[data-testid="mock-docx-editor"]')).toBe(workingEditor);
    fireEvent.click(screen.getByRole("button", { name: enEditor.materials.docxOriginal }));
    expect(screen.getByTestId("docx-workspace")).toHaveAttribute("data-docx-history", "readonly");
    expect(screen.queryByTestId("word-formatting-toolbar")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: enEditor.materials.docxWorking }));
    expect(screen.getByTestId("docx-workspace")).toHaveAttribute("data-docx-history", "working");
    expect(mocks.editorMounts).toHaveLength(2);
    expect(mocks.editorUnmounted).not.toHaveBeenCalled();
  });

  it("asks the user to retry instead of retaining an annotation copy from a changed revision", async () => {
    const harness = sessionHarness([paragraph("first", "Selected text")]);
    let finishExport!: (bytes: ArrayBuffer) => void;
    mocks.editorSave.mockReturnValueOnce(new Promise((resolve) => { finishExport = resolve; }));
    await renderReady(harness);
    act(() => harness.edit("first", "Selected draft text"));
    mocks.editor.editorSnapshot = {
      ...mocks.editor.editorSnapshot,
      selection: { from: { paraId: "para-first" }, to: { paraId: "para-first" } },
      selectionCollapsed: false,
    };
    mocks.editor.query.mockReturnValue("Selected text");
    act(() => mocks.editorListeners.get("selectionChange")?.(mocks.editor.editorSnapshot));

    fireEvent.click(screen.getByRole("button", { name: enEditor.materials.annotateSelection }));
    await waitFor(() => expect(mocks.editorSave).toHaveBeenCalledOnce());
    act(() => harness.edit("first", "Changed while exporting"));
    await act(async () => { finishExport(new Uint8Array([80, 75, 3, 4]).buffer); });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(enEditor.materials.captureChanged));
    expect(useMaterialAnnotationsStore.getState().document).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: enEditor.materials.annotateSelection }));
    await waitFor(() => expect(useMaterialAnnotationsStore.getState().document?.title).toBe(SOURCE.filename));
    expect(useMaterialAnnotationsStore.getState().anchor).toEqual({
      kind: "object", id: "para-first", label: "Selected text",
    });
    expect(mocks.editorSave).toHaveBeenCalledTimes(2);
  });

  it("waits for an old background export and prevents its late write after an explicit save starts", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    let finishExport!: (bytes: ArrayBuffer) => void;
    mocks.editorSave.mockReturnValueOnce(new Promise((resolve) => { finishExport = resolve; }))
      .mockResolvedValue(Uint8Array.from([80, 75, 7, 8]).buffer);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 2 });
    await renderReady(harness);
    act(() => harness.edit("first", "Background export"));
    await waitFor(() => expect(mocks.editorSave).toHaveBeenCalledTimes(1), { timeout: 2500 });
    act(() => harness.edit("first", "Explicit save text"));
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    expect(mocks.saveBaseline).not.toHaveBeenCalled();
    await act(async () => finishExport(Uint8Array.from([80, 75, 1, 2]).buffer));
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
    expect(mocks.saveRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.saveRecovery.mock.calls[0][1]).toBe(2);
  });

  it("restores checkpoint bytes as unsaved in both the fresh session and Agent, then saves on the original baseline", async () => {
    const harness = sessionHarness([paragraph("first", "Recovered text")]);
    await renderReady(harness, undefined, true, { recovery });
    expect(mocks.editorDocument).toBe(recovery.bytes);
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(screen.getByTestId("docx-save-state")).not.toHaveTextContent("r-1");
    expect(mocks.registerAgentSession).toHaveBeenCalledWith(expect.objectContaining({ baselineId: INITIAL_BASELINE, savedRevision: -1, session: harness.session }));
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
    expect(mocks.editorSave).not.toHaveBeenCalled();
    expect(mocks.prepareSave.mock.calls[0][0].baseline_id).toBe(INITIAL_BASELINE);
    expect(new Uint8Array(mocks.prepareSave.mock.calls[0][2])).toEqual(recovery.bytes);
    expect(new Uint8Array(mocks.saveRecovery.mock.calls[0][2])).toEqual(recovery.bytes);
    expect(mocks.clearRecovery).toHaveBeenCalledOnce();
  });

  it("keeps recovery on its original baseline and disables save when a newer version exists", async () => {
    const harness = sessionHarness([paragraph("first", "Recovered text")]);
    await renderReady(harness, undefined, true, { recovery, project: { ...PROJECT, baseline_id: SAVED_BASELINE } });
    expect(mocks.loadSource).toHaveBeenCalledWith(PROJECT.project_id, INITIAL_BASELINE);
    expect(screen.getByRole("alert")).toHaveTextContent(text.recovery.conflict);
    expect(screen.getByRole("button", { name: text.save })).toBeDisabled();
    expect(screen.getByRole("button", { name: text.download })).toBeEnabled();
    expect(mocks.saveBaseline).not.toHaveBeenCalled();
  });

  it("keeps an unmatched recovery checkpoint and allows closing a failed open", async () => {
    mocks.loadSource.mockResolvedValue({ ...SOURCE, source_sha256: "f".repeat(64) });
    const harness = sessionHarness([paragraph("first", "Recovered text")]);
    const view = await renderReady(harness, undefined, false, { recovery });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text.recovery.sourceChanged));
    expect(mocks.createSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(view.onClose).toHaveBeenCalledOnce();
    expect(mocks.clearRecovery).not.toHaveBeenCalled();
  });

  it("waits for the editor read model to finish opening before registering the session", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.editor.editorSnapshot = {
      isLoading: true,
      isOpening: true,
      parseError: null,
      page: { current: 0, total: 0 },
      selection: null,
      selectionCollapsed: true,
    };
    const view = await renderReady(harness, vi.fn(async () => {}), false);

    expect(mocks.createSession).not.toHaveBeenCalled();
    mocks.editor.editorSnapshot = {
      isLoading: false,
      isOpening: false,
      parseError: null,
      page: { current: 1, total: 1 },
      selection: null,
      selectionCollapsed: true,
    };
    act(() => view.rerender());
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1));
  });

  it("registers the live session and updates its saved baseline after a save", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
    await renderReady(harness);

    expect(mocks.registerAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: expect.stringMatching(/^docx:/),
        appProjectId: "app-project",
        workbenchProjectId: PROJECT.project_id,
        baselineId: INITIAL_BASELINE,
        savedRevision: 0,
        session: harness.session,
      }),
    );

    act(() => harness.setRevision(1));
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    const sessionId = mocks.registerAgentSession.mock.calls[0][0].sessionId;
    expect(mocks.revokeWordApproval).toHaveBeenCalledWith(sessionId);
    await waitFor(() =>
      expect(mocks.updateAgentSession).toHaveBeenCalledWith(
        sessionId,
        { baselineId: SAVED_BASELINE, savedRevision: 1, sourceSha256: "d".repeat(64) },
      ),
    );
    expect(mocks.saveRecovery).toHaveBeenCalledWith(
      {
        appProjectId: "app-project",
        workbenchProjectId: PROJECT.project_id,
        baseBaselineId: INITIAL_BASELINE,
        sourceSha256: SOURCE.source_sha256,
      },
      1,
      expect.any(ArrayBuffer),
      expect.objectContaining({ pendingSave: expect.objectContaining({ requestId: "docx-request-fixed" }) }),
    );
    expect(mocks.clearRecovery).toHaveBeenCalledOnce();
  });

  it("cancels an in-flight Agent save and retries from a fresh export", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    let finishExport!: (bytes: ArrayBuffer) => void;
    mocks.editorSave.mockReturnValueOnce(new Promise((resolve) => { finishExport = resolve; }));
    mocks.commitRecovery.mockResolvedValueOnce({
      baselineId: SAVED_BASELINE,
      revision: 1,
      sourceSha256: "d".repeat(64),
    });
    const view = await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    act(() => harness.edit("first", "Save after cancelling"));

    const controller = new AbortController();
    let cancelled!: Promise<DocxSaveResult>;
    act(() => {
      cancelled = registration.save({ expectedRevision: 1, signal: controller.signal });
    });
    await waitFor(() => expect(mocks.editorSave).toHaveBeenCalledOnce());
    controller.abort();
    await act(async () => {
      finishExport(Uint8Array.from([80, 75, 1, 2]).buffer);
      await expect(cancelled).rejects.toThrow("cancelled before the fixed save");
    });
    expect(mocks.prepareSave).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();
    expect(view.onSaved).not.toHaveBeenCalled();
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);

    let saved!: DocxSaveResult;
    await act(async () => {
      saved = await registration.save({ expectedRevision: 1 });
    });
    expect(saved).toMatchObject({
      baselineId: SAVED_BASELINE,
      revision: 1,
      document: { sessionRevision: 1, savedRevision: 1, dirty: false },
    });
    expect(mocks.editorSave).toHaveBeenCalledTimes(2);
    expect(mocks.prepareSave).toHaveBeenCalledOnce();
    expect(mocks.commitRecovery).toHaveBeenCalledOnce();
    expect(view.onSaved).toHaveBeenCalledOnce();
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved);
  });

  it("rejects a stale Agent save revision without exporting, then saves the current revision", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.commitRecovery.mockResolvedValueOnce({
      baselineId: SAVED_BASELINE,
      revision: 1,
      sourceSha256: "d".repeat(64),
    });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    act(() => harness.setRevision(1));

    await act(async () => {
      await expect(registration.save({ expectedRevision: 0 })).rejects.toThrow(
        "session changed before saving",
      );
    });
    expect(mocks.editorSave).not.toHaveBeenCalled();
    expect(mocks.saveRecovery).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();

    let saved!: DocxSaveResult;
    await act(async () => {
      saved = await registration.save({ expectedRevision: 1 });
    });
    expect(saved).toMatchObject({
      baselineId: SAVED_BASELINE,
      revision: 1,
      document: { sessionRevision: 1, savedRevision: 1, dirty: false },
    });
    expect(mocks.editorSave).toHaveBeenCalledOnce();
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved);
  });

  it.each([
    ["a manual edit", false, "session changed before saving"],
    ["cancellation", true, "cancelled before it started"],
  ] as const)("does not start an Agent save after %s while waiting for recovery", async (_event, abort, message) => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    let finishRecovery!: (metadata: DocxRecoveryMetadata) => void;
    mocks.saveRecovery.mockReturnValueOnce(new Promise<DocxRecoveryMetadata>((resolve) => { finishRecovery = resolve; }));
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 2 });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    act(() => harness.edit("first", "Approved revision"));
    await waitFor(() => expect(mocks.saveRecovery).toHaveBeenCalledOnce(), { timeout: 2500 });
    expect(mocks.saveRecovery.mock.calls[0][1]).toBe(1);

    const controller = new AbortController();
    let save!: Promise<DocxSaveResult>;
    act(() => { save = registration.save({ expectedRevision: 1, signal: controller.signal }); });
    expect(screen.getByTestId("docx-save")).toHaveAttribute("aria-busy", "true");
    if (abort) controller.abort();
    else act(() => harness.edit("first", "Unapproved later revision"));

    await act(async () => {
      finishRecovery({ ...recovery, revision: 1 });
      await expect(save).rejects.toThrow(message);
    });
    expect(mocks.editorSave).toHaveBeenCalledOnce();
    expect(mocks.saveRecovery).toHaveBeenCalledOnce();
    expect(mocks.prepareSave).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(screen.getByTestId("docx-save")).toBeEnabled();
  });

  it("refuses an Agent save when starting the export finalizes an unapproved form edit", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 2 });
    mocks.prepareEditorSave.mockImplementationOnce(async () => {
      harness.edit("first", "Finalized form value");
    });
    await renderReady(harness);
    act(() => harness.edit("first", "Approved revision"));
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    await act(async () => {
      await expect(registration.save({ expectedRevision: 1 })).rejects.toThrow("session changed before saving");
    });
    expect(harness.text("first")).toBe("Finalized form value");
    expect(mocks.prepareEditorSave).toHaveBeenCalledWith({ refreshFields: false });
    expect(mocks.editorSave).not.toHaveBeenCalled();
    expect(mocks.prepareSave).not.toHaveBeenCalled();
    expect(mocks.saveRecovery).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();
  });

  it("blocks both visible and host-requested close while an Agent save is exporting", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    let finishExport!: (value: ArrayBuffer) => void;
    mocks.editorSave.mockImplementationOnce(
      () => new Promise((resolve) => { finishExport = resolve; }),
    );
    mocks.commitRecovery.mockResolvedValueOnce({
      baselineId: SAVED_BASELINE,
      revision: 1,
      sourceSha256: "d".repeat(64),
    });
    const view = await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    act(() => harness.edit("first", "Save before closing"));

    let save!: Promise<DocxSaveResult>;
    act(() => {
      save = registration.save({ expectedRevision: 1 });
    });
    await waitFor(() => expect(mocks.editorSave).toHaveBeenCalledOnce());
    const close = screen.getByRole("button", { name: en.workspace.closeDocument });
    expect(close).toBeDisabled();
    fireEvent.click(close);
    act(() => useDocxWorkspaceStore.getState().requestClose());
    expect(view.onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await act(async () => {
      finishExport(Uint8Array.from([80, 75, 1, 2]).buffer);
      await save;
    });
    await waitFor(() => expect(close).toBeEnabled());
    expect(useDocxWorkspaceStore.getState().closingBlocked).toBe(false);
    fireEvent.click(close);
    expect(view.onClose).toHaveBeenCalledOnce();
  });

  it("keeps navigation available at the saving revision without changing the frozen export", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    let finishExport!: (value: ArrayBuffer) => void;
    mocks.editorSave.mockImplementationOnce(
      () => new Promise((resolve) => { finishExport = resolve; }),
    );
    mocks.commitRecovery.mockResolvedValueOnce({
      baselineId: SAVED_BASELINE,
      revision: 1,
      sourceSha256: "d".repeat(64),
    });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    act(() => harness.edit("first", "Navigate while saving"));
    let save!: Promise<DocxSaveResult>;
    act(() => {
      save = registration.save({ expectedRevision: 1 });
    });
    await waitFor(() => expect(mocks.editorSave).toHaveBeenCalledOnce());

    let frame: FrameRequestCallback | undefined;
    const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frame = callback;
      return 1;
    });
    try {
      let navigation!: Promise<void>;
      act(() => {
        navigation = registration.reveal({
          paragraphRef: "first",
          expectedRevision: 1,
        });
      });
      expect(mocks.editor.scrollToAnchor).not.toHaveBeenCalled();
      await act(async () => {
        frame?.(0);
        await navigation;
      });
      expect(mocks.editor.scrollToAnchor).toHaveBeenCalledWith({
        paraId: "para-first",
      });
      expect(mocks.editor.highlightAnchor).toHaveBeenCalledWith({
        paraId: "para-first",
      });
      expect(mocks.prepareSave).not.toHaveBeenCalled();
      expect(mocks.commitRecovery).not.toHaveBeenCalled();
    } finally {
      requestFrame.mockRestore();
    }

    await act(async () => {
      finishExport(Uint8Array.from([80, 75, 3, 4]).buffer);
      await save;
    });
    expect(mocks.commitRecovery).toHaveBeenCalledOnce();
    expect(
      mocks.prepareSave.mock.calls[0]?.[1],
    ).toBe(1);
  });

  it("rejects an Agent save while a saved-version check owns the working copy", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    let finishState!: (state: JournalState) => void;
    const checked = {
      baseline_id: INITIAL_BASELINE,
      world_version_id: WORLD_VERSION,
      validity: "CURRENT",
    } satisfies Partial<JournalCheck>;
    mocks.journalRequest.mockImplementation((path: string) => {
      if (path === "/api/state") {
        return new Promise<JournalState>((resolve) => { finishState = resolve; });
      }
      if (path === "/api/check") return Promise.resolve(checked);
      throw new Error(`Unexpected request ${path}`);
    });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    fireEvent.click(screen.getByRole("button", { name: text.check }));
    await waitFor(() =>
      expect(useDocxWorkspaceStore.getState().closingBlocked).toBe(true),
    );

    await act(async () => {
      await expect(registration.save({ expectedRevision: 0 })).rejects.toThrow(
        "another document operation is pending",
      );
    });
    expect(mocks.editorSave).not.toHaveBeenCalled();
    expect(mocks.saveRecovery).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();

    await act(async () => {
      finishState({
        worlds: [],
        projects: [{
          ...PROJECT,
          binding: {
            binding_id: "binding-current",
            baseline_id: INITIAL_BASELINE,
            world_version_id: WORLD_VERSION,
          },
        }],
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "current"),
    );
    expect(useDocxWorkspaceStore.getState().closingBlocked).toBe(false);
  });

  it("refuses an Agent check while dirty, then checks the newly saved baseline", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    const checked = {
      baseline_id: SAVED_BASELINE,
      world_version_id: WORLD_VERSION,
      validity: "CURRENT",
    } satisfies Partial<JournalCheck>;
    mocks.commitRecovery.mockResolvedValueOnce({
      baselineId: SAVED_BASELINE,
      revision: 1,
      sourceSha256: "d".repeat(64),
    });
    mocks.journalRequest.mockResolvedValue({
      worlds: [],
      projects: [{ ...PROJECT, baseline_id: SAVED_BASELINE }],
    });
    mocks.templateCheck.mockResolvedValue(checked);
    const view = await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    act(() => harness.edit("first", "Check after saving"));

    await act(async () => {
      await expect(
        registration.check({ template: WORLD_VERSION }),
      ).rejects.toThrow("Save the current draft");
    });
    expect(mocks.journalRequest).not.toHaveBeenCalled();
    expect(mocks.templateCheck).not.toHaveBeenCalled();

    await act(async () => {
      await registration.save({ expectedRevision: 1 });
    });
    let result: unknown;
    await act(async () => {
      result = await registration.check({ template: WORLD_VERSION });
    });

    expect(result).toEqual({ template: WORLD_VERSION, check: checked });
    expect(mocks.journalRequest).toHaveBeenCalledExactlyOnceWith("/api/state");
    expect(mocks.templateCheck).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ baseline_id: SAVED_BASELINE }),
      WORLD_VERSION,
      "agent",
    );
    expect(view.onSaved).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "current");
  });

  it("refuses an Agent check when the server has advanced past the open baseline", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.journalRequest.mockResolvedValue({
      worlds: [],
      projects: [{ ...PROJECT, baseline_id: SAVED_BASELINE }],
    });
    const view = await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];

    await act(async () => {
      await expect(
        registration.check({ template: WORLD_VERSION }),
      ).rejects.toThrow(text.newBaseline);
    });

    expect(mocks.templateCheck).not.toHaveBeenCalled();
    expect(view.onSaved).not.toHaveBeenCalled();
    expect(screen.getByTestId("docx-check")).toHaveTextContent(text.check);
  });

  it("uses the newly committed baseline for the next recovery snapshot", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.saveBaseline
      .mockResolvedValueOnce({ baselineId: SAVED_BASELINE, revision: 1 })
      .mockResolvedValueOnce({ baselineId: "baseline-final", revision: 2 });
    await renderReady(harness);

    act(() => harness.setRevision(1));
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(mocks.saveBaseline).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
    expect(screen.queryByTestId("docx-version-details")).not.toBeInTheDocument();

    act(() => harness.setRevision(2));
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(mocks.saveBaseline).toHaveBeenCalledTimes(2));

    expect(mocks.saveRecovery.mock.calls[1]?.[0]).toMatchObject({
      baseBaselineId: SAVED_BASELINE,
      sourceSha256: "d".repeat(64),
    });
    expect(mocks.clearRecovery.mock.calls[1]?.[0]).toMatchObject({
      baseBaselineId: SAVED_BASELINE,
      sourceSha256: "d".repeat(64),
    });
  });

  it("keeps a saved-version check from overlapping the next baseline save", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    let finish!: (value: JournalState) => void;
    mocks.journalRequest.mockImplementation(() => new Promise<JournalState>((resolve) => { finish = resolve; }));
    await renderReady(harness);
    fireEvent.click(screen.getByRole("button", { name: text.check }));
    await waitFor(() => expect(useDocxWorkspaceStore.getState().closingBlocked).toBe(true));
    await waitFor(() => expect(mocks.journalRequest).toHaveBeenCalled());
    act(() => harness.edit("first", "Typing during the saved-version check"));
    expect(screen.getByRole("button", { name: text.save })).toBeDisabled();
    await act(async () => finish({ worlds: [], projects: [] }));
    await waitFor(() => expect(screen.getByRole("button", { name: text.save })).toBeEnabled());
    expect(useDocxWorkspaceStore.getState().closingBlocked).toBe(false);
    expect(mocks.saveBaseline).not.toHaveBeenCalled();
  });

  it("blocks project leave, reload and quit flushing until the working copy is saved or closed", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    await renderReady(harness);
    const leave = { projectId: "app-project", reason: "close" as const, targetProjectId: null };
    expect(await projectLeaveAllowed(leave)).toBe(true);
    act(() => harness.edit("first", "Unsaved typing"));
    let allowed = true;
    await act(async () => { allowed = await projectLeaveAllowed(leave); });
    expect(allowed).toBe(false);
    expect(screen.getByText(text.closeTitle)).toBeInTheDocument();
    const lease = acquireEditorMutationLease("app-project");
    try {
      await expect(lease.flush()).rejects.toThrow(text.closeHelp);
    } finally { lease.release(); }
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("allows another workspace to navigate without prompting or closing this document", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    const { onClose } = await renderReady(harness);
    act(() => harness.edit("first", "Unsaved text"));

    let allowed = false;
    await act(async () => {
      allowed = await projectLeaveAllowed({
        projectId: "other-app-project",
        reason: "switch",
        targetProjectId: "other-document",
      });
    });
    expect(allowed).toBe(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(harness.text("first")).toBe("Unsaved text");
  });

  it("clears the latest recovery snapshot before confirmed discard closes the working copy", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    const recoveryBytes = Uint8Array.from([80, 75, 9, 9]);
    mocks.readRecovery.mockResolvedValue({
      recoveryKey: "b".repeat(64),
      appProjectId: "app-project",
      workbenchProjectId: PROJECT.project_id,
      baseBaselineId: INITIAL_BASELINE,
      sourceSha256: SOURCE.source_sha256,
      revision: 1,
      updatedAt: "2026-11-11T08:30:15.123Z",
      contentSha256: "c".repeat(64),
      bytes: recoveryBytes,
    });
    const view = await renderReady(harness);
    act(() => harness.edit("first", "Unsaved text"));

    await act(async () => {
      await projectLeaveAllowed({ projectId: "app-project", reason: "close", targetProjectId: null });
    });
    fireEvent.click(screen.getByRole("button", { name: text.discard }));

    await waitFor(() => expect(view.onClose).toHaveBeenCalledOnce());
    expect(mocks.readRecovery).toHaveBeenCalledWith({
      appProjectId: "app-project",
      workbenchProjectId: PROJECT.project_id,
      baseBaselineId: INITIAL_BASELINE,
      sourceSha256: SOURCE.source_sha256,
    });
    expect(mocks.clearRecovery).toHaveBeenCalledWith(
      {
        appProjectId: "app-project",
        workbenchProjectId: PROJECT.project_id,
        baseBaselineId: INITIAL_BASELINE,
        sourceSha256: SOURCE.source_sha256,
      },
      recoveryBytes,
    );
  });

  it("keeps unsaved work open when recovery changes during discard and retries", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.readRecovery.mockResolvedValue(recovery);
    mocks.clearRecovery.mockResolvedValueOnce(false);
    const { onClose } = await renderReady(harness);
    act(() => harness.edit("first", "Unsaved text retained after discard failure"));
    await act(async () => {
      expect(await projectLeaveAllowed({
        projectId: "app-project",
        reason: "close",
        targetProjectId: null,
      })).toBe(false);
    });

    fireEvent.click(screen.getByRole("button", { name: text.discard }));
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent(
      "DOCX recovery snapshot changed before it could be discarded.",
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(mocks.clearRecovery).toHaveBeenCalledWith({
      appProjectId: "app-project",
      workbenchProjectId: PROJECT.project_id,
      baseBaselineId: INITIAL_BASELINE,
      sourceSha256: SOURCE.source_sha256,
    }, recovery.bytes);
    expect(mocks.discardRecovery).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: text.discard })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: text.discard }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(mocks.readRecovery).toHaveBeenCalledTimes(2);
    expect(mocks.clearRecovery).toHaveBeenCalledTimes(2);
    expect(harness.text("first")).toBe("Unsaved text retained after discard failure");
  });

  it("blocks discard while an Agent save exports from an already-open close prompt", async () => {
    const harness = sessionHarness([paragraph("first", "Original")]);
    let finishExport!: (value: ArrayBuffer) => void;
    mocks.editorSave.mockImplementationOnce(() => new Promise((resolve) => { finishExport = resolve; }));
    mocks.commitRecovery.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1, sourceSha256: "d".repeat(64) });
    const { onClose } = await renderReady(harness);
    const registration = () => mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    act(() => harness.edit("first", "Unsaved export race text"));
    await act(async () => { await projectLeaveAllowed({ projectId: "app-project", reason: "close", targetProjectId: null }); });
    let save!: Promise<DocxSaveResult>;
    await act(async () => {
      save = registration().save({ expectedRevision: 1 });
    });
    await waitFor(() => expect(mocks.editorSave).toHaveBeenCalledOnce());
    const discard = screen.getByRole("button", { name: text.discard });
    expect(discard).toBeDisabled();
    fireEvent.click(discard);
    expect(onClose).not.toHaveBeenCalled();
    expect(mocks.clearRecovery).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();
    await act(async () => {
      finishExport(new Uint8Array([80, 75, 1, 2]).buffer);
      await save;
    });
    expect(mocks.commitRecovery).toHaveBeenCalledOnce();
    expect(mocks.discardRecovery).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("freezes the task save operation before commit and retains it for a manual retry", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.commitRecovery.mockRejectedValueOnce(new Error("commit reply lost"))
      .mockResolvedValueOnce({ baselineId: SAVED_BASELINE, revision: 1, sourceSha256: "d".repeat(64) });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    act(() => harness.edit("first", "Updated paragraph"));
    const operation: DocxRecoverySaveOperation = { operationId: "task-save-operation", document: {
      sessionId: registration.sessionId, appProjectId: "app-project", workbenchProjectId: PROJECT.project_id,
      baselineId: INITIAL_BASELINE, sourceSha256: SOURCE.source_sha256, sessionRevision: 1, savedRevision: 0,
    } };

    await act(async () => {
      await expect(registration.save({ expectedRevision: 1, operation })).rejects.toThrow("commit reply lost");
    });
    expect(mocks.saveRecovery).toHaveBeenCalledOnce();
    expect(mocks.saveRecovery.mock.calls[0]?.[3]).toMatchObject({ pendingSave: { operation } });
    expect(mocks.saveRecovery.mock.invocationCallOrder[0]).toBeLessThan(mocks.commitRecovery.mock.invocationCallOrder[0]);
    fireEvent.click(screen.getByTestId("docx-save"));
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
    expect(mocks.editorSave).toHaveBeenCalledOnce();
    expect(mocks.prepareSave).toHaveBeenCalledOnce();
    expect(mocks.saveRecovery).toHaveBeenCalledOnce();
    expect(mocks.commitRecovery.mock.calls[1]?.[0]).toEqual(mocks.commitRecovery.mock.calls[0]?.[0]);
  });

  it("resumes checkpointing after discard fails even without another edit", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.readRecovery.mockRejectedValueOnce(new Error("recovery disk unavailable"));
    const view = await renderReady(harness);
    act(() => harness.edit("first", "Unsaved text retained after failure"));
    await act(async () => { await projectLeaveAllowed({ projectId: "app-project", reason: "close", targetProjectId: null }); });
    fireEvent.click(screen.getByRole("button", { name: text.discard }));
    await waitFor(() => expect(mocks.readRecovery).toHaveBeenCalled());
    expect(view.onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(mocks.saveRecovery).toHaveBeenCalledTimes(1), { timeout: 2500 });
    expect(mocks.saveRecovery.mock.calls[0][1]).toBe(1);
    expect(harness.text("first")).toBe("Unsaved text retained after failure");
  });

  it("keeps a committed baseline saved when refreshing the parent panel fails", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
    await renderReady(harness, vi.fn(async () => { throw new Error("panel unavailable"); }));
    act(() => harness.edit("first", "New text"));
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text.refreshFailed));
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved);
    expect(screen.getByRole("button", { name: text.save })).toBeDisabled();
  });

  it("reviews a suggestion from the existing Agent without a second prompt form", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    await renderReady(harness);
    expect(screen.queryByRole("textbox", { name: text.instruction })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: text.generate })).not.toBeInTheDocument();
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    const target = harness.session.captureTarget(harness.session.listParagraphs()[0].handle);
    const controller = new AbortController();
    act(() => registration.onSuggestion({ target, proposed: "Partial suggestion", phase: "streaming", controller }));
    expect(screen.getByTestId("docx-proposed")).toHaveTextContent("Partial suggestion");
    expect(harness.text("first")).toBe("Original paragraph");
    act(() => registration.onSuggestion({ target, proposed: "Suggested replacement", phase: "reviewing", controller }));
    const diff = screen.getByTestId("docx-text-review");
    expect(diff.querySelector("del")).toBeVisible();
    expect(diff.querySelector("ins")).toBeVisible();
    expect(screen.getByRole("button", { name: text.accept })).toBeVisible();
    expect(mocks.applySuggestion).not.toHaveBeenCalled();
  });

  it("withdraws the existing Agent's suggestion when its paragraph changes", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph"), paragraph("second", "Other paragraph")]);
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    const target = harness.session.captureTarget(harness.session.listParagraphs()[0].handle);
    const controller = new AbortController();
    act(() => registration.onSuggestion({ target, proposed: "Suggested replacement", phase: "streaming", controller }));
    act(() => harness.edit("second", "Changed other paragraph"));
    expect(controller.signal.aborted).toBe(false);
    act(() => harness.edit("first", "Changed target paragraph"));
    expect(controller.signal.aborted).toBe(true);
    expect(screen.getByTestId("docx-suggestion")).toHaveTextContent(text.phases.withdrawn);
    expect(screen.queryByRole("button", { name: text.accept })).not.toBeInTheDocument();
  });

  it("recovers when an external operation removes the suggestion target before close", async () => {
    const harness = sessionHarness([
      paragraph("first", "Original paragraph"),
      paragraph("second", "Other paragraph"),
    ]);
    const view = await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    const target = harness.session.captureTarget(
      harness.session.listParagraphs()[0].handle,
    );
    const controller = new AbortController();
    act(() => registration.onSuggestion({
      target,
      proposed: "Suggested replacement",
      phase: "streaming",
      controller,
    }));

    act(() => harness.remove("first"));
    expect(controller.signal.aborted).toBe(true);
    expect(screen.getByRole("alert")).toHaveTextContent("missing paragraph");
    expect(screen.getByTestId("docx-suggestion")).toHaveTextContent(
      text.phases.withdrawn,
    );
    expect(harness.text("first")).toBeNull();
    expect(harness.text("second")).toBe("Other paragraph");
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(
      text.unsaved,
    );

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: text.discard }));
    await waitFor(() => expect(view.onClose).toHaveBeenCalledOnce());
    expect(mocks.applySuggestion).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledOnce();
  });

  it("withdraws an applied Agent suggestion after undo restores the original text", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.applySuggestion.mockImplementation(() => {
      harness.edit("first", "Suggested replacement");
      return { ok: true, revision: harness.revision(), changed: true };
    });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    const target = harness.session.captureTarget(harness.session.listParagraphs()[0].handle);
    act(() => registration.onSuggestion({ target, proposed: "Suggested replacement", phase: "reviewing", controller: new AbortController() }));
    fireEvent.click(screen.getByRole("button", { name: text.accept }));
    expect(screen.getByTestId("docx-suggestion")).toHaveTextContent(text.phases.applied);
    act(() => harness.edit("first", "Original paragraph"));
    expect(screen.getByTestId("docx-suggestion")).toHaveTextContent(text.phases.withdrawn);
  });

  it.each(["Save button", "Agent"] as const)("retries the same pending save via %s and remains dirty when editing during export", async (route) => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    let finishExport!: (value: ArrayBuffer) => void;
    mocks.editorSave.mockReturnValue(
      new Promise((resolve) => {
        finishExport = resolve;
      }),
    );
    mocks.saveBaseline
      .mockRejectedValueOnce(new Error("save response lost"))
      .mockResolvedValueOnce({ baselineId: SAVED_BASELINE, revision: 5 });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    act(() => harness.setRevision(5));
    let save: Promise<DocxSaveResult> | undefined;
    if (route === "Agent") {
      act(() => { save = registration.save({ expectedRevision: 5 }); });
    } else fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(mocks.editorSave).toHaveBeenCalledTimes(1));

    act(() => harness.edit("first", "Edited while export is in flight"));
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(screen.getByTestId("docx-save")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("docx-save")).toHaveTextContent(text.save);
    await act(async () => {
      finishExport(Uint8Array.from([80, 75, 7, 8]).buffer);
      if (save) await expect(save).rejects.toThrow("save response lost");
    });
    await screen.findByRole("alert");

    expect(mocks.prepareSave).toHaveBeenCalledTimes(1);
    expect(mocks.prepareSave.mock.calls[0]?.[1]).toBe(5);
    const fixed = mocks.commitRecovery.mock.calls[0][0];
    if (route === "Agent") {
      await act(async () => {
        await expect(registration.save({ expectedRevision: 6 })).resolves.toMatchObject({
          revision: 5, document: { sessionRevision: 6, savedRevision: 5, dirty: true },
        });
      });
    } else fireEvent.click(screen.getByTestId("docx-save"));
    await waitFor(() =>
      expect(mocks.updateAgentSession).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ savedRevision: 5 })),
    );

    expect(mocks.commitRecovery).toHaveBeenCalledTimes(2);
    expect(mocks.commitRecovery).toHaveBeenLastCalledWith(fixed);
    expect(mocks.editorSave).toHaveBeenCalledTimes(1);
    expect(mocks.prepareSave).toHaveBeenCalledTimes(1);
    expect(mocks.saveBaseline).toHaveBeenCalledTimes(2);
    expect(mocks.saveBaseline.mock.calls[0]?.[0]).toBe(mocks.saveBaseline.mock.calls[1]?.[0]);
    expect(mocks.clearRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.updateAgentSession).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ baselineId: SAVED_BASELINE }));
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved));
  });

  it("checks the exact saved baseline and refuses a mismatched check result", async () => {
    const harness = sessionHarness([paragraph("first", "Original paragraph")]);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
    mocks.journalRequest.mockImplementation(async (path: string) => {
      if (path === "/api/state") {
        return {
          worlds: [],
          projects: [
            {
              ...PROJECT,
              baseline_id: SAVED_BASELINE,
              binding: {
                binding_id: "binding-current",
                baseline_id: SAVED_BASELINE,
                world_version_id: WORLD_VERSION,
              },
            },
          ],
        } satisfies JournalState;
      }
      if (path === "/api/check") {
        return {
          baseline_id: "baseline-stale",
          world_version_id: WORLD_VERSION,
          validity: "CURRENT",
        } satisfies Partial<JournalCheck>;
      }
      throw new Error(`Unexpected request ${path}`);
    });
    await renderReady(harness);
    act(() => harness.setRevision(1));
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() =>
      expect(mocks.updateAgentSession).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ baselineId: SAVED_BASELINE })),
    );

    const check = screen.getByTestId("docx-check");
    await waitFor(() => expect(check).toBeEnabled());
    fireEvent.click(check);

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text.newBaseline));
    expect(mocks.journalRequest.mock.calls.map(([path]) => path)).toEqual([
      "/api/state",
      "/api/check",
    ]);
    expect(screen.queryByText(`${text.checked}: CURRENT`)).not.toBeInTheDocument();
  });
});

function presentTask(harness: ReturnType<typeof sessionHarness>) {
  const [registration] = mocks.registerAgentSession.mock.calls[mocks.registerAgentSession.mock.calls.length - 1];
  const target = harness.session.captureTarget(harness.session.listParagraphs()[0].handle);
  const activity = { id: "proposal-1", origin: { taskId: "task-origin", generation: 4, groupId: null, memberId: null, executionId: null, workIds: [] },
    document: { sessionId: registration.sessionId, appProjectId: "app-project", workbenchProjectId: PROJECT.project_id, baselineId: INITIAL_BASELINE, sourceSha256: SOURCE.source_sha256, sessionRevision: 0, savedRevision: 0 },
    proposalId: null, createdAt: 1,
    event: { type: "runtime", event: { kind: "proposed", target: { targetId: "target-1", paragraphRef: target.paragraph.ref, original: target.original, revision: 0 }, proposed: "Task candidate" } } };
  act(() => registration.onTaskSuggestion(activity, target));
  return activity;
}

function applyTask(harness: ReturnType<typeof sessionHarness>) {
  mocks.applySuggestion.mockImplementation((_target: DocxTarget, proposed: string) => {
    harness.edit("first", proposed);
    return { ok: true, revision: harness.revision(), changed: true };
  });
  const activity = presentTask(harness);
  fireEvent.click(screen.getAllByRole("button", { name: text.accept })[0]);
  return activity;
}

describe("DOCX task receipts", () => {
  it("retries a failed applied receipt without applying again", async () => {
    const harness = sessionHarness([paragraph("first", "Original")]);
    mocks.settleActivity.mockRejectedValueOnce(new Error("Receipt unavailable")).mockResolvedValue({});
    await renderReady(harness);
    applyTask(harness);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text.taskActivity.recordFailed));
    expect(mocks.runInlineCompletion).not.toHaveBeenCalled();
    expect(mocks.applySuggestion).toHaveBeenCalledOnce();
    expect(harness.text("first")).toBe("Task candidate");
    fireEvent.click(screen.getByRole("button", { name: text.taskActivity.retry }));
    await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledTimes(2));
    expect(mocks.settleActivity.mock.calls[1]).toEqual(mocks.settleActivity.mock.calls[0]);
    expect(mocks.settleActivity.mock.calls[0]).toEqual(["app-project", PROJECT.project_id, "proposal-1", expect.objectContaining({ sessionRevision: 1 }), { kind: "applied" }]);
    expect(mocks.applySuggestion).toHaveBeenCalledOnce();
  });
  it("records rejected and stale proposals without mutation", async () => {
    const harness = sessionHarness([paragraph("first", "Original")]);
    await renderReady(harness);
    presentTask(harness);
    fireEvent.click(screen.getByRole("button", { name: text.reject }));
    await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledWith("app-project", PROJECT.project_id, "proposal-1", expect.anything(), { kind: "rejected" }));
    mocks.settleActivity.mockClear();
    presentTask(harness);
    act(() => harness.edit("first", "User edit"));
    await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledWith("app-project", PROJECT.project_id, "proposal-1", expect.anything(), { kind: "withdrawn" }));
    expect(mocks.applySuggestion).not.toHaveBeenCalled();
  });
  it("freezes the task save before commit and retries the same checkpoint after a lost response", async () => {
    const harness = sessionHarness([paragraph("first", "Original")]);
    await renderReady(harness);
    applyTask(harness);
    await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledOnce());
    mocks.commitRecovery.mockRejectedValueOnce(new Error("Save receipt unavailable"));
    let finishExport!: (bytes: ArrayBuffer) => void;
    mocks.editorSave.mockReturnValueOnce(new Promise((resolve) => { finishExport = resolve; }));
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
    const beforeExports = mocks.editorSave.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(mocks.editorSave).toHaveBeenCalledTimes(beforeExports + 1));
    act(() => harness.edit("first", "Edited during export"));
    await act(async () => finishExport(Uint8Array.from([80, 75, 1, 2]).buffer));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Save receipt unavailable"));
    const fixed = mocks.saveRecovery.mock.calls.find((call) => call[3]?.pendingSave);
    expect(fixed?.[1]).toBe(1);
    expect(fixed?.[3]).toMatchObject({ document: { sessionRevision: 1 }, applied: [{ proposalId: "proposal-1", document: { sessionRevision: 1 } }], pendingSave: { requestId: "docx-request-fixed" } });
    expect(mocks.clearRecovery).not.toHaveBeenCalled();
    const writes = mocks.saveRecovery.mock.calls.length;
    const originalCommit = mocks.commitRecovery.mock.calls[0][0];
    fireEvent.click(screen.getByTestId("docx-save"));
    await waitFor(() => expect(mocks.clearRecovery).toHaveBeenCalledOnce());
    expect(mocks.commitRecovery.mock.calls[1][0]).toEqual(originalCommit);
    // The only later checkpoint holds the post-export edit and its withdrawal.
    expect(mocks.saveRecovery.mock.calls.slice(writes).every((call) => !call[3]?.pendingSave)).toBe(true);
    expect(mocks.editorSave.mock.calls.length).toBeLessThanOrEqual(beforeExports + 2);
    await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledWith("app-project", PROJECT.project_id, "proposal-1", expect.objectContaining({ sessionRevision: 2 }), { kind: "withdrawn" }));
    expect(mocks.applySuggestion).toHaveBeenCalledOnce();
  });
  it("does not claim an undone candidate belongs to a later save", async () => {
    const harness = sessionHarness([paragraph("first", "Original")]);
    await renderReady(harness);
    applyTask(harness);
    await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledOnce());
    act(() => harness.edit("first", "Original"));
    await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledTimes(2));
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 2 });
    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(mocks.saveBaseline).toHaveBeenCalledOnce());
    expect(mocks.settleActivity.mock.calls.map((call) => call[4].kind)).toEqual(["applied", "withdrawn"]);
  });
});

it("withdraws an unaccepted task proposal before explicitly closing its working copy", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onClose } = await renderReady(harness);
  presentTask(harness);
  let finishWithdrawal!: (value: object) => void;
  mocks.settleActivity.mockReturnValueOnce(new Promise((resolve) => { finishWithdrawal = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledWith("app-project", PROJECT.project_id, "proposal-1", expect.anything(), { kind: "withdrawn" }));
  await act(async () => finishWithdrawal({}));
  expect(onClose).toHaveBeenCalledOnce();
  expect(mocks.applySuggestion).not.toHaveBeenCalled();
  expect(mocks.readRecovery).not.toHaveBeenCalled();
});

it("withdraws accepted task work before discarding and closing the working copy", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onClose } = await renderReady(harness);
  applyTask(harness);
  await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledOnce());

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  fireEvent.click(screen.getByRole("button", { name: text.discard }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.settleActivity.mock.calls.map((call) => call[4].kind)).toEqual([
    "applied",
    "withdrawn",
  ]);
  expect(mocks.applySuggestion).toHaveBeenCalledOnce();
  expect(harness.text("first")).toBe("Task candidate");
});

function taskRecovery(): DocxRecoverySnapshot {
  const document = { sessionId: "previous-session", appProjectId: "app-project", workbenchProjectId: PROJECT.project_id,
    baselineId: INITIAL_BASELINE, sourceSha256: SOURCE.source_sha256, sessionRevision: 9, savedRevision: 0 };
  return { appProjectId: "app-project", workbenchProjectId: PROJECT.project_id, baseBaselineId: INITIAL_BASELINE,
    sourceSha256: SOURCE.source_sha256, recoveryKey: "b".repeat(64), contentSha256: "c".repeat(64), revision: 9,
    updatedAt: "2026-11-13T02:00:00.000Z", bytes: Uint8Array.from([80, 75, 9, 9]),
    taskState: { document, applied: [{ proposalId: "proposal-recovered", document }], receipts: [] } };
}
function mockResume(snapshot: DocxRecoverySnapshot) {
  mocks.resumeRecovery.mockImplementation(async (_snapshot, document) => [{
    id: "recovered-edge", origin: { taskId: "old-task", generation: 2, groupId: "group", memberId: "member", executionId: "execution", workIds: ["work"] },
    proposalId: "proposal-recovered", document, createdAt: 1,
    event: { type: "outcome", outcome: { kind: "recovered", recoveryKey: snapshot.recoveryKey, contentSha256: snapshot.contentSha256, fromDocument: snapshot.taskState?.document } },
  }]);
}
it("resumes task provenance without reapplying a target and saves unchanged recovery bytes exactly", async () => {
  const snapshot = taskRecovery();
  mockResume(snapshot);
  const harness = sessionHarness([paragraph("first", "Recovered task text")]);
  await renderReady(harness, undefined, true, { recovery: snapshot });
  await screen.findByTestId("docx-recovered-source");
  expect(mocks.applySuggestion).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: text.accept })).not.toBeInTheDocument();
  expect(mocks.resumeRecovery).toHaveBeenCalledWith(snapshot, expect.objectContaining({ sessionRevision: 0, savedRevision: -1 }));
  fireEvent.click(screen.getByRole("button", { name: text.save }));
  await waitFor(() => expect(mocks.commitRecovery).toHaveBeenCalledOnce());
  expect(mocks.editorSave).not.toHaveBeenCalled();
  const write = mocks.saveRecovery.mock.calls.find((call) => call[3]?.pendingSave);
  expect(new Uint8Array(write?.[2])).toEqual(snapshot.bytes);
  expect(write?.[3]).toMatchObject({ document: { sessionRevision: 0, savedRevision: -1 }, applied: [{ proposalId: "proposal-recovered", document: { sessionRevision: 0 } }] });
});

it("withdraws recovered save attribution on first edit and never reacquires it from equal text", async () => {
  const snapshot = taskRecovery();
  mockResume(snapshot);
  const harness = sessionHarness([paragraph("first", "Recovered task text")]);
  await renderReady(harness, undefined, true, { recovery: snapshot });
  await screen.findByTestId("docx-recovered-source");
  act(() => harness.edit("first", "Manual text"));
  await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledWith("app-project", PROJECT.project_id, "proposal-recovered", expect.objectContaining({ sessionRevision: 1 }), { kind: "withdrawn" }));
  act(() => harness.edit("first", "Recovered task text"));
  mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 2 });
  fireEvent.click(screen.getByRole("button", { name: text.save }));
  await waitFor(() => expect(mocks.commitRecovery).toHaveBeenCalledOnce());
  const write = mocks.saveRecovery.mock.calls.find((call) => call[3]?.pendingSave);
  expect(write?.[3].applied).toEqual([]);
  expect(mocks.applySuggestion).not.toHaveBeenCalled();
  expect(screen.getByTestId("docx-recovered-source")).toHaveTextContent("old-task");
});

it("keeps a failed resume checkpoint intact and allows retry without applying anything", async () => {
  const snapshot = taskRecovery();
  mockResume(snapshot);
  mocks.resumeRecovery.mockRejectedValueOnce(new Error("Recovery unavailable"));
  const harness = sessionHarness([paragraph("first", "Recovered task text")]);
  await renderReady(harness, undefined, true, { recovery: snapshot });
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Recovery unavailable"));
  expect(screen.getByRole("button", { name: text.save })).toBeDisabled();
  expect(mocks.saveRecovery).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: text.recovery.restore }));
  await screen.findByTestId("docx-recovered-source");
  expect(mocks.resumeRecovery).toHaveBeenCalledTimes(2);
  expect(mocks.applySuggestion).not.toHaveBeenCalled();
});

it("waits for the accepted bytes and source checkpoint before sending Applied", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  let finishCheckpoint!: () => void;
  mocks.saveRecovery.mockImplementationOnce(() => new Promise<void>((resolve) => { finishCheckpoint = resolve; }));
  await renderReady(harness);
  applyTask(harness);
  await waitFor(() => expect(mocks.saveRecovery).toHaveBeenCalledOnce());
  expect(mocks.settleActivity).not.toHaveBeenCalled();
  expect(mocks.saveRecovery.mock.calls[0][3]).toMatchObject({
    document: { sessionRevision: 1 }, applied: [{ proposalId: "proposal-1", document: { sessionRevision: 1 } }],
    receipts: [{ proposalId: "proposal-1", outcome: { kind: "applied" } }],
  });
  await act(async () => finishCheckpoint());
  await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledOnce());
});

it("retries a committed resume with the original document after editing and withdraws its attribution", async () => {
  const snapshot = taskRecovery();
  mockResume(snapshot);
  mocks.resumeRecovery.mockRejectedValueOnce(new Error("Resume response lost"));
  const harness = sessionHarness([paragraph("first", "Recovered task text")]);
  await renderReady(harness, undefined, true, { recovery: snapshot });
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Resume response lost"));
  act(() => harness.edit("first", "Later user edit"));
  fireEvent.click(screen.getByRole("button", { name: text.recovery.restore }));
  await screen.findByTestId("docx-recovered-source");
  expect(mocks.resumeRecovery.mock.calls[1]).toEqual(mocks.resumeRecovery.mock.calls[0]);
  expect(mocks.resumeRecovery.mock.calls[1][1]).toMatchObject({ sessionRevision: 0 });
  await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledWith("app-project", PROJECT.project_id,
    "proposal-recovered", expect.objectContaining({ sessionRevision: 1 }), { kind: "withdrawn" }));
  mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
  fireEvent.click(screen.getByRole("button", { name: text.save }));
  await waitFor(() => expect(mocks.commitRecovery).toHaveBeenCalledOnce());
  expect(mocks.saveRecovery.mock.calls.find((call) => call[3]?.pendingSave)?.[3].applied).toEqual([]);
  expect(mocks.applySuggestion).not.toHaveBeenCalled();
});

it("blocks discard of an unconfirmed fixed save and retries only by explicit save", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onClose } = await renderReady(harness);
  applyTask(harness);
  await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledOnce());
  mocks.commitRecovery.mockRejectedValueOnce(new Error("Saved but task receipt failed"));
  fireEvent.click(screen.getByRole("button", { name: text.save }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Saved but task receipt failed"));
  const fixed = mocks.commitRecovery.mock.calls[0][0];
  const writes = mocks.saveRecovery.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.getByText(text.pendingSaveCloseHelp)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: text.discard })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: text.download })).not.toBeInTheDocument();
  expect(mocks.commitRecovery).toHaveBeenCalledOnce();
  expect(mocks.clearRecovery).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(mocks.settleActivity.mock.calls.map((call) => call[4].kind)).toEqual(["applied"]);
  fireEvent.click(screen.getByRole("button", { name: text.keepEditing }));
  mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
  fireEvent.click(screen.getByTestId("docx-save"));
  await waitFor(() => expect(mocks.clearRecovery).toHaveBeenCalledOnce());
  expect(mocks.commitRecovery.mock.calls[1][0]).toEqual(fixed);
  expect(mocks.saveRecovery).toHaveBeenCalledTimes(writes);
  expect(mocks.prepareSave).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledOnce();
});

it("recovers a fixed checkpoint written before its native receipt phase failed", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Saved bytes"));
  const metadata = { ...taskRecovery(), taskState: undefined };
  mocks.saveRecovery.mockImplementationOnce(async (_identity, revision, bytes, taskState) => {
    mocks.readRecovery.mockResolvedValue({ ...metadata, revision, bytes: new Uint8Array(bytes), taskState, contentSha256: "d".repeat(64) });
    throw new Error("Checkpoint receipt failed");
  });
  fireEvent.click(screen.getByRole("button", { name: text.save }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Checkpoint receipt failed"));
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
  expect(mocks.clearRecovery).not.toHaveBeenCalled();
  mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
  fireEvent.click(screen.getByTestId("docx-save"));
  await waitFor(() => expect(mocks.clearRecovery).toHaveBeenCalledOnce());
  expect(mocks.saveRecovery).toHaveBeenCalledOnce();
  expect(mocks.prepareSave).toHaveBeenCalledOnce();
  expect(mocks.commitRecovery).toHaveBeenCalledOnce();
});

it.each(["BASELINE_CONFLICT", "REJECTED", "IDEMPOTENCY_CONFLICT"])("keeps a refused %s save unsaved and allows explicit discard without a new request", async (refusal) => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onClose, onSaved } = await renderReady(harness);
  applyTask(harness);
  await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledOnce());
  const updates = mocks.updateAgentSession.mock.calls.length;
  mocks.commitRecovery.mockResolvedValueOnce({ refusal });
  fireEvent.click(screen.getByRole("button", { name: text.save }));
  const refusalMessage = refusal === "BASELINE_CONFLICT" ? text.recovery.conflict : text.recovery.saveRefused;
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(refusalMessage));
  const fixed = mocks.commitRecovery.mock.calls[0][0];
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  fireEvent.click(screen.getByRole("button", { name: text.download }));
  await waitFor(() => expect(mocks.downloadCopy).toHaveBeenCalledOnce());
  expect(screen.getByRole("alert")).toHaveTextContent(refusalMessage);
  expect(screen.getByTestId("docx-save")).toBeDisabled();
  expect(mocks.updateAgentSession).toHaveBeenCalledTimes(updates);
  expect(onSaved).not.toHaveBeenCalled();
  expect(mocks.clearRecovery).not.toHaveBeenCalled();
  expect(mocks.discardRecovery).not.toHaveBeenCalled();
  act(() => harness.edit("first", "Later user edit"));
  fireEvent.click(screen.getByTestId("docx-save"));
  expect(mocks.prepareSave).toHaveBeenCalledOnce();
  expect(mocks.commitRecovery).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.getByRole("button", { name: text.discard })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: text.discard }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.discardRecovery).toHaveBeenCalledExactlyOnceWith(fixed);
  expect(mocks.prepareSave).toHaveBeenCalledOnce();
  expect(mocks.commitRecovery).toHaveBeenCalledOnce();
  expect(mocks.settleActivity.mock.calls.map((call) => call[4].kind)).not.toContain("saved");
});

it("clears a clean rejection checkpoint by its exact hash before closing", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const { onClose } = await renderReady(harness);
  presentTask(harness);
  let finishCleanup!: (cleared: boolean) => void;
  mocks.discardRecovery.mockReturnValueOnce(new Promise<boolean>((resolve) => { finishCleanup = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: text.reject }));
  await waitFor(() => expect(mocks.discardRecovery).toHaveBeenCalledOnce());
  const stored = await mocks.saveRecovery.mock.results[0].value;
  expect(mocks.discardRecovery).toHaveBeenCalledWith(stored);
  expect(stored).toMatchObject({ recoveryKey: "b".repeat(64), contentSha256: "c".repeat(64) });
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).not.toHaveBeenCalled();
  await act(async () => finishCleanup(true));
  await waitFor(() => expect(screen.queryByRole("button", { name: text.taskActivity.retry })).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(harness.text("first")).toBe("Original");
  expect(mocks.applySuggestion).not.toHaveBeenCalled();
});

it("retires acknowledged save and check checkpoints before the next task edit", async () => {
  mocks.saveRecovery.mockImplementation(async (identity, revision, _bytes, taskState) => ({
    ...identity, revision, taskState, recoveryKey: "b".repeat(64),
    contentSha256: "c".repeat(64), updatedAt: "2026-11-14T00:00:00Z",
  }));
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const registration = () => mocks.registerAgentSession.mock.calls.at(-1)?.[0];
  act(() => harness.edit("first", "First edit"));
  mocks.saveBaseline.mockResolvedValueOnce({ baselineId: SAVED_BASELINE, revision: 1 });
  let saved!: DocxSaveResult;
  await act(async () => { saved = await registration().save({ expectedRevision: 1 }); });
  const document = {
    sessionId: registration().sessionId, appProjectId: "app-project", workbenchProjectId: PROJECT.project_id,
    baselineId: saved.baselineId, sourceSha256: saved.sourceSha256, sessionRevision: 1, savedRevision: 1,
  };
  await act(async () => registration().onTaskOperation({
    operationId: "first-save", document, result: { operation: "save", ok: true, document, result: saved },
  }));
  expect(mocks.discardRecovery).not.toHaveBeenCalled();
  await act(async () => registration().onTaskOperationRecorded("first-save"));
  expect(mocks.discardRecovery).toHaveBeenCalledOnce();
  await act(async () => registration().onTaskOperation({
    operationId: "first-check", document,
    result: { operation: "check", ok: true, document, result: { template: WORLD_VERSION, check: { check_id: "first-check" } } },
  }));
  await act(async () => registration().onTaskOperationRecorded("first-check"));
  expect(mocks.discardRecovery).toHaveBeenCalledTimes(2);
  act(() => harness.edit("first", "Second edit"));
  const edited = { ...document, sessionRevision: 2 };
  await act(async () => registration().onTaskOperation({
    operationId: "second-format", document: edited,
    result: { operation: "format", ok: true, document: edited, result: { ok: true, changed: true, revision: 2 } },
  }));
  expect(mocks.saveRecovery.mock.calls.at(-1)?.[3].operations.map((operation: { operationId: string }) => operation.operationId))
    .toEqual(["second-format"]);
  act(() => harness.edit("first", "Third edit"));
  const rangeEdited = { ...document, sessionRevision: 3 };
  await act(async () => registration().onTaskOperation({
    operationId: "third-range", document: rangeEdited,
    result: {
      operation: "replace_range", ok: true, document: rangeEdited,
      result: { ok: true, changed: true, revision: 3 },
    },
  }));
  expect(mocks.saveRecovery.mock.calls.at(-1)?.[3].operations.map(
    (operation: { operationId: string }) => operation.operationId,
  )).toEqual(["second-format", "third-range"]);
});

it.each([false, true])("cleans a native-recorded format result with no changed bytes (ok=%s)", async (ok) => {
  mocks.saveRecovery.mockImplementation(async (identity, revision, _bytes, taskState) => ({
    ...identity, revision, taskState, recoveryKey: "b".repeat(64),
    contentSha256: "c".repeat(64), updatedAt: "2026-11-14T00:00:00Z",
  }));
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
  const document = {
    sessionId: registration.sessionId, appProjectId: "app-project", workbenchProjectId: PROJECT.project_id,
    baselineId: INITIAL_BASELINE, sourceSha256: SOURCE.source_sha256, sessionRevision: 0, savedRevision: 0,
  };
  await act(async () => registration.onTaskOperation({ operationId: "no-change", document,
    result: { operation: "format", ok, document, result: { ok, changed: false, revision: 0 } },
  }));
  expect(mocks.discardRecovery).not.toHaveBeenCalled();
  await act(async () => registration.onTaskOperationRecorded("no-change"));
  expect(mocks.discardRecovery).toHaveBeenCalledOnce();
});

it("retains a clean rejection checkpoint until its failed receipt can be recorded", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  mocks.settleActivity.mockRejectedValueOnce(new Error("Receipt offline"));
  const { onClose } = await renderReady(harness);
  presentTask(harness);
  fireEvent.click(screen.getByRole("button", { name: text.reject }));
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(text.taskActivity.recordFailed));
  expect(mocks.saveRecovery).toHaveBeenCalledOnce();
  expect(mocks.discardRecovery).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: text.taskActivity.retry }));
  await waitFor(() => expect(mocks.discardRecovery).toHaveBeenCalledOnce());
  expect(mocks.settleActivity.mock.calls[1]).toEqual(mocks.settleActivity.mock.calls[0]);
});

it("does not clear recovery when the user edits while a clean rejection receipt is pending", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  let finishReceipt!: () => void;
  mocks.settleActivity.mockReturnValueOnce(new Promise<void>((resolve) => { finishReceipt = resolve; }));
  await renderReady(harness);
  presentTask(harness);
  fireEvent.click(screen.getByRole("button", { name: text.reject }));
  await waitFor(() => expect(mocks.settleActivity).toHaveBeenCalledOnce());
  act(() => harness.edit("first", "Later user edit"));
  await act(async () => finishReceipt());
  await waitFor(() => expect(screen.queryByRole("button", { name: text.taskActivity.retry })).not.toBeInTheDocument());
  expect(mocks.discardRecovery).not.toHaveBeenCalled();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  await waitFor(() => expect(mocks.saveRecovery).toHaveBeenCalledTimes(2), { timeout: 2500 });
  expect(mocks.saveRecovery.mock.calls[1][3]).toMatchObject({ document: { sessionRevision: 1 }, applied: [] });
  expect(mocks.discardRecovery).not.toHaveBeenCalled();
});

it("shows a recovery-list failure in the host and lets the user close without opening the editor", async () => {
  mocks.listRecovery.mockRejectedValueOnce(new Error("Recovery storage is unavailable"));
  useDocxWorkspaceStore.getState().open({ appProjectId: "app-project", project: PROJECT, world: WORLD, onSaved: vi.fn() });
  render(<DocxWorkspaceHost />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Recovery storage is unavailable");
  expect(mocks.loadSource).not.toHaveBeenCalled();
  expect(mocks.createSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: en.workspace.closeDocument }));
  expect(useDocxWorkspaceStore.getState().request).toBeNull();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("annotates the opening version's exact bytes after saving a newer working baseline", async () => {
  const harness = sessionHarness([paragraph("first", "Original text")]);
  mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
  await renderReady(harness);
  act(() => harness.edit("first", "New working text"));
  fireEvent.click(screen.getByRole("button", { name: text.save }));
  await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
  await chooseMaterialView(enEditor.materials.docxOriginal);
  const exportsBefore = mocks.editorSave.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: enEditor.materials.annotateWhole }));
  await waitFor(() => expect(useMaterialAnnotationsStore.getState().document).not.toBeNull());
  const annotated = useMaterialAnnotationsStore.getState();
  expect(annotated.document).toMatchObject({ projectId: "app-project", documentId: `docx:${PROJECT.project_id}`, title: SOURCE.filename, kind: "docx" });
  expect(annotated.document?.source).toMatchObject({ bytes: SOURCE.bytes });
  expect(annotated.anchor).toEqual({ kind: "whole" });
  expect(annotated.options.beforeStartTask).toBeUndefined();
  expect(mocks.editorSave).toHaveBeenCalledTimes(exportsBefore);
  expect(mocks.bindTask).not.toHaveBeenCalled();
});

it("binds a working-material request to the captured revision and rejects the binding after another edit", async () => {
  const harness = sessionHarness([paragraph("first", "Selected text")]);
  await renderReady(harness);
  mocks.editor.editorSnapshot = { ...mocks.editor.editorSnapshot,
    selection: { from: { paraId: "para-first" }, to: { paraId: "para-first" } }, selectionCollapsed: false };
  mocks.editor.query.mockReturnValue("Selected text");
  act(() => mocks.editorListeners.get("selectionChange")?.(mocks.editor.editorSnapshot));
  fireEvent.click(screen.getByRole("button", { name: enEditor.materials.annotateSelection }));
  await waitFor(() => expect(useMaterialAnnotationsStore.getState().options.beforeStartTask).toBeTypeOf("function"));
  const annotations = useMaterialAnnotationsStore.getState();
  expect(annotations.anchor).toEqual({ kind: "object", id: "para-first", label: "Selected text" });
  expect(annotations.document?.source).toMatchObject({ bytes: SOURCE.bytes });
  expect(mocks.bindTask).not.toHaveBeenCalled();
  const bind = annotations.options.beforeStartTask;
  if (!bind) throw new Error("Working material did not expose its task binding");
  await bind("task-annotation");
  const sessionId = mocks.registerAgentSession.mock.calls[0][0].sessionId;
  expect(mocks.bindTask).toHaveBeenCalledWith("app-project", "task-annotation", sessionId, 0, {
    sessionId, appProjectId: "app-project", workbenchProjectId: PROJECT.project_id,
    baselineId: INITIAL_BASELINE, sourceSha256: SOURCE.source_sha256, sessionRevision: 0, savedRevision: 0,
  });
  act(() => harness.edit("first", "Changed after capture"));
  await expect(bind("later-task")).rejects.toThrow(enEditor.materials.captureChanged);
  expect(mocks.bindTask).toHaveBeenCalledOnce();
});

it("reports an unready annotation export and allows capturing the material again", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Unsaved annotation"));
  mocks.editorSave.mockRejectedValueOnce(new Error(text.notReady));
  const annotate = screen.getByRole("button", { name: enEditor.materials.annotateWhole });
  fireEvent.click(annotate);
  expect(await screen.findByRole("alert")).toHaveTextContent(text.notReady);
  expect(useMaterialAnnotationsStore.getState().document).toBeNull();
  await waitFor(() => expect(annotate).toBeEnabled());
  fireEvent.click(annotate);
  await waitFor(() => expect(useMaterialAnnotationsStore.getState().document).not.toBeNull());
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(mocks.editorSave).toHaveBeenCalledTimes(2);
});

it("keeps the working copy dirty when a download export is unready and permits a later download", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Unsaved download"));
  mocks.editorSave.mockRejectedValueOnce(new Error(text.notReady));
  await selectDocxExport(text.export.currentDocx);
  expect(await screen.findByRole("alert")).toHaveTextContent(text.notReady);
  expect(mocks.downloadCopy).not.toHaveBeenCalled();
  await selectDocxExport(text.export.currentDocx);
  await waitFor(() => expect(mocks.downloadCopy).toHaveBeenCalledWith(new Uint8Array([80, 75, 5, 6]), SOURCE.filename));
  expect(mocks.saveBaseline).not.toHaveBeenCalled();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  expect(harness.text("first")).toBe("Unsaved download");
});

it("clears a failed download and retries without saving the working copy", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  act(() => harness.edit("first", "Unsaved download retry"));
  mocks.downloadCopy.mockRejectedValueOnce(new Error("disk unavailable"));
  await selectDocxExport(text.export.currentDocx);
  expect(await screen.findByRole("alert")).toHaveTextContent(text.export.failed);
  expect(mocks.downloadCopy).toHaveBeenCalledExactlyOnceWith(
    new Uint8Array([80, 75, 5, 6]),
    SOURCE.filename,
  );
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);

  await selectDocxExport(text.export.currentDocx);
  await waitFor(() => expect(mocks.downloadCopy).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(mocks.downloadCopy.mock.calls[1]).toEqual(mocks.downloadCopy.mock.calls[0]);
  expect(mocks.saveBaseline).not.toHaveBeenCalled();
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  expect(harness.text("first")).toBe("Unsaved download retry");
});

it("keeps a committed document saved when recovery cleanup fails and does not offer another baseline commit", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
  mocks.clearRecovery.mockResolvedValueOnce(false);
  const view = await renderReady(harness);
  act(() => harness.edit("first", "Saved text"));
  fireEvent.click(screen.getByRole("button", { name: text.save }));
  expect(await screen.findByRole("alert")).toHaveTextContent(text.recovery.clearFailed);
  await waitFor(() => expect(view.onSaved).toHaveBeenCalledOnce());
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved);
  expect(screen.getByRole("button", { name: text.save })).toBeDisabled();
  expect(mocks.commitRecovery).toHaveBeenCalledOnce();
});

const TEMPLATE_WORLD: JournalWorld = { ...WORLD, template: {
  source_id: "template-original", normalized_source_id: "template-normalized", snapshot_source_id: "template-format",
  original_sha256: "1".repeat(64), source_sha256: "2".repeat(64), provenance: null,
} };

it("cancels a running candidate without saving a review or losing the edited Word copy", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  mocks.journalRequest.mockResolvedValue({ projects: [PROJECT], worlds: [] });
  const draftBytes = Uint8Array.from([80, 75, 5, 6]);
  mocks.editorSave.mockResolvedValue(draftBytes.buffer);
  mocks.prepareFormatCandidate.mockImplementationOnce(({ signal }: { signal: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  );
  await renderReady(harness, undefined, true, { world: TEMPLATE_WORLD });
  const begin = screen.getByTestId("docx-start-format-candidate");
  await waitFor(() => expect(begin).toBeEnabled());
  act(() => harness.edit("first", "Edited Word copy"));
  fireEvent.click(begin);
  await waitFor(() => expect(mocks.prepareFormatCandidate).toHaveBeenCalledOnce());
  const request = mocks.prepareFormatCandidate.mock.calls[0][0];
  expect(request).toMatchObject({
    worldVersionId: WORLD_VERSION,
    execution: expect.any(Object),
    captured: { baseline_id: INITIAL_BASELINE, bytes: draftBytes },
  });

  const registration = mocks.registerAgentSession.mock.calls[0][0];
  await expect(registration.prepareFormatCandidate({})).rejects.toThrow(text.formatCandidate.running);
  fireEvent.click(screen.getByRole("button", { name: text.formatCandidate.stop }));
  await waitFor(() => expect(screen.queryByTestId("docx-format-candidate")).not.toBeInTheDocument());

  expect(request.signal.aborted).toBe(true);
  expect(begin).toBeEnabled();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  expect(harness.text("first")).toBe("Edited Word copy");
  expect(mocks.saveCandidateReview).not.toHaveBeenCalled();
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
});

describe("Word template refresh", () => {
  const refreshedWorld = { ...TEMPLATE_WORLD, version_id: "world-refreshed", version_ordinal: 2 };
  const snapshot = {
    baseline_id: INITIAL_BASELINE, source_sha256: SOURCE.source_sha256,
    snapshot_artifact_version_id: "snapshot-for-current-draft", method_version: "docx-core-format-snapshot-1.4.0",
  };
  const binding = { binding_id: "binding-before-refresh", baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION };
  const readyCheck: JournalCheck = {
    check_id: "refreshed-template-check", project_id: PROJECT.project_id, baseline_id: INITIAL_BASELINE,
    world_version_id: refreshedWorld.version_id, world: refreshedWorld, created_at: WORLD.created_at, validity: "CURRENT",
    stale_reasons: [], update_available: false,
    summary: { compliant: 0, violation: 0, observed_match: 1, observed_difference: 0, not_checked: 0, cannot_determine: 0 },
    rule_results: [], dispositions: [], coverage_gaps: [], limitations: [],
  };
  let retained: JournalProject;
  const prepared = () => ({ world: refreshedWorld, binding: retained.binding, refreshed: true, snapshot_reference: snapshot });
  let finishCheck: (() => Promise<JournalCheck>) | undefined;

  function commitCheck() {
    retained = { ...retained, latest_check: readyCheck, binding: {
      ...binding, binding_id: "binding-after-refresh", world_version_id: refreshedWorld.version_id,
    } };
    return readyCheck;
  }

  async function openWorkspace() {
    const harness = sessionHarness([paragraph("first", "Original")]);
    mocks.createSession.mockReturnValue(harness.session);
    const onSaved = vi.fn(async () => {});
    useDocxWorkspaceStore.getState().open({ appProjectId: "app-project", project: retained, world: TEMPLATE_WORLD, onSaved });
    render(<QueryClientProvider client={new QueryClient()}><DocxWorkspaceHost /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId("docx-template-status")).toHaveAttribute("data-status", "pending_refresh"));
    await waitFor(() => expect(screen.getByTestId("docx-start-format-candidate")).toBeEnabled());
    return { onSaved, harness };
  }

  beforeEach(() => {
    retained = PROJECT;
    finishCheck = undefined;
    mocks.journalRequest.mockImplementation(async (path) => {
      if (path === "/api/template-prepare") return prepared();
      if (path === "/api/template-check") return finishCheck ? finishCheck() : commitCheck();
      if (path === "/api/state") return { projects: [retained], worlds: [
        { ...TEMPLATE_WORLD, template_preparation: { state: "pending_refresh" } },
        { ...refreshedWorld, template_preparation: { state: "ready" } },
      ] };
      throw new Error(`Unexpected request ${path}`);
    });
  });

  it("checks an unbound draft with the refreshed template, selects it, and reuses the result", async () => {
    const { onSaved } = await openWorkspace();
    const check = screen.getByRole("button", { name: text.check });
    fireEvent.click(check);

    expect(await screen.findByTestId("docx-check-results")).toHaveAttribute("data-state", "current");
    expect(useDocxWorkspaceStore.getState().context?.world).toEqual(refreshedWorld);
    expect(mocks.journalRequest).toHaveBeenCalledWith("/api/template-prepare", {
      project_id: PROJECT.project_id, expected_baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION,
      surface: "user", include_snapshot_reference: true,
    });
    expect(mocks.journalRequest).toHaveBeenCalledWith("/api/template-check", expect.objectContaining({
      expected_baseline_id: INITIAL_BASELINE, world_version_id: refreshedWorld.version_id,
      expected_binding_id: null, snapshot_reference: snapshot,
    }));
    expect(mocks.journalRequest).not.toHaveBeenCalledWith("/api/bind", expect.anything());
    expect(onSaved).toHaveBeenCalledOnce();

    await act(async () => fireEvent.click(check));
    expect(mocks.journalRequest.mock.calls.filter(([path]) => path === "/api/template-check")).toHaveLength(1);
    expect(check).toHaveAttribute("data-check-state", "current");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([false, true])("offers the exact refreshed template without pre-binding it (binding changed: %s)", async (bindingChanged) => {
    retained = { ...PROJECT, binding };
    const { onSaved } = await openWorkspace();
    fireEvent.click(screen.getByRole("button", { name: text.check }));
    const confirm = await screen.findByRole("button", { name: text.checkWithUpdatedTemplate });
    expect(onSaved).not.toHaveBeenCalled();
    expect(useDocxWorkspaceStore.getState().context?.world).toEqual(TEMPLATE_WORLD);
    expect(mocks.journalRequest).not.toHaveBeenCalledWith("/api/template-check", expect.anything());

    if (bindingChanged) retained = { ...retained, binding: { ...binding, binding_id: "changed-by-another-check" } };
    fireEvent.click(confirm);
    if (bindingChanged) {
      expect(await screen.findByRole("alert")).toHaveTextContent(text.checkTemplateChanged);
      expect(mocks.journalRequest).not.toHaveBeenCalledWith("/api/template-check", expect.anything());
      expect(useDocxWorkspaceStore.getState().context?.world).toEqual(TEMPLATE_WORLD);
    } else {
      expect(await screen.findByTestId("docx-check-results")).toHaveAttribute("data-state", "current");
      const request = mocks.journalRequest.mock.calls.find(([path]) => path === "/api/template-check");
      expect(request?.[1]).toMatchObject({
        expected_baseline_id: INITIAL_BASELINE, expected_binding_id: binding.binding_id,
        world_version_id: refreshedWorld.version_id, snapshot_reference: snapshot,
      });
      expect(useDocxWorkspaceStore.getState().context?.world).toEqual(refreshedWorld);
    }
    expect(mocks.journalRequest).not.toHaveBeenCalledWith("/api/bind", expect.anything());
  });

  it.each(["draft", "template"] as const)("does not check when the %s changes during template preparation", async (change) => {
    const { harness, onSaved } = await openWorkspace();
    let resolvePreparation!: (result: ReturnType<typeof prepared>) => void;
    const pending = new Promise<ReturnType<typeof prepared>>((resolve) => { resolvePreparation = resolve; });
    const request = mocks.journalRequest.getMockImplementation();
    mocks.journalRequest.mockImplementation((path, payload) => path === "/api/template-prepare" ? pending : request?.(path, payload));
    fireEvent.click(screen.getByRole("button", { name: text.check }));
    await waitFor(() => expect(mocks.journalRequest).toHaveBeenCalledWith("/api/template-prepare", expect.anything()));

    act(() => {
      if (change === "draft") harness.edit("first", "Changed while preparing the template");
      else useDocxWorkspaceStore.getState().updateContext({ world: { ...WORLD, version_id: "user-selection" }, onSaved });
    });
    await act(async () => resolvePreparation(prepared()));

    expect(screen.getByRole("alert")).toHaveTextContent(change === "draft" ? text.checkDraftChanged : text.checkTemplateChanged);
    expect(mocks.journalRequest).not.toHaveBeenCalledWith("/api/template-check", expect.anything());
    expect(screen.queryByRole("button", { name: text.checkWithUpdatedTemplate })).not.toBeInTheDocument();
  });

  it("keeps a newer selection when a refreshed template check has already started", async () => {
    const { onSaved } = await openWorkspace();
    let resolveCheck!: (result: JournalCheck) => void;
    finishCheck = () => new Promise<JournalCheck>((resolve) => { resolveCheck = resolve; });
    fireEvent.click(screen.getByRole("button", { name: text.check }));
    await waitFor(() => expect(resolveCheck).toBeTypeOf("function"));

    act(() => useDocxWorkspaceStore.getState().updateContext({ world: { ...WORLD, version_id: "user-selection" }, onSaved }));
    await act(async () => resolveCheck(commitCheck()));

    expect(onSaved).toHaveBeenCalledOnce();
    expect(useDocxWorkspaceStore.getState().context?.world?.version_id).toBe("user-selection");
    expect(screen.getByTestId("docx-check")).not.toHaveAttribute("data-check-state", "current");
    expect(screen.queryByTestId("docx-check-results")).not.toBeInTheDocument();
  });

  it("uses the newly selected version for a candidate after an explicit refresh", async () => {
    await openWorkspace();
    await selectDocxAction(text.formatCandidate.refreshTemplate);
    await waitFor(() => expect(screen.getByTestId("docx-template-status")).toHaveAttribute("data-status", "ready"));
    mocks.prepareFormatCandidate.mockRejectedValueOnce(new Error("End at candidate launch"));
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    await act(async () => { await expect(registration.prepareFormatCandidate({})).rejects.toThrow("End at candidate launch"); });
    expect(mocks.prepareFormatCandidate).toHaveBeenCalledWith(expect.objectContaining({ worldVersionId: refreshedWorld.version_id }));
    expect(mocks.templateCheck).not.toHaveBeenCalled();
  });

  it("does not replace a newer selection when an earlier refresh completes", async () => {
    const { onSaved } = await openWorkspace();
    let completeRefresh!: (value: ReturnType<typeof prepared>) => void;
    const pending = new Promise<ReturnType<typeof prepared>>((resolve) => { completeRefresh = resolve; });
    mocks.journalRequest.mockImplementationOnce(() => pending);
    await selectDocxAction(text.formatCandidate.refreshTemplate);
    act(() => useDocxWorkspaceStore.getState().updateContext({ world: { ...WORLD, version_id: "user-selection" }, onSaved }));
    await act(async () => { completeRefresh(prepared()); });
    expect(useDocxWorkspaceStore.getState().context?.world?.version_id).toBe("user-selection");
  });
});

it.each(["pending_review", "unchanged", "conflict"])("returns the exact candidate receipt when the result is %s", async (status) => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const changes = status === "unchanged" ? [] : [{ id: "one-format-change", paraId: "para-first",
    role: "body", property: "run.fontSizePt", group: { category: "body", action: "size" } }];
  mocks.prepareFormatCandidate.mockResolvedValueOnce({
    world: TEMPLATE_WORLD, binding: null, bytes: SOURCE.bytes, refreshed: false,
    inputBaselineId: "candidate-input", inputSourceSha256: SOURCE.source_sha256,
    candidateCheck: { check_id: "exact-candidate-check", project_id: "candidate-paper", baseline_id: "candidate-final",
      source_sha256: "c".repeat(64), binding_id: "candidate-binding", world_version_id: WORLD_VERSION,
      snapshot_artifact_version_id: "candidate-snapshot", reader_version: "test-reader" },
    changes, unconfirmedChanges: [], unresolvedGroupCount: 2,
    findingReview: { checkId: "exact-candidate-check", groups: [] },
  });
  mocks.saveCandidateReview.mockImplementationOnce(async () => {
    if (status === "conflict") harness.edit("first", "Author edited while the review was being saved");
    return { status: "ready" };
  });
  await renderReady(harness, undefined, true, { world: TEMPLATE_WORLD });
  await waitFor(() => expect(screen.getByTestId("docx-start-format-candidate")).toBeEnabled());
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  let receipt: unknown;
  await act(async () => { receipt = await registration.prepareFormatCandidate({ worldVersionId: WORLD_VERSION }); });
  expect(receipt).toMatchObject({ status, ok: status !== "conflict", candidateCheckId: "exact-candidate-check",
    changes: changes.length, unconfirmedChanges: 0, unresolvedGroups: 2 });
  expect(mocks.saveCandidateReview).toHaveBeenCalledExactlyOnceWith(PROJECT.project_id, null, expect.objectContaining({
    candidate_check_id: "exact-candidate-check", target_baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION,
  }));
  expect(registration.getFormatCandidateBasis()).toEqual({ check_id: "exact-candidate-check", matches: status !== "conflict" });
  expect(mocks.commitRecovery).not.toHaveBeenCalled();
  expect(mocks.adoptFormatCandidate).not.toHaveBeenCalled();
  expect(harness.session.revision()).toBe(status === "conflict" ? 1 : 0);
});

it.each([false, true])("reports format derivation after a committed template save, including derivation failure: %s", async (formatFails) => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
  if (formatFails) mocks.retainFormat.mockRejectedValueOnce(new Error("Saved format could not be derived"));
  const view = await renderReady(harness, undefined, true, { world: TEMPLATE_WORLD });
  act(() => harness.edit("first", "Saved template text"));
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  let result: DocxSaveResult | undefined;
  await act(async () => { result = await registration.save({ expectedRevision: 1 }); });
  expect(result).toMatchObject({ baselineId: SAVED_BASELINE, revision: 1, formatStatus: formatFails ? "failed" : "recorded",
    document: { sessionRevision: 1, savedRevision: 1, dirty: false } });
  expect(mocks.retainFormat).toHaveBeenCalledWith(PROJECT.project_id, SAVED_BASELINE);
  if (formatFails) {
    expect(result?.formatError).toContain("Saved format could not be derived");
    expect(screen.getByRole("alert")).toHaveTextContent("Saved format could not be derived");
  } else expect(result).not.toHaveProperty("formatError");
  expect(view.onSaved).toHaveBeenCalledOnce();
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved);
  expect(screen.getByTestId("docx-save")).toBeDisabled();
  expect(mocks.commitRecovery).toHaveBeenCalledOnce();
});

it("checks the selected guide and reopens its current result beside the working copy", async () => {
  const checked = { check_id: "check-1", baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, validity: "CURRENT" } satisfies Partial<JournalCheck>;
  const bytes = zipSync({
    "word/document.xml": strToU8(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:ins w:id="4"><w:r><w:t>Original</w:t></w:r></w:ins></w:p></w:body></w:document>',
    ),
    "docProps/core.xml": strToU8(
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Author name</dc:creator></cp:coreProperties>',
    ),
  });
  mocks.loadSource.mockResolvedValueOnce({ ...SOURCE, bytes });
  let latestCheck: typeof checked | null = null;
  mocks.journalRequest.mockImplementation(async (path: string) => {
    if (path === "/api/state") return { projects: [{ ...PROJECT, latest_check: latestCheck }] };
    if (path === "/api/bind") return { baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION };
    if (path === "/api/check") return (latestCheck = checked);
    throw new Error(`Unexpected request ${path}`);
  });
  const view = await renderReady(sessionHarness([paragraph("first", "Original")]));
  fireEvent.click(screen.getByRole("button", { name: text.check }));
  const results = await screen.findByTestId("docx-check-results");
  expect(results).toHaveAttribute("data-state", "current");
  const publication = within(results).getByTestId("docx-publication-review");
  const metadata = new RegExp(text.publication.findings.docx_author_metadata);
  expect(within(publication).getByText(new RegExp(text.publication.findings.docx_revisions))).toBeInTheDocument();
  expect(within(publication).queryByText(metadata)).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByTestId("docx-export"), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: text.publication.anonymous }));
  expect(within(publication).getByText(metadata)).toBeInTheDocument();
  expect(useWorkspaceSurfaceStore.getState().active).toBe("word");
  expect(mocks.journalRequest.mock.calls.map(([path]) => path)).toEqual(["/api/state", "/api/bind", "/api/check"]);
  expect(mocks.journalRequest).toHaveBeenCalledWith("/api/bind", { project_id: PROJECT.project_id, world_version_id: WORLD_VERSION, expected_binding_id: null });
  expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "current");
  expect(view.onSaved).toHaveBeenCalledOnce();
  expect(mocks.editorSave).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: text.closePanel }));
  expect(screen.getByTestId("docx-check")).toHaveAccessibleName(text.check);
  fireEvent.click(screen.getByRole("button", { name: text.check }));
  expect(await screen.findByTestId("docx-check-results")).toHaveAttribute("data-state", "current");
  expect(within(screen.getByTestId("docx-publication-review")).getByText(metadata)).toBeInTheDocument();
  expect(useWorkspaceSurfaceStore.getState()).toMatchObject({ active: "word", journalDocument: null });
  expect(mocks.journalRequest.mock.calls.map(([path]) => path)).toEqual(["/api/state", "/api/bind", "/api/check", "/api/state"]);
});

it("shows broken and stale text references only while the matching saved check is current", async () => {
  const parts = unzipSync(exactFontDocx());
  parts["word/document.xml"] = strToU8('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"' +
    ' xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml"><w:body>' +
    '<w:p w14:paraId="12345678"><w:r><w:t xml:space="preserve">See </w:t></w:r>' +
    '<w:fldSimple w:instr=" REF MissingEntry \\r "><w:r><w:t>[1]</w:t></w:r></w:fldSimple>' +
    '<w:fldSimple w:instr=" REF JointLabel "><w:r><w:t>Joint strength</w:t></w:r></w:fldSimple></w:p>' +
    '<w:p><w:bookmarkStart w:id="7" w:name="JointLabel"/><w:r><w:t>Joint stiffness</w:t></w:r><w:bookmarkEnd w:id="7"/></w:p>' +
    '<w:sectPr/></w:body></w:document>');
  mocks.loadSource.mockResolvedValue({ ...SOURCE, bytes: zipSync(parts) });
  const checked = { check_id: "refs-check", baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, validity: "CURRENT" } satisfies Partial<JournalCheck>;
  mocks.journalRequest.mockResolvedValue({ projects: [{ ...PROJECT, latest_check: checked }] });
  const draft = sessionHarness([paragraph("12345678", "See [1]")]);
  await renderReady(draft);
  mocks.editor.scrollToAnchor.mockReturnValueOnce(true);
  fireEvent.click(screen.getByRole("button", { name: text.check }));
  const summary = await screen.findByText(`${text.referenceReview.title} (2)`);
  fireEvent.click(summary);
  expect(screen.getByText("Bookmark MissingEntry is missing")).toBeVisible();
  expect(screen.getByText("Saved result [1]")).toBeVisible();
  const stale = screen.getByText("Saved text “Joint strength”. Bookmark text “Joint stiffness”.");
  expect(stale).toBeVisible();
  const finding = stale.closest("li");
  if (!finding) throw new Error("Expected a separate cross-reference finding");
  fireEvent.click(within(finding).getByRole("button", { name: text.findingReview.openLocation }));
  await waitFor(() => expect(mocks.editor.highlightAnchor).toHaveBeenCalledWith({ paraId: "12345678" }));
  expect(mocks.editorSave).not.toHaveBeenCalled();

  act(() => draft.setRevision(1));
  expect(screen.getByTestId("docx-check-results")).toHaveAttribute("data-state", "earlier");
  expect(summary).not.toBeInTheDocument();
});

it("keeps the selected workspace after a Word check finishes in the background", async () => {
  const checked = { check_id: "check-1", baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, validity: "CURRENT" } satisfies Partial<JournalCheck>;
  let finishCheck!: (result: typeof checked) => void;
  mocks.journalRequest.mockImplementation(async (path: string) => {
    if (path === "/api/state") return { projects: [PROJECT] };
    if (path === "/api/bind") return { baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION };
    if (path === "/api/check") return new Promise((resolve) => { finishCheck = resolve; });
    throw new Error(`Unexpected request ${path}`);
  });
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  fireEvent.click(screen.getByRole("button", { name: text.check }));
  await waitFor(() => expect(finishCheck).toBeTypeOf("function"));
  act(() => useWorkspaceSurfaceStore.getState().showMaterial());
  await act(async () => finishCheck(checked));

  expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "current");
  expect(useWorkspaceSurfaceStore.getState()).toMatchObject({ active: "material", journalOpen: false, journalDocument: null });
});

it("marks opened results as earlier when another save advances the draft", async () => {
  const checked = { check_id: "check-1", baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, validity: "CURRENT" } satisfies Partial<JournalCheck>;
  mocks.journalRequest.mockResolvedValue({ projects: [{ ...PROJECT, latest_check: checked }] });
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  const checkButton = screen.getByRole("button", { name: text.check });
  fireEvent.click(checkButton);
  expect(await screen.findByTestId("docx-check-results")).toHaveAttribute("data-state", "current");

  mocks.journalRequest.mockResolvedValueOnce({ projects: [{ ...PROJECT, baseline_id: SAVED_BASELINE, latest_check: { ...checked, validity: "STALE" } }] });
  fireEvent.click(checkButton);
  expect(await screen.findByRole("alert")).toHaveTextContent(text.newBaseline);
  expect(screen.getByTestId("docx-check-results")).toHaveAttribute("data-state", "earlier");
  expect(checkButton).toHaveAttribute("data-check-state", "earlier");
  expect(mocks.journalRequest.mock.calls.map(([path]) => path)).toEqual(["/api/state", "/api/state"]);
});

it("uses the selected template for user checks and the requested template for Agent checks", async () => {
  const result = { baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, validity: "CURRENT" } satisfies Partial<JournalCheck>;
  mocks.journalRequest.mockImplementation(async (path) => path === "/api/template-prepare"
    ? { world: TEMPLATE_WORLD, binding: PROJECT.binding, refreshed: false }
    : { projects: [PROJECT], worlds: [] });
  mocks.templateCheck.mockResolvedValue(result);
  const view = await renderReady(sessionHarness([paragraph("first", "Original")]), undefined, true, { world: TEMPLATE_WORLD });
  fireEvent.click(screen.getByRole("button", { name: text.check }));
  await waitFor(() => expect(view.onSaved).toHaveBeenCalledOnce());
  expect(mocks.templateCheck).toHaveBeenCalledWith(PROJECT, WORLD_VERSION);
  expect(useWorkspaceSurfaceStore.getState().active).toBe("word");
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  let agentResult: unknown;
  await act(async () => { agentResult = await registration.check({ template: "template-requested-by-agent" }); });
  expect(mocks.templateCheck).toHaveBeenCalledWith(PROJECT, "template-requested-by-agent", "agent");
  expect(agentResult).toEqual({ template: "template-requested-by-agent", check: result });
  expect(view.onSaved).toHaveBeenCalledTimes(2);
  expect(mocks.journalRequest).toHaveBeenCalledWith("/api/template-prepare", {
    project_id: PROJECT.project_id, expected_baseline_id: INITIAL_BASELINE, world_version_id: WORLD_VERSION, surface: "user", include_snapshot_reference: true,
  });
  expect(mocks.editorSave).not.toHaveBeenCalled();
});

it("returns from a failed saved PDF preview to the same unsaved working editor", async () => {
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  mocks.renderFonts.mockResolvedValue({ bundle_id: "render-unavailable", baseline_id: INITIAL_BASELINE,
    manifest: { pdf_sha256: "e".repeat(64), page_count: 1, render_record: { renderer_version: "LibreOffice 26.8" } } });
  mocks.loadPdf.mockRejectedValueOnce(new Error("Retained PDF bytes unavailable"));
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const editorNode = screen.getByTestId("mock-docx-editor");
  act(() => harness.edit("first", "Unsaved working text"));
  await selectDocxAction(text.render.open);
  expect(await screen.findByRole("alert")).toHaveTextContent(en.workspace.docxRender.loadFailed);
  expect(screen.queryByTestId("saved-pdf-viewer")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: en.workspace.backToDocument }));
  expect(screen.getByTestId("docx-editor-surface")).toBeVisible();
  expect(screen.getByTestId("mock-docx-editor")).toBe(editorNode);
  expect(useAgentWorkspaceStore.getState().views["app-project"]).toMatchObject({ role: "working", dirty: true, sessionRevision: 1 });
  expect(mocks.createSession).toHaveBeenCalledOnce();
  expect(mocks.saveBaseline).not.toHaveBeenCalled();
});

it("fixes fonts without opening a panel, stealing focus, or replacing the edited session", async () => {
  declareEditorFont("Calibri");
  mocks.probeFonts.mockImplementation(async (families: string[]) => families.map((family) => ({ family, status: family === "Calibri" ? "missing" : "available" })));
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const editorNode = screen.getByTestId("mock-docx-editor");
  act(() => harness.edit("first", "Unsaved text"));
  const fix = await screen.findByTestId("docx-fix-fonts");
  const currentFocus = screen.getByTestId("docx-more");
  currentFocus.focus();
  expect(fix).toHaveAccessibleName(text.fonts.fixAll);
  expect(screen.queryByTestId("docx-fonts-panel")).not.toBeInTheDocument();
  expect(fireEvent.mouseDown(fix)).toBe(false);
  fireEvent.click(fix);
  expect(await screen.findByText(text.fonts.updated)).toBeVisible();
  expect(screen.queryByTestId("docx-fonts-panel")).not.toBeInTheDocument();
  expect(screen.queryByTestId("docx-font-count")).not.toBeInTheDocument();
  expect(currentFocus).toHaveFocus();
  expect(mocks.editor.setFonts).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ previewMappings: [{ from: "Calibri", to: "Carlito" }] }));
  expect(screen.getByTestId("mock-docx-editor")).toBe(editorNode);
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
  expect(mocks.editorSave).not.toHaveBeenCalled();
});

it("opens the actual missing families from their count without offering a no-op fix", async () => {
  declareEditorFont("Private Serif");
  mocks.probeFonts.mockImplementation(async (families: string[]) => families.map((family) => ({ family, status: "missing" })));
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  const count = await screen.findByTestId("docx-font-count");
  expect(count).toHaveTextContent(text.fonts.missingCount_one.replace("{{count}}", "1"));
  expect(screen.queryByTestId("docx-fix-fonts")).not.toBeInTheDocument();
  fireEvent.click(count);
  expect(screen.getByTestId("docx-font-issue")).toBeVisible();
  expect(screen.getByTestId("docx-font-issue")).toHaveTextContent("Private Serif");
  expect(screen.getByTestId("docx-font-details")).not.toHaveAttribute("open");
  expect(screen.getByTestId("docx-font-refresh")).not.toBeVisible();
});

it("previews and undoes a font mapping without saving, regenerating PDF or passing it to the original", async () => {
  declareEditorFont("Calibri");
  mocks.probeFonts.mockImplementation(async (families: string[]) => families.map((family) => ({ family, status: family === "Calibri" ? "missing" : "available" })));
  mocks.findRenderer.mockResolvedValue("/opt/soffice");
  mocks.renderFonts.mockResolvedValue({ bundle_id: "render-saved", baseline_id: INITIAL_BASELINE,
    manifest: { page_count: 1, render_record: { renderer_version: "LibreOffice 26.8" } } });
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const working = screen.getByTestId("mock-docx-editor");
  act(() => harness.edit("first", "Unsaved edit"));
  await selectDocxAction(text.fonts.title);
  expect(mocks.findRenderer).not.toHaveBeenCalled();
  const substitute = await screen.findByRole("button", { name: text.fonts.previewMetric.replace("{{family}}", "Carlito") });
  expect(substitute).toBeVisible();
  fireEvent.click(substitute);
  expect(await screen.findByTestId("docx-font-preview-mapping")).toHaveTextContent("Calibri shown in Carlito");
  expect(mocks.editor.setFonts).toHaveBeenLastCalledWith(expect.objectContaining({ cacheForPdf: false, previewMappings: [{ from: "Calibri", to: "Carlito" }] }));
  const undo = text.fonts.removePreview.replace("{{family}}", "Calibri");
  await chooseMaterialView(enEditor.materials.docxOriginal);
  expect(mocks.editorMounts.find(({ mode }) => mode === "view")?.fonts).toEqual({ cacheForPdf: false });
  expect(screen.getByRole("button", { name: undo })).toBeDisabled();
  await chooseMaterialView(enEditor.materials.docxWorking);
  fireEvent.click(screen.getByRole("button", { name: undo }));
  await waitFor(() => expect(screen.queryByTestId("docx-font-preview-mapping")).not.toBeInTheDocument());
  expect(mocks.editor.setFonts).toHaveBeenLastCalledWith(expect.objectContaining({ cacheForPdf: false, previewMappings: [] }));
  expect(screen.getByTestId("docx-editor-surface")).toContainElement(working);
  expect(harness.revision()).toBe(1);
  expect(harness.text("first")).toBe("Unsaved edit");
  expect(mocks.renderFonts).not.toHaveBeenCalled();
  expect(mocks.editorSave).not.toHaveBeenCalled();
  expect(mocks.saveBaseline).not.toHaveBeenCalled();
});

it("keeps font admission failures distinct from a successful inventory probe", async () => {
  declareEditorFont("Exact Face");
  await renderReady(sessionHarness([paragraph("first", "Original")]));
  await selectDocxAction(text.fonts.title);
  await screen.findByText(text.fonts.noneMissing);
  act(() => mocks.fontErrors?.(new Error("Embedded font failed admission")));
  expect(screen.getByRole("alert")).toHaveTextContent(text.fonts.editorFontFailed);
  expect(screen.queryByText("Embedded font failed admission")).not.toBeInTheDocument();
  expect(screen.queryByText(text.fonts.noneMissing)).not.toBeInTheDocument();
});

it("stops a streaming suggestion without applying it and allows the user to keep editing after a close prompt", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  const view = await renderReady(harness);
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  const target = harness.session.captureTarget(harness.session.listParagraphs()[0].handle);
  const controller = new AbortController();
  act(() => registration.onSuggestion({ target, proposed: "Partial replacement", phase: "streaming", controller }));
  expect(registration.canPresentSuggestion()).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: text.stop }));
  expect(controller.signal.aborted).toBe(true);
  expect(screen.getByTestId("docx-suggestion")).toHaveTextContent(text.phases.withdrawn);
  expect(registration.canPresentSuggestion()).toBe(true);
  expect(mocks.applySuggestion).not.toHaveBeenCalled();
  act(() => harness.edit("first", "User's own edit"));
  fireEvent.click(screen.getByRole("button", { name: en.workspace.closeDocument }));
  await screen.findByRole("dialog");
  fireEvent.click(screen.getByRole("button", { name: text.keepEditing }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(view.onClose).not.toHaveBeenCalled();
  expect(harness.text("first")).toBe("User's own edit");
});

it("shows an apply refusal and withdraws the suggestion without changing the working text", async () => {
  const harness = sessionHarness([paragraph("first", "Original")]);
  await renderReady(harness);
  const registration = mocks.registerAgentSession.mock.calls[0][0];
  const target = harness.session.captureTarget(harness.session.listParagraphs()[0].handle);
  mocks.applySuggestion.mockReturnValueOnce({ ok: false, code: "stale-target", message: "Refresh this paragraph before applying", revision: 0, changed: false });
  act(() => registration.onSuggestion({ target, proposed: "Candidate", phase: "reviewing", controller: new AbortController() }));
  fireEvent.click(screen.getByRole("button", { name: text.accept }));
  expect(screen.getByRole("alert")).toHaveTextContent("Refresh this paragraph before applying");
  expect(screen.getByTestId("docx-suggestion")).toHaveTextContent(text.phases.withdrawn);
  expect(screen.queryByRole("button", { name: text.accept })).not.toBeInTheDocument();
  expect(harness.text("first")).toBe("Original");
  expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved);
});

describe("retained working-copy recovery safety", () => {
  const recovery = (patch: Partial<DocxRecoverySnapshot> = {}): DocxRecoverySnapshot => ({
    appProjectId: "app-project",
    workbenchProjectId: PROJECT.project_id,
    baseBaselineId: INITIAL_BASELINE,
    sourceSha256: SOURCE.source_sha256,
    recoveryKey: "b".repeat(64),
    contentSha256: "c".repeat(64),
    revision: 9,
    updatedAt: "2026-11-12T02:00:00.000Z",
    bytes: Uint8Array.from([80, 75, 9, 9]),
    ...patch,
  });

  it.each([
    ["application project", { appProjectId: "other-app-project" }],
    ["workbench project", { workbenchProjectId: "other-workbench-project" }],
    ["source baseline", { baseBaselineId: "other-baseline" }],
  ] as const)("refuses a recovery snapshot from a different %s", async (_identity, patch) => {
    const harness = sessionHarness([paragraph("first", "Recovered text")]);
    const view = await renderReady(harness, undefined, false, { recovery: recovery(patch) });

    expect(await screen.findByText(text.recovery.sourceChanged, { exact: false })).toHaveAttribute("role", "alert");
    expect(mocks.createSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(view.onClose).toHaveBeenCalledOnce();
    expect(mocks.clearRecovery).not.toHaveBeenCalled();
  });

  it.each([
    ["an already-cancelled Agent request", false],
    ["a recovery baseline conflict", true],
  ] as const)("rejects %s before exporting replacement bytes", async (_description, blockedByRecovery) => {
    const harness = sessionHarness([paragraph("first", blockedByRecovery ? "Recovered text" : "Original text")]);
    await renderReady(harness, undefined, true, blockedByRecovery
      ? { recovery: recovery(), project: { ...PROJECT, baseline_id: SAVED_BASELINE } }
      : {});
    const registration = mocks.registerAgentSession.mock.calls.at(-1)?.[0];
    const controller = new AbortController();
    if (!blockedByRecovery) {
      act(() => harness.setRevision(1));
      controller.abort();
    }

    await act(async () => {
      await expect(registration.save({
        expectedRevision: blockedByRecovery ? 0 : 1,
        signal: controller.signal,
      })).rejects.toThrow(blockedByRecovery
        ? "cannot be saved while another document operation is pending"
        : "cancelled before it started");
    });
    expect(mocks.editorSave).not.toHaveBeenCalled();
    expect(mocks.prepareSave).not.toHaveBeenCalled();
    expect(mocks.saveRecovery).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();
  });

  it("does not publish a late fixed-save commit after its working copy closes", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    let resolveCommit!: (value: { baselineId: string; revision: number; sourceSha256: string }) => void;
    mocks.commitRecovery.mockReturnValueOnce(new Promise((resolve) => { resolveCommit = resolve; }));
    const view = await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    act(() => harness.edit("first", "Saved before close"));

    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(mocks.commitRecovery).toHaveBeenCalledOnce());
    view.unmount();
    await act(async () => resolveCommit({
      baselineId: SAVED_BASELINE,
      revision: 1,
      sourceSha256: "d".repeat(64),
    }));

    expect(registration.sessionId).toMatch(/^docx:/);
    expect(mocks.updateAgentSession).not.toHaveBeenCalled();
    expect(view.onSaved).not.toHaveBeenCalled();
    expect(mocks.clearRecovery).not.toHaveBeenCalled();
  });

  it("does not adopt a different stored checkpoint after recovery writing fails", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.saveBaseline.mockResolvedValue({
      baselineId: SAVED_BASELINE,
      revision: 1,
    });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    act(() => harness.edit("first", "Fixed save bytes"));
    mocks.saveRecovery.mockRejectedValueOnce(new Error("checkpoint receipt failed"));
    mocks.readRecovery.mockResolvedValue({
      ...recovery({ revision: 1 }),
      contentSha256: "e".repeat(64),
      taskState: {
        document: {
          sessionId: registration.sessionId,
          appProjectId: "app-project",
          workbenchProjectId: PROJECT.project_id,
          baselineId: INITIAL_BASELINE,
          sourceSha256: SOURCE.source_sha256,
          sessionRevision: 1,
          savedRevision: 0,
        },
        applied: [],
        receipts: [],
        operations: [],
      },
    });

    await act(async () => {
      await expect(registration.save({ expectedRevision: 1 })).rejects.toThrow(
        "checkpoint receipt failed",
      );
    });
    expect(screen.getByRole("alert")).toHaveTextContent("checkpoint receipt failed");
    expect(screen.getByTestId("docx-save")).toBeEnabled();
    expect(mocks.prepareSave).toHaveBeenCalledOnce();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("docx-save"));
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
    expect(mocks.editorSave).toHaveBeenCalledOnce();
    expect(mocks.prepareSave).toHaveBeenCalledOnce();
    expect(mocks.saveRecovery).toHaveBeenCalledTimes(2);
    expect(mocks.saveRecovery.mock.calls[1]?.[2]).toEqual(mocks.saveRecovery.mock.calls[0]?.[2]);
  });
});

describe("Workspace save failure retention and stale identity", () => {
  it("keeps an unready Agent export dirty and retries the same revision", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    act(() => harness.edit("first", "Fixed after retry"));
    mocks.editorSave.mockRejectedValueOnce(new Error(text.notReady));

    await act(async () => {
      await expect(registration.save({ expectedRevision: 1 })).rejects.toThrow(text.notReady);
    });
    expect(screen.getByRole("alert")).toHaveTextContent(text.notReady);
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(mocks.prepareSave).not.toHaveBeenCalled();
    expect(mocks.saveRecovery).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
    expect(mocks.editorSave).toHaveBeenCalledTimes(2);
    expect(mocks.prepareSave).toHaveBeenCalledOnce();
    expect(mocks.commitRecovery).toHaveBeenCalledOnce();
  });

  it("keeps the working copy dirty when save package preparation fails", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
    await renderReady(harness);
    act(() => harness.edit("first", "Package retry"));
    mocks.prepareSave.mockImplementationOnce(() => {
      throw new Error("package preparation failed");
    });

    fireEvent.click(screen.getByRole("button", { name: text.save }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("package preparation failed"));
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(mocks.saveRecovery).not.toHaveBeenCalled();
    expect(mocks.commitRecovery).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: text.save }));
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
    expect(mocks.editorSave).toHaveBeenCalledTimes(2);
    expect(mocks.prepareSave).toHaveBeenCalledTimes(2);
    expect(mocks.commitRecovery).toHaveBeenCalledOnce();
  });

  it("retains the fixed save when checkpoint verification cannot be read", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    mocks.saveBaseline.mockResolvedValue({ baselineId: SAVED_BASELINE, revision: 1 });
    mocks.saveRecovery.mockRejectedValueOnce(new Error("checkpoint write failed"));
    mocks.readRecovery.mockRejectedValueOnce(new Error("checkpoint read failed"));
    await renderReady(harness);
    act(() => harness.edit("first", "Pinned before receipt"));

    fireEvent.click(screen.getByRole("button", { name: text.save }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("checkpoint read failed"));
    const retry = screen.getByRole("button", { name: text.save });
    expect(retry).toBeEnabled();
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(mocks.commitRecovery).not.toHaveBeenCalled();
    expect(mocks.prepareSave).toHaveBeenCalledOnce();

    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.saved));
    expect(mocks.editorSave).toHaveBeenCalledOnce();
    expect(mocks.prepareSave).toHaveBeenCalledOnce();
    expect(mocks.saveRecovery).toHaveBeenCalledTimes(2);
    expect(mocks.saveRecovery.mock.calls[1]?.[2]).toEqual(mocks.saveRecovery.mock.calls[0]?.[2]);
    expect(mocks.commitRecovery).toHaveBeenCalledOnce();
  });

  it("does not retire a task checkpoint after its session revision has changed", async () => {
    mocks.saveRecovery.mockImplementation(async (identity, revision, _bytes, taskState) => ({
      ...identity,
      revision,
      taskState,
      recoveryKey: "b".repeat(64),
      contentSha256: "c".repeat(64),
      updatedAt: "2026-11-18T00:00:00Z",
    }));
    const harness = sessionHarness([paragraph("first", "Original text")]);
    await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls[0][0];
    const document = {
      sessionId: registration.sessionId,
      appProjectId: "app-project",
      workbenchProjectId: PROJECT.project_id,
      baselineId: INITIAL_BASELINE,
      sourceSha256: SOURCE.source_sha256,
      sessionRevision: 0,
      savedRevision: 0,
    };

    await act(async () => registration.onTaskOperation({
      operationId: "stale-format",
      document,
      result: {
        operation: "format",
        ok: true,
        document,
        result: { ok: true, changed: false, revision: 0 },
      },
    }));
    act(() => harness.edit("first", "User edit before receipt"));
    await act(async () => registration.onTaskOperationRecorded("stale-format"));

    expect(mocks.discardRecovery).not.toHaveBeenCalled();
    expect(screen.getByTestId("docx-save-state")).toHaveTextContent(text.unsaved);
    expect(harness.text("first")).toBe("User edit before receipt");
  });

  it("rejects an Agent check after its project disappears, then checks when it returns", async () => {
    const harness = sessionHarness([paragraph("first", "Original text")]);
    const checked = {
      baseline_id: INITIAL_BASELINE,
      world_version_id: WORLD_VERSION,
      validity: "CURRENT",
    } satisfies Partial<JournalCheck>;
    mocks.journalRequest
      .mockResolvedValueOnce({ projects: [], worlds: [] })
      .mockResolvedValue({ projects: [PROJECT], worlds: [] });
    mocks.templateCheck.mockResolvedValue(checked);
    const view = await renderReady(harness);
    const registration = mocks.registerAgentSession.mock.calls[0][0];

    await act(async () => {
      await expect(registration.check({ template: WORLD_VERSION })).rejects.toThrow(text.newBaseline);
    });
    expect(mocks.templateCheck).not.toHaveBeenCalled();
    expect(view.onSaved).not.toHaveBeenCalled();

    let result: unknown;
    await act(async () => {
      result = await registration.check({ template: WORLD_VERSION });
    });
    expect(result).toEqual({ template: WORLD_VERSION, check: checked });
    expect(mocks.templateCheck).toHaveBeenCalledOnce();
    expect(view.onSaved).toHaveBeenCalledOnce();
    expect(screen.getByTestId("docx-check")).toHaveAttribute("data-check-state", "current");
  });
});
