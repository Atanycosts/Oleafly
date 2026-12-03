import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { clampEffort, effortChoicesFor, type EffortLevel } from "@oleafly/ai-core";
import { useDocxEditor, useEditorState, useFonts } from "@docx-editor.dev/react";
import type { DocxEditorInstance, FontMeasurementState } from "@docx-editor.dev/core/editor";
import type { EditorSnapshot } from "@docx-editor.dev/core/contracts/editor";
import { DocxSaveRefused, type DocxFormatReadQuery, type DocxFormatReadResult, type DocxSaveResult, type DocxTemplateCheckResult } from "@oleafly/ai-tools";
import { Check, ChevronDown, Download, FileText, History, Save, Sigma, Sparkles, Type, X } from "lucide-react";
import "@docx-editor.dev/core/styles/editor.css";
import { AuthoringToolbarIconButton } from "@/components/editor/AuthoringToolbar";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useDocxFontReport } from "@/hooks/use-docx-font-report";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import { base64ToBytes } from "@/lib/base64";
import { downloadDocxCopy, downloadSavedDocxPdf } from "@/lib/docx-download";
import { isConfirmedDocxLayoutFinding, loadDocxPdf, type DocxRender } from "@/lib/docx-render";
import { wordOriginalSha256 } from "@/lib/docx-file";
import { adoptDocxFormatCandidate, validateDocxFormatCandidateBytes } from "@/lib/docx-format-candidate";
import { loadCandidateReviewView, readCandidateReview, retainedReviewItems, saveCandidateReview, type DocxCandidateReviewRecord } from "@/lib/docx-format-candidate-review";
import { createDocxFormatReader } from "@/lib/docx-format-reader";
import { docxFontDeclarations } from "@/lib/docx-font-declarations";
import { createDocxFontResolver, docxFontFamilyKey, type DocxFontAlias, type DocxFontStatus } from "@/lib/docx-fonts";
import { inspectRequiredDocxFonts } from "@/lib/docx-prepare-fonts";
import { inspectDocxPublicationReview, publicationFindingsForMode, type PublicationFinding } from "@/lib/docx-publication-review";
import { createDocxSession, type DocxSession, type DocxTarget } from "@/lib/docx-session";
import {
  describeDocxFormatTemplate,
  registerDocxAgentSession,
  revokeDocxTurnApproval,
  unregisterDocxAgentSession,
  updateDocxAgentSession,
  type DocxAgentRegistration,
  type DocxTaskOperationResult,
} from "@/lib/docx-agent-host";
import {
  clearDocxRecovery,
  discardDocxRecovery,
  docxContentSha256,
  commitDocxRecovery,
  recoveryPendingSave,
  resumeDocxRecovery,
  listDocxRecovery,
  readDocxRecovery,
  saveDocxRecovery,
  type DocxRecoveryMetadata,
  type DocxRecoverySnapshot,
  type DocxRecoveryTaskState,
  type DocxRecoveryApplied,
  type DocxRecoveryReceipt,
  type DocxRecoveryOperation,
  type DocxRecoveryRefusal,
  type DocxRecoverySaveOperation,
} from "@/lib/docx-recovery";
import { loadDocxSource, prepareDocxSave, type DocxSave, type DocxSource } from "@/lib/docx-workbench";
import { docxRestoreReason, type DocxVersion, type DocxVersionPreview } from "@/lib/docx-versions";
import { JOURNAL_WORKBENCH_SYNC, journalBindingChange, journalProjectChanged, journalQuery, journalRequest, JournalWorkbenchError, type JournalBinding, type JournalCheck, type JournalProject, type JournalState, type JournalWorld } from "@/lib/journal-workbench";
import { checkJournalTemplate, checkRetainedJournalTemplate, journalTemplates, prepareJournalTemplate, retainDocxFormat, type PreparedJournalTemplate } from "@/lib/docx-template-client";
import { registerProjectLeaveGuard } from "@/lib/project-leave-guards";
import { registerEditorMutationOwner } from "@/lib/editor-mutation-lease";
import { useDocxWorkspaceStore, type DocxDraftCheck, type DocxWorkspaceRequest } from "@/store/docx-workspace";
import { useFontPacksStore } from "@/store/font-packs";
import { useSettingsStore } from "@/store/settings";
import { ensureAiProviderOrOpenSettings, handoffToAssistant } from "@/features/assistant-handoff";
import { useWorkspaceSurfaceStore } from "@/store/workspace-surface";
import { useZenStore } from "@/store/zen";
import { useFilesStore } from "@/store/files";
import { useAgentWorkspaceStore, type AgentWorkspaceSelection } from "@/store/agent-workspace";
import { matchesShortcut } from "@/store/shortcuts";
import { bindDocxTask, settleDocxTaskActivity, type DocxActivity, type DocxDocumentIdentity, type DocxProposalOutcome } from "@/lib/docx-task-activity";
import { DocxActivitySource, DocxTaskActivity } from "./DocxTaskActivity";
import { DocxFormatCandidatePanel, type FormatCandidateState } from "./DocxFormatCandidatePanel";
import { DocxPublicationNotice } from "./DocxPublicationNotice";
import { DocxReferenceNotice } from "./DocxReferenceNotice";
import { DocxRenderPanel, savedDocxRenderQuery, type DocxRenderPreview } from "./DocxRenderPanel";
import { MaterialPdfView } from "@/components/materials/MaterialPdfView";
import { MaterialViewContext } from "@/components/materials/MaterialViewContext";
import type { MaterialDocument } from "@/lib/material-surface";
import { DocxFontsPanel, type DocxFontPreviewEdit } from "./DocxFontsPanel";
import { DocxVersionHistory } from "./DocxVersionHistory";
import { DocxEquationPanel } from "./DocxEquationPanel";
import { DocxEditApprovalPanel, usePendingDocxEditApproval } from "./DocxEditApprovalPanel";
import { DocxTextReview } from "./DocxTextReview";
import { JournalTemplatePanel } from "./JournalTemplatePanel";
import { DocxMaterialTools, type DocxMaterialView } from "@/components/materials/DocxMaterialTools";
import { WordSurface, WordToolbarPortal } from "@/components/materials/WordSurface";
import { WordDocument, type WordDocumentRef } from "@/components/materials/WordDocument";
import type { MaterialVersionSide } from "@/components/materials/MaterialVersionStack";
import {
  captureRetainedDocxMaterial,
  captureWorkingDocxMaterial,
  DocxMaterialCaptureError,
  readDocxMaterialSelection,
  type DocxMaterialSelection,
} from "@/lib/docx-material";
import { registerDocxHistory } from "@/lib/docx-history";
import { openMaterialAnnotations } from "@/store/material-annotations";
import { getConfig } from "@/lib/tauri";

const fontShaping = Object.freeze({ maxFontBytes: 64 * 1024 * 1024 });
const RECOVERY_DEBOUNCE_MS = 1500;

interface Props {
  appProjectId: string;
  project: JournalProject;
  world: JournalWorld | null;
  sourcePath?: string;
  recovery?: DocxRecoverySnapshot;
  onClose(): void;
  onSaved(): Promise<void>;
}

interface Suggestion {
  activity?: DocxActivity;
  target: DocxTarget;
  proposed: string;
  phase: "streaming" | "reviewing" | "withdrawn" | "applied";
}

interface TemplateCheckRefresh {
  previous: JournalWorld;
  prepared: PreparedJournalTemplate;
  baselineId: string;
  sessionId: string;
  revision: number;
}

interface DraftCheckOptions {
  isSelectionCurrent?: () => boolean;
  refresh?: TemplateCheckRefresh;
}

type DocxSidePanel = "fonts" | "equation" | "activity" | "suggestion" | "versions" | "check" | "format";

export function DocxWorkspaceHost() {
  const request = useDocxWorkspaceStore((state) => state.request);
  const context = useDocxWorkspaceStore((state) => state.context);
  const [prepared, setPrepared] = useState<DocxWorkspaceRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { t } = useTranslation("researchTools");
  useEffect(() => {
    let active = true;
    setError(null);
    if (!request) { setPrepared(null); return; }
    if (request.recovery) { setPrepared(request); return; }
    void listDocxRecovery().then((listing) => {
      if (!active) return;
      if (listing.snapshots.some((snapshot) => snapshot.appProjectId === request.appProjectId && snapshot.workbenchProjectId === request.project.project_id)) {
        const store = useDocxWorkspaceStore.getState();
        store.close();
        store.setRecoveryOpen(true);
      } else setPrepared(request);
    }).catch((cause) => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [request]);
  return request ? <>
    {prepared === request && context && <DocxWorkspaceDialog {...request} {...context} onClose={() => useDocxWorkspaceStore.getState().close()} />}
    {error && <div className="space-y-3 p-6"><h2>{t(($) => $.researchTools.docx.recovery.title)}</h2><p role="alert" className="text-sm text-destructive">{error}</p><Button variant="outline" onClick={() => useDocxWorkspaceStore.getState().close()}>{t(($) => $.researchTools.workspace.closeDocument)}</Button></div>}
  </> : null;
}

function SessionBridge({ onReady, onMeasurement, onSelection }: {
  onReady(editor: DocxEditorInstance): void;
  onMeasurement(value: FontMeasurementState): void;
  onSelection(editor: DocxEditorInstance, snapshot?: EditorSnapshot): void;
}) {
  const editor = useDocxEditor();
  const readyState = useEditorState((snapshot) => ({
    isLoading: snapshot.isLoading,
    isOpening: snapshot.isOpening ?? false,
    parseError: snapshot.parseError,
    pageTotal: snapshot.page.total,
    measurement: editor?.fontMeasurement(),
  }));
  const readyEditor = useRef<DocxEditorInstance | null>(null);

  const { measurer, resolving, producer } = readyState.measurement ?? { measurer: "fixed" as const, resolving: true, producer: undefined };
  useEffect(() => {
    onMeasurement({ measurer, resolving, producer });
  }, [onMeasurement, measurer, resolving, producer]);

  useEffect(() => {
    if (!editor) {
      readyEditor.current = null;
      return;
    }
    if (readyEditor.current === editor) return;
    if (!readyState.isLoading && !readyState.isOpening && readyState.parseError === null && readyState.pageTotal > 0) {
      readyEditor.current = editor;
      onReady(editor);
    }
  }, [editor, onReady, readyState]);
  useEffect(() => {
    if (!editor || readyState.isLoading || readyState.isOpening || readyState.parseError || readyState.pageTotal === 0) return;
    onSelection(editor);
    return editor.on("selectionChange", (snapshot) => onSelection(editor, snapshot));
  }, [editor, onSelection, readyState.isLoading, readyState.isOpening, readyState.pageTotal, readyState.parseError]);
  return null;
}

function ReadOnlySelectionBridge({ onSelection }: { onSelection(editor: DocxEditorInstance): void }) {
  const editor = useDocxEditor();
  const ready = useEditorState((snapshot) => !snapshot.isLoading && !snapshot.isOpening &&
    snapshot.parseError === null && snapshot.page.total > 0);
  useEffect(() => {
    if (!editor || !ready) return;
    onSelection(editor);
    return editor.on("selectionChange", () => onSelection(editor));
  }, [editor, onSelection, ready]);
  return null;
}

function ReviewAnchor({ target }: { target: { paraId: string } | null }) {
  const editor = useDocxEditor();
  const ready = useEditorState((snapshot) => !snapshot.isLoading && !snapshot.isOpening && snapshot.page.total > 0);
  useEffect(() => {
    if (!editor || !ready || !target) return;
    const frame = requestAnimationFrame(() => {
      if (editor.scrollToAnchor({ paraId: target.paraId })) editor.highlightAnchor({ paraId: target.paraId });
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, ready, target]);
  return null;
}

/** A working copy of a retained baseline; the original author path is never opened for writing. */
export default function DocxWorkspaceDialog({ appProjectId, project, world, sourcePath, recovery, onClose, onSaved }: Props) {
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const selectedWorld = useRef(world);
  selectedWorld.current = world;
  const { t, i18n } = useTranslation("researchTools");
  const { t: tEditor } = useTranslation("editor");
  const queryClient = useQueryClient();
  const text = t(($) => $.researchTools.docx, { returnObjects: true });
  const [source, setSource] = useState<DocxSource | null>(null);
  const initialSourceRef = useRef<DocxSource | null>(null);
  const savedBytes = useRef<Uint8Array | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<DocxVersion | null>(null);
  const [versionPreview, setVersionPreview] = useState<DocxVersionPreview | null>(null);
  const [versionPreviewError, setVersionPreviewError] = useState<string | null>(null);
  const versionLoad = useRef<symbol | null>(null);
  const [versionRestore, setVersionRestore] = useState<{ preview: DocxVersionPreview; baselineId: string; revision: number } | null>(null);
  const [versionRestoreError, setVersionRestoreError] = useState<string | null>(null);
  const versionRestoreLock = useRef<{
    mode: ReturnType<DocxEditorInstance["getEditingMode"]>;
    registration: ReturnType<typeof unregisterDocxAgentSession>;
  } | null>(null);
  const [materialView, setMaterialView] = useState<DocxMaterialView>("working");
  const [originalKept, setOriginalKept] = useState(false);
  const [stackForeground, setStackForeground] = useState<MaterialVersionSide>("current");
  const [workingMaterialSelection, setWorkingMaterialSelection] = useState<DocxMaterialSelection | null>(null);
  const [originalMaterialSelection, setOriginalMaterialSelection] = useState<DocxMaterialSelection | null>(null);
  const [workingViewSelection, setWorkingViewSelection] = useState<
    AgentWorkspaceSelection & { collapsedModelOffset?: number } | null
  >(null);
  const [originalViewSelection, setOriginalViewSelection] = useState<AgentWorkspaceSelection | null>(null);
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  const [fontToolbar, setFontToolbar] = useState<HTMLDivElement | null>(null);
  const activeSurface = useWorkspaceSurfaceStore((state) => state.active);
  const zen = useZenStore((state) => state.active);
  const initialProject = useRef(project);
  const initialRecovery = useRef(recovery);
  const sourceMismatchMessage = useRef(text.recovery.sourceChanged);
  const candidateStructureMessage = useRef(text.formatCandidate.structureChanged);
  const editorLocale = useRef(i18n.language);
  const [baselineId, setBaselineId] = useState(recovery?.baseBaselineId ?? project.baseline_id);
  const [error, setError] = useState<string | null>(null);
  const [sidePanel, setSidePanel] = useState<DocxSidePanel | null>(recovery?.taskState ? "activity" : null);
  const [focusEquationRequest, setFocusEquationRequest] = useState(0);
  const [formatCandidate, setFormatCandidate] = useState<FormatCandidateState | null>(null);
  const [reviewLoaded, setReviewLoaded] = useState(false);
  const pendingCandidate = useRef<{
    checkId: string;
    basis?: Pick<DocxDocumentIdentity, "sessionId" | "sessionRevision" | "baselineId" | "sourceSha256"> | null;
  } | null>(null);
  const [showCandidate, setShowCandidate] = useState(false);
  const [candidateTarget, setCandidateTarget] = useState<{ paraId: string } | null>(null);
  const [adopting, setAdopting] = useState(false);
  const candidateRun = useRef<AbortController | null>(null);
  const [templateState, setTemplateState] = useState<JournalState | null>(null);
  const [observed, setObserved] = useState<{ draftBaseline: string; project: JournalProject } | null>(null);
  const syncPending = useRef(false);
  const observedUpdates = useRef(0);
  const journalSavedVersion = useDocxWorkspaceStore((state) => state.savedVersion);
  const candidateCommand = useRef<{
    getTemplates: NonNullable<DocxAgentRegistration["getFormatCandidateTemplates"]>;
    prepare: NonNullable<DocxAgentRegistration["prepareFormatCandidate"]>;
  } | null>(null);
  const [preview, setPreview] = useState<DocxRenderPreview | null>(null);
  const [pdfView, setPdfView] = useState<"latest" | DocxRender | null>(null);
  const showPdf = pdfView !== null;
  const [exportingPdf, setExportingPdf] = useState(false);
  const [anonymousPublication, setAnonymousPublication] = useState(false);
  const [exportPublicationReview, setExportPublicationReview] = useState<{ format: "docx" | "pdf"; findings: readonly PublicationFinding[] } | null>(null);
  const [pendingPdfExport, setPendingPdfExport] = useState<DocxRender | null>(null);
  const [checkedTarget, setCheckedTarget] = useState<{ paraId: string } | null>(null);
  const closeRequested = useDocxWorkspaceStore((state) => state.closeRequested);
  const handledClose = useRef(0);
  const closeAction = useRef<() => boolean | Promise<boolean>>(() => false);
  useEffect(() => {
    if (handledClose.current === closeRequested) return;
    handledClose.current = closeRequested;
    closeAction.current();
  }, [closeRequested]);
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const suggestionRef = useRef<Suggestion | null>(null);
  const [taskReady, setTaskReady] = useState(false);
  const appliedTasks = useRef(new Map<string, DocxRecoveryApplied & { suggestion?: Suggestion }>());
  const taskOperations = useRef(new Map<string, DocxRecoveryOperation>(
    (initialRecovery.current?.taskState?.operations ?? []).map((operation) => [operation.operationId, operation]),
  ));
  const [recoveredActivities, setRecoveredActivities] = useState<DocxActivity[]>([]);
  const recoveredProposalIds = useRef(new Set<string>());
  const recoveredBytes = useRef(initialRecovery.current?.bytes);
  const [resuming, setResuming] = useState(false);
  const recoveryReady = useRef(!initialRecovery.current?.taskState);
  const retryResume = useRef<() => void>(() => {});
  const pendingCheckpoint = useRef<(DocxRecoverySnapshot & { taskState: DocxRecoveryTaskState }) | null>(null);
  const checkpointCurrent = useRef<() => Promise<void>>(async () => {});
  const receiptCheckpoint = useRef<{ metadata: DocxRecoveryMetadata; document: DocxDocumentIdentity } | null>(null);
  const fixedSavePending = useRef(false);
  const deferredWithdrawals = useRef<DocxRecoveryReceipt[]>([]);
  const receipts = useRef<DocxRecoveryReceipt[]>([]);
  const [pendingReceipts, setPendingReceipts] = useState(0);
  const receiptWriting = useRef(false);
  const receiptFailure = useRef<string | null>(null);
  const identityRef = useRef<() => DocxDocumentIdentity>(() => { throw new Error("DOCX is not ready."); });
  const [revision, setRevision] = useState(0);
  // A recovered package has never been saved by the fresh editor session.
  // Keep automation revisions native; -1 marks the missing saved revision.
  const [savedRevision, setSavedRevision] = useState(recovery ? -1 : 0);
  const [saving, setSaving] = useState(false);
  const [pendingSave, setPendingSave] = useState<DocxSave | null>(null);
  const [refusedSave, setRefusedSave] = useState<{ checkpoint: string; reason: DocxRecoveryRefusal } | null>(null);
  const [checking, setChecking] = useState(false);
  const checkInFlight = useRef(false);
  const draftCheckAction = useRef<(world: JournalWorld, options?: DraftCheckOptions) => Promise<void>>(async () => {});
  const [check, setCheck] = useState<JournalCheck | null>(project.latest_check);
  const [checkRefresh, setCheckRefresh] = useState<TemplateCheckRefresh | null>(null);
  const [closePrompt, setClosePrompt] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const editorRef = useRef<WordDocumentRef>(null);
  const originalEditorRef = useRef<WordDocumentRef>(null);
  const editorInstance = useRef<DocxEditorInstance | null>(null);
  const [editorReady, setEditorReady] = useState(false);
  const sessionRef = useRef<DocxSession | null>(null);
  const liveSaveRef = useRef<NonNullable<DocxAgentRegistration["save"]>>(async () => { throw new Error("The DOCX editor is not ready."); });
  const liveCheckRef = useRef<(request: { template: string; signal?: AbortSignal }) => Promise<DocxTemplateCheckResult>>(async () => { throw new Error("The DOCX editor is not ready."); });
  const liveFormatRef = useRef<(query: DocxFormatReadQuery) => Promise<DocxFormatReadResult>>(async () => { throw new Error("The DOCX editor is not ready."); });
  const livePrepareFontsRef = useRef<() => Promise<unknown>>(async () => { throw new Error("The DOCX editor is not ready."); });
  const liveExportRef = useRef<() => Promise<unknown>>(async () => { throw new Error("The DOCX editor is not ready."); });
  const formatReaderRef = useRef<{ session: DocxSession; read: ReturnType<typeof createDocxFormatReader> } | null>(null);
  const formatDocumentRef = useRef({ sessionId: "", filename: "", baselineId: "", savedRevision: 0 });
  const recoveryQueueRef = useRef<Promise<void>>(Promise.resolve());
  const recoveryEpoch = useRef(0);
  const [sessionId, setSessionId] = useState(() => `docx:${crypto.randomUUID()}`);
  const editApproval = usePendingDocxEditApproval(appProjectId, sessionId);
  const openingSessionId = useRef(sessionId);
  const registeredSession = useRef<string | null>(null);
  const stopRef = useRef<AbortController | null>(null);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const alive = useRef(true);
  const [fontMeasurement, setFontMeasurement] = useState<FontMeasurementState>({ measurer: "fixed", resolving: true });
  const [fontStatus, setFontStatus] = useState<DocxFontStatus>({ probed: false, missing: [], aliases: [] });
  const [fontLoadError, setFontLoadError] = useState<string | null>(null);
  const fontStatusRef = useRef(fontStatus);
  const fontPreparationError = useRef<string | null>(null);
  const fontRefreshQueue = useRef<Promise<unknown>>(Promise.resolve());
  const [fontRevision, setFontRevision] = useState(0);
  const [fontMappings, setFontMappings] = useState<DocxFontAlias[]>([]);
  const fontMappingsRef = useRef<DocxFontAlias[]>([]);
  const [fontFixesRunning, setFontFixesRunning] = useState(0);
  const beginFontFix = useCallback(() => {
    setFontFixesRunning((count) => count + 1);
    return () => setFontFixesRunning((count) => count - 1);
  }, []);
  const fontPackRevision = useFontPacksStore((state) => state.revision);
  const seenFontPackRevision = useRef(fontPackRevision);
  const fontPreviewAllowed = useRef(false);
  const [fontDeclarationState, setFontDeclarationState] = useState<{
    sessionId: string;
    declarations: ReturnType<typeof docxFontDeclarations>;
  }>();
  const declarations = fontDeclarationState?.sessionId === sessionId ? fontDeclarationState.declarations : null;
  const fontReport = useDocxFontReport(declarations, world, check?.check_id);
  const createFontResolver = useCallback((previewMappings: readonly DocxFontAlias[] = [], cacheForPdf = true) => createDocxFontResolver({
    previewMappings,
    cacheForPdf,
    onError: (cause) => {
      fontPreparationError.current = String(cause);
      if (alive.current) setFontLoadError(String(cause));
    },
    onStatus: (value) => { fontStatusRef.current = value; if (alive.current) setFontStatus(value); },
  }), []);
  const [localFontResolver, setLocalFontResolver] = useState(() => createFontResolver());
  const fonts = useFonts(localFontResolver);
  const [readOnlyFontResolver, setReadOnlyFontResolver] = useState(() => createDocxFontResolver({ cacheForPdf: false }));
  const readOnlyFonts = useFonts(readOnlyFontResolver);
  const refreshFonts = useCallback((edits?: readonly DocxFontPreviewEdit[]) => {
    const editor = editorInstance.current;
    const refreshing = fontRefreshQueue.current.then(async () => {
      if (!editor || !alive.current || editorInstance.current !== editor) throw new Error(text.notReady);
      if (edits && (!fontPreviewAllowed.current || useWorkspaceSurfaceStore.getState().active !== "word")) throw new Error(text.fonts.previewFailed);
      const packRevision = useFontPacksStore.getState().revision;
      const refreshExactFaces = !edits || seenFontPackRevision.current !== packRevision;
      let next = fontMappingsRef.current;
      if (edits) {
        const byFamily = new Map(fontMappingsRef.current.map(({ from, to }) => [docxFontFamilyKey(from), { from, to }] as const));
        for (const { from, to } of edits) {
          const key = docxFontFamilyKey(from);
          if (to) byFamily.set(key, { from, to });
          else byFamily.delete(key);
        }
        next = [...byFamily.values()];
      }
      fontPreparationError.current = null;
      setFontLoadError(null);
      fontStatusRef.current = { probed: false, missing: [], aliases: [] };
      setFontStatus(fontStatusRef.current);
      await editor.setFonts(createFontResolver(next, refreshExactFaces));
      if (!alive.current || editorInstance.current !== editor) throw new Error(text.notReady);
      if (fontPreparationError.current) throw new Error(fontPreparationError.current);
      if (edits) {
        fontMappingsRef.current = next;
        setFontMappings(next);
      }
      if (refreshExactFaces) {
        seenFontPackRevision.current = packRevision;
        setReadOnlyFontResolver(() => createDocxFontResolver({ cacheForPdf: false }));
        setFontRevision((value) => value + 1);
      }
      return { status: fontStatusRef.current, measurement: editor.fontMeasurement() };
    });
    fontRefreshQueue.current = refreshing.catch(() => {});
    return refreshing;
  }, [createFontResolver, text.fonts.previewFailed, text.notReady]);
  useEffect(() => {
    if (!editorReady || fontFixesRunning || fontPackRevision === seenFontPackRevision.current) return;
    seenFontPackRevision.current = fontPackRevision;
    void refreshFonts().catch((cause) => { if (alive.current) setFontLoadError(String(cause)); });
  }, [editorReady, fontFixesRunning, fontPackRevision, refreshFonts]);
  useEffect(() => {
    const tree = editorInstance.current?.surface?.session;
    if (!editorReady || !tree) return;
    const timer = window.setTimeout(() => setFontDeclarationState({ sessionId, declarations: docxFontDeclarations(tree) }), revision === 0 ? 0 : 300);
    return () => window.clearTimeout(timer);
  }, [editorReady, revision, sessionId]);
  const busySave = useRef(false);
  const discardingRef = useRef(false);
  const interactionRoot = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = interactionRoot.current;
    if (!root) return;
    return registerDocxHistory(root, () => editorInstance.current);
  }, []);
  identityRef.current = () => {
    if (!source) throw new Error("The DOCX source is not loaded.");
    return { sessionId, appProjectId, workbenchProjectId: project.project_id,
      baselineId, sourceSha256: source.source_sha256, sessionRevision: sessionRef.current?.revision() ?? revision, savedRevision };
  };
  const dirty = revision !== savedRevision;
  const retainedProject = observed?.draftBaseline === baselineId ? observed.project :
    templateState?.projects.find((item) => item.project_id === project.project_id) ?? project;
  const newerSavedVersion = observed?.draftBaseline === baselineId && observed.project.baseline_id !== baselineId;
  const boundTemplateId = retainedProject.binding?.world_version_id;
  const catalog = templateState ? journalTemplates(templateState) : [];
  const selectedTemplate = catalog.find((item) => item.version_id === world?.version_id);
  const boundTemplate = catalog.find((item) => item.version_id === boundTemplateId);
  const activeTemplate = selectedTemplate ?? boundTemplate;
  const activeTemplateLabel = world?.journal_name ?? activeTemplate?.journal_name;
  const activeTemplateWorldId = world?.template ? world.version_id : undefined;
  useEffect(() => {
    if (!world?.template && !project.binding) return;
    let active = true;
    const observedAtLoad = observedUpdates.current;
    void journalRequest<JournalState>("/api/state").then((state) => {
      if (!active) return;
      setTemplateState(state);
      if (observedAtLoad === observedUpdates.current && !checkInFlight.current &&
          useDocxWorkspaceStore.getState().savedVersion === journalSavedVersion && identityRef.current().baselineId === baselineId) {
        const latest = state.projects.find((item) => item.project_id === project.project_id)?.latest_check;
        setCheck(latest ?? null);
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [baselineId, project.binding, project.project_id, journalSavedVersion, world]);
  useTauriEvent(JOURNAL_WORKBENCH_SYNC, () => {
    if (syncPending.current || busySave.current || checkInFlight.current) return;
    const savedVersion = useDocxWorkspaceStore.getState().savedVersion;
    syncPending.current = true;
    void journalRequest<JournalProject>(journalQuery("/api/project", { project_id: project.project_id })).then((current) => {
      if (!alive.current || identityRef.current().baselineId !== baselineId || busySave.current || checkInFlight.current ||
          useDocxWorkspaceStore.getState().savedVersion !== savedVersion) return;
      if (journalProjectChanged(retainedProject, current) || (current.baseline_id !== baselineId && !newerSavedVersion)) {
        observedUpdates.current += 1;
        setObserved({ draftBaseline: baselineId, project: current });
        setCheck(current.latest_check);
      }
    }).catch(() => {}).finally(() => { syncPending.current = false; });
  }, editorReady);
  useEffect(() => {
    setFormatCandidate((candidate) => {
      if (candidate?.phase !== "ready") return candidate;
      const { adoption, review } = candidate;
      const observedBindingChanged = observed?.draftBaseline === baselineId &&
        (observed.project.binding?.binding_id ?? null) !== adoption.record.target_binding_id;
      return !newerSavedVersion && !observedBindingChanged && sessionId === adoption.sessionId && revision === adoption.revision && baselineId === adoption.captured.baseline_id
        ? candidate : { phase: "conflict", review };
    });
  }, [baselineId, newerSavedVersion, observed, revision, sessionId]);
  const recoveryConflict = !!recovery && baselineId === recovery.baseBaselineId && project.baseline_id !== recovery.baseBaselineId;
  const streaming = suggestion?.phase === "streaming";
  const saveRefused = !!pendingCheckpoint.current && refusedSave?.checkpoint === `${pendingCheckpoint.current.recoveryKey}:${pendingCheckpoint.current.contentSha256}`;
  const saveProblem = recoveryConflict || (saveRefused && refusedSave?.reason === "BASELINE_CONFLICT")
    ? text.recovery.conflict : saveRefused ? text.recovery.saveRefused : null;
  const saveBlocked = !editorReady || saving || adopting || checking || recoveryConflict || resuming || !taskReady || saveRefused || discarding;
  const canSave = !saveBlocked && (dirty || !!pendingSave);
  const checkCurrent = check?.validity === "CURRENT" && !newerSavedVersion && !dirty && !pendingSave &&
    check.baseline_id === baselineId && check.world_version_id === world?.version_id;
  const checkedBytes = sidePanel === "check" && checkCurrent ? savedBytes.current : null;
  const checkedPublicationReview = useMemo(() => checkedBytes ? inspectDocxPublicationReview(checkedBytes) : [], [checkedBytes]);
  const pendingCheckRefresh = checkRefresh && checkRefresh.previous.version_id === world?.version_id &&
    checkRefresh.baselineId === baselineId && checkRefresh.sessionId === sessionId && checkRefresh.revision === revision ? checkRefresh : null;
  const hasSuggestion = !!suggestion && ["streaming", "reviewing"].includes(suggestion.phase);
  const versionRestoreBlocked = dirty ? "dirty" : saveBlocked || pendingSave || pendingReceipts || hasSuggestion ||
    !reviewLoaded || formatCandidate?.phase === "running" ? "busy" : null;
  const closeBlocked = saving || adopting || checking || discarding || !!versionRestoreLock.current || (pendingReceipts > 0 && !fixedSavePending.current);
  const recordMaterialSelection = useCallback((surface: "working" | "original", selection: DocxMaterialSelection | null) => {
    if (surface === "working") setWorkingMaterialSelection(selection);
    else setOriginalMaterialSelection(selection);
  }, []);
  const captureWorkingSelection = useCallback((editor: DocxEditorInstance, snapshot?: EditorSnapshot) => {
    const current = snapshot ?? editor.snapshot();
    const materialSelection = readDocxMaterialSelection(editor, current);
    recordMaterialSelection("working", materialSelection);
    const selection = current.selection;
    const session = sessionRef.current;
    if (!selection || !session) { setWorkingViewSelection(null); return; }
    const paraId = "paraId" in selection.from && "paraId" in selection.to && selection.from.paraId === selection.to.paraId
      ? selection.from.paraId : undefined;
    const surfaceSelection = editor.surface?.state().selection;
    const collapsedModelOffset = surfaceSelection &&
      surfaceSelection.anchor.paragraphId === surfaceSelection.head.paragraphId &&
      surfaceSelection.anchor.offset === surfaceSelection.head.offset
      ? surfaceSelection.anchor.offset
      : undefined;
    setWorkingViewSelection({ revision: String(session.revision()), paraId,
      ...(collapsedModelOffset === undefined ? {} : { collapsedModelOffset }),
      quote: current.selectionCollapsed ? undefined : materialSelection?.quote ?? editor.query({ type: "selectedText" }) });
  }, [recordMaterialSelection]);
  const captureOriginalSelection = useCallback((editor: DocxEditorInstance) => {
    recordMaterialSelection("original", readDocxMaterialSelection(editor));
    const current = editor.snapshot();
    const selection = current.selection;
    if (!selection || !initialSourceRef.current) { setOriginalViewSelection(null); return; }
    const paraId = "paraId" in selection.from && "paraId" in selection.to && selection.from.paraId === selection.to.paraId
      ? selection.from.paraId : undefined;
    setOriginalViewSelection({ revision: initialSourceRef.current.source_sha256, paraId,
      quote: current.selectionCollapsed ? undefined : editor.query({ type: "selectedText" }) });
  }, [recordMaterialSelection]);
  useEffect(() => {
    useDocxWorkspaceStore.getState().setClosingBlocked(closeBlocked);
    return () => useDocxWorkspaceStore.getState().setClosingBlocked(false);
  }, [closeBlocked]);

  useEffect(() => {
    const unsaved = dirty || !!pendingSave;
    const unfinished = unsaved || closeBlocked;
    const stopLeave = registerProjectLeaveGuard(async (leave) => {
      if (leave.projectId !== appProjectId) return true;
      if (closeBlocked) return false;
      if (unsaved) useWorkspaceSurfaceStore.getState().showWord();
      return closeAction.current();
    });
    const stopOwner = registerEditorMutationOwner({
      projectId: () => appProjectId,
      setLocked: (locked) => { if (interactionRoot.current) interactionRoot.current.inert = locked; },
      flush: () => { if (unfinished) throw new Error(text.closeHelp); },
    });
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!unfinished) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      stopLeave();
      stopOwner();
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [appProjectId, dirty, pendingSave, closeBlocked, text.closeHelp]);

  const flushReceipts = useCallback(async () => {
    if (receiptWriting.current || fixedSavePending.current) return;
    receiptWriting.current = true;
    try {
      while (receipts.current.length) {
        const receipt = receipts.current[0];
        await settleDocxTaskActivity(appProjectId, initialProject.current.project_id,
          receipt.proposalId, receipt.document, receipt.outcome);
        receipts.current.shift();
        if (alive.current && receipts.current.length) setPendingReceipts(receipts.current.length);
      }
      const checkpoint = receiptCheckpoint.current;
      if (checkpoint) {
        const cleanup = recoveryQueueRef.current.then(async () => {
          const current = identityRef.current();
          if (receiptCheckpoint.current !== checkpoint || fixedSavePending.current || busySave.current ||
            receipts.current.length || deferredWithdrawals.current.length || appliedTasks.current.size || taskOperations.current.size ||
            current.sessionId !== checkpoint.document.sessionId ||
            current.sessionRevision !== checkpoint.document.sessionRevision ||
            current.sessionRevision !== current.savedRevision ||
            current.baselineId !== checkpoint.document.baselineId ||
            current.sourceSha256 !== checkpoint.document.sourceSha256) return;
          if (await discardDocxRecovery(checkpoint.metadata)) receiptCheckpoint.current = null;
        });
        recoveryQueueRef.current = cleanup.then(() => undefined, () => undefined);
        await cleanup;
      }
      if (alive.current) setPendingReceipts(receipts.current.length);
      if (alive.current && receiptFailure.current) {
        const previousError = receiptFailure.current;
        setError((current) => current === previousError ? null : current);
        receiptFailure.current = null;
      }
    } catch (cause) {
      receiptFailure.current = String(cause);
      if (alive.current) setError(receiptFailure.current);
    }
    finally { receiptWriting.current = false; }
  }, [appProjectId]);
  const recordOutcome = useCallback((proposalId: string, outcome: DocxProposalOutcome, document = identityRef.current()) => {
    if ((busySave.current || fixedSavePending.current) && outcome.kind === "withdrawn") {
      deferredWithdrawals.current.push({ proposalId, document, outcome });
      return;
    }
    receipts.current.push({ proposalId, document, outcome });
    setPendingReceipts(receipts.current.length);
    if (!busySave.current && !fixedSavePending.current) {
      void checkpointCurrent.current().then(flushReceipts).catch((cause) => { if (alive.current) setError(String(cause)); });
    }
  }, [flushReceipts]);

  const updateSuggestion = useCallback((next: Suggestion | null) => {
    suggestionRef.current = next;
    setSuggestion(next);
    if (next?.phase === "streaming" || next?.phase === "reviewing") setSidePanel("suggestion");
    else if (!next) setSidePanel((current) => current === "suggestion" ? null : current);
  }, []);

  useEffect(() => {
    let active = true;
    alive.current = true;
    const snapshot = initialRecovery.current;
    void loadDocxSource(initialProject.current.project_id, snapshot?.baseBaselineId ?? initialProject.current.baseline_id)
      .then(async (value) => {
        if (!active) return;
        if (snapshot && (snapshot.appProjectId !== appProjectId || snapshot.workbenchProjectId !== value.project_id || snapshot.baseBaselineId !== value.baseline_id || snapshot.sourceSha256 !== value.source_sha256)) {
          throw new Error(sourceMismatchMessage.current);
        }
        initialSourceRef.current = value;
        savedBytes.current = value.bytes;
        const opened = snapshot ? { ...value, bytes: snapshot.bytes } : value;
        setSource(opened);
        const retained = await readCandidateReview(value.project_id);
        if (!active || !retained.review) return;
        const record = retained.review;
        pendingCandidate.current = { checkId: record.candidate_check_id };
        const [restoredReview, originalHash] = await Promise.all([
          loadCandidateReviewView(record, value.filename),
          wordOriginalSha256(appProjectId, value.project_id, sourcePath).catch(() => undefined),
        ]);
        const review = { ...restoredReview, layout: retained.layout };
        if (!active) return;
        const sameBasis = retained.status === "ready" && originalHash === record.original_source_sha256 &&
          value.baseline_id === record.target_baseline_id && value.source_sha256 === record.target_source_sha256 &&
          (snapshot?.contentSha256 ?? value.source_sha256) === record.input_source_sha256;
        const validation = sameBasis && await validateDocxFormatCandidateBytes(opened.bytes, review.bytes);
        if (!active) return;
        const rejected = validation && validation.status === "rejected";
        const matches = sameBasis && !rejected &&
          savedBytes.current === value.bytes && (sessionRef.current?.revision() ?? 0) === 0;
        pendingCandidate.current = { checkId: record.candidate_check_id, basis: matches ? {
          sessionId: openingSessionId.current, sessionRevision: 0, baselineId: value.baseline_id, sourceSha256: value.source_sha256,
        } : null };
        if (!matches) setFormatCandidate({ phase: "conflict", review, reason: rejected ? candidateStructureMessage.current : undefined });
        else if (!review.changes.length && !review.unconfirmedChanges.length) setFormatCandidate({ phase: "unchanged", review });
        else setFormatCandidate({ phase: "ready", review, adoption: {
          captured: opened, sessionId: openingSessionId.current, revision: 0, record,
        } });
        setSidePanel((panel) => panel ?? "format");
      })
      .catch((cause) => { if (active) setError(String(cause)); })
      .finally(() => { if (active) setReviewLoaded(true); });
    return () => {
      active = false;
      alive.current = false;
      candidateRun.current?.abort();
      stopRef.current?.abort();
      unsubscribeRef.current?.();
      if (registeredSession.current) unregisterDocxAgentSession(registeredSession.current);
      registeredSession.current = null;
      sessionRef.current?.dispose();
      useAgentWorkspaceStore.getState().clearView(appProjectId, `docx:${initialProject.current.project_id}`);
    };
  }, [appProjectId, sourcePath]);

  const taskStateAtExport = useCallback((): DocxRecoveryTaskState => ({
    document: { ...identityRef.current() },
    applied: [...appliedTasks.current.values()].map(({ proposalId, document }) => ({ proposalId, document: { ...document } })),
    receipts: receipts.current.map((receipt) => ({ ...receipt, document: { ...receipt.document } })),
    operations: [...taskOperations.current.values()],
  }), []);

  const captureWorkingSnapshot = useCallback(() => {
    const session = sessionRef.current;
    const editor = editorInstance.current;
    if (!session || !editor) throw new Error(text.notReady);
    const { sessionRevision: revision, savedRevision } = identityRef.current();
    const retained = recoveredBytes.current ?? (revision === savedRevision ? savedBytes.current : null);
    return retained ? { revision, bytes: Promise.resolve(new Uint8Array(retained).buffer) } : editor.captureSnapshot();
  }, [text.notReady]);

  const queueRecoveryWrite = useCallback((
    source: DocxSource, baseBaselineId: string, exportRevision: number, bytes: ArrayBuffer,
    taskState: DocxRecoveryTaskState,
  ): Promise<DocxRecoveryMetadata> => {
    const write = recoveryQueueRef.current.then(() => saveDocxRecovery({
      appProjectId, workbenchProjectId: source.project_id, baseBaselineId,
      sourceSha256: source.source_sha256,
    }, exportRevision, bytes, taskState));
    recoveryQueueRef.current = write.then(() => undefined, () => undefined);
    return write;
  }, [appProjectId]);

  const checkpoint = useCallback(() => {
    const epoch = recoveryEpoch.current;
    const write = recoveryQueueRef.current.then(async () => {
      const editor = editorInstance.current;
      const session = sessionRef.current;
      if (!editor || !session || !source || !alive.current || discardingRef.current ||
        fixedSavePending.current || !recoveryReady.current || epoch !== recoveryEpoch.current) return;
      const capture = captureWorkingSnapshot();
      const taskState = taskStateAtExport();
      const bytes = await capture.bytes;
      if (alive.current && !discardingRef.current && epoch === recoveryEpoch.current) {
        const metadata = await saveDocxRecovery({ appProjectId, workbenchProjectId: taskState.document.workbenchProjectId,
          baseBaselineId: taskState.document.baselineId, sourceSha256: taskState.document.sourceSha256 }, capture.revision, bytes, taskState);
        receiptCheckpoint.current = { metadata, document: taskState.document };
      }
    });
    recoveryQueueRef.current = write.then(() => undefined, () => undefined);
    return write;
  }, [appProjectId, captureWorkingSnapshot, source, taskStateAtExport]);
  checkpointCurrent.current = checkpoint;

  useEffect(() => {
    if (!source || !dirty || saving || adopting || checking || discarding || pendingSave || resuming) return;
    const scheduledRevision = revision;
    const timer = window.setTimeout(() => {
      if (sessionRef.current?.revision() !== scheduledRevision) return;
      void checkpoint().catch((cause) => { if (alive.current) setError(String(cause)); });
    }, RECOVERY_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [adopting, checking, checkpoint, dirty, discarding, pendingSave, resuming, revision, saving, source]);

  const ready = useCallback((editor: DocxEditorInstance) => {
    editorInstance.current = editor;
    setEditorReady(true);
    unsubscribeRef.current?.();
    if (registeredSession.current) unregisterDocxAgentSession(registeredSession.current);
    sessionRef.current?.dispose();
    const session = createDocxSession(editor);
    sessionRef.current = session;
    const identity = identityRef.current();
    registerDocxAgentSession({
      sessionId,
      appProjectId,
      workbenchProjectId: initialProject.current.project_id,
      title: initialProject.current.name,
      filename: source?.filename ?? initialProject.current.name,
      baselineId: identity.baselineId,
      savedRevision: identity.savedRevision,
      sourceSha256: identity.sourceSha256,
      session,
      getFormatCandidateTemplates: () => candidateCommand.current!.getTemplates(),
      getFormatCandidateBasis: () => {
        const pending = pendingCandidate.current;
        if (pending?.basis === undefined) return undefined;
        const { basis } = pending;
        const current = identityRef.current();
        return { check_id: pending.checkId, matches: !!basis && current.sessionId === basis.sessionId &&
          current.sessionRevision === basis.sessionRevision && current.baselineId === basis.baselineId && current.sourceSha256 === basis.sourceSha256 };
      },
      prepareFormatCandidate: (request) => candidateCommand.current!.prepare(request),
      prepareFonts: () => livePrepareFontsRef.current(),
      exportDocument: () => liveExportRef.current(),
      reveal: async ({ paragraphRef, paraId, expectedRevision, signal }) => {
        if (signal?.aborted) return;
        if (expectedRevision !== undefined && session.revision() !== expectedRevision) {
          throw new Error("The Word navigation target belongs to an earlier revision. Refresh the working copy context.");
        }
        const paragraphs = session.listParagraphs();
        const paragraph = paragraphRef ? paragraphs.find((item) => item.handle.ref === paragraphRef)
          : paraId ? paragraphs.find((item) => item.paraId === paraId) : undefined;
        if ((paragraphRef || paraId) && !paragraph?.paraId) throw new Error("The Word navigation paragraph is no longer present.");
        // Commit visibility before the imperative editor measures its viewport.
        flushSync(() => {
          setMaterialView("working");
          setStackForeground("current");
          setPdfView(null);
          setShowCandidate(false);
          closeVersions();
          useWorkspaceSurfaceStore.getState().showWord();
        });
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        if (signal?.aborted) return;
        if (!alive.current || sessionRef.current !== session) throw new Error("The Word working copy closed before navigation completed.");
        if (expectedRevision !== undefined && session.revision() !== expectedRevision) {
          throw new Error("The Word working copy changed before navigation completed.");
        }
        if (paragraph?.paraId) {
          if (!editor.scrollToAnchor({ paraId: paragraph.paraId })) throw new Error("The Word navigation paragraph has no visible layout position.");
          editor.highlightAnchor({ paraId: paragraph.paraId });
        }
      },
      readFormat: (query) => liveFormatRef.current(query),
      isContinuousEditBlocked: () => busySave.current || fixedSavePending.current || discardingRef.current,
      save: (request) => liveSaveRef.current(request),
      check: (request) => liveCheckRef.current(request),
      onTaskOperation: async (operation) => {
        taskOperations.current.set(operation.operationId, operation);
        await checkpointCurrent.current();
        if (!receiptCheckpoint.current?.metadata.taskState?.operations?.some(
          (recorded) => recorded.operationId === operation.operationId,
        )) throw new Error("The DOCX operation completed, but its recovery checkpoint is pending.");
      },
      onTaskOperationRecorded: async (operationId) => {
        const operation = taskOperations.current.get(operationId);
        if (!operation) return;
        const result = operation.result as DocxTaskOperationResult;
        const changed = (result.operation === "replace_range" || result.operation === "format" ||
          result.operation === "format_batch" || result.operation === "import_styles" ||
          result.operation === "apply" || result.operation === "write_equation") && result.ok && result.result.changed;
        if (changed) return;
        // Native has retained the actual result (and verified saved source bytes).
        // It no longer belongs to a later unsaved edit's recovery state.
        taskOperations.current.delete(operationId);
        const checkpoint = receiptCheckpoint.current;
        if (!checkpoint) return;
        const cleanup = recoveryQueueRef.current.then(async () => {
          const current = identityRef.current();
          if (receiptCheckpoint.current !== checkpoint || fixedSavePending.current || busySave.current ||
            receipts.current.length || deferredWithdrawals.current.length || taskOperations.current.size ||
            current.sessionId !== checkpoint.document.sessionId ||
            current.sessionRevision !== checkpoint.document.sessionRevision ||
            current.sessionRevision !== current.savedRevision ||
            current.baselineId !== checkpoint.document.baselineId ||
            current.sourceSha256 !== checkpoint.document.sourceSha256) return;
          if (await discardDocxRecovery(checkpoint.metadata)) receiptCheckpoint.current = null;
        });
        recoveryQueueRef.current = cleanup.then(() => undefined, () => undefined);
        await cleanup;
      },
      canPresentSuggestion: () => !discardingRef.current && !["streaming", "reviewing"].includes(suggestionRef.current?.phase ?? ""),
      onTaskSuggestion: (activity, target) => {
        if (!alive.current) throw new Error("The DOCX review surface closed.");
        if (target.paraId) editor.highlightAnchor({ paraId: target.paraId }, { className: "oleafly-docx-target", timeoutMs: null });
        updateSuggestion({ target, proposed: activity.event.type === "runtime" && activity.event.event.kind === "proposed" ? activity.event.event.proposed : "", phase: "reviewing", activity });
      },
      onSuggestion: (event) => {
        if (!alive.current) return;
        if (event.phase === "streaming" && stopRef.current !== event.controller) {
          if (suggestionRef.current?.phase === "streaming") throw new Error("A DOCX suggestion is already streaming.");
          stopRef.current = event.controller;
          if (event.target.paraId) editor.highlightAnchor({ paraId: event.target.paraId }, { className: "oleafly-docx-target", timeoutMs: null });
        }
        if (event.phase !== "streaming" && stopRef.current === event.controller) stopRef.current = null;
        updateSuggestion({ target: event.target, proposed: event.proposed, phase: event.phase });
      },
      onApplied: (target, proposed) => {
        if (alive.current) updateSuggestion({ target, proposed, phase: "applied" });
      },
    });
    registeredSession.current = sessionId;
    const snapshot = recoveredBytes.current ? initialRecovery.current : undefined;
    if (snapshot?.taskState) {
      const initialRevision = session.revision();
      const resumeDocument = { ...identityRef.current() };
      retryResume.current = () => {
      setResuming(true);
      void resumeDocxRecovery(snapshot, resumeDocument).then((activities) => {
        if (!alive.current) return;
        setRecoveredActivities(activities);
        for (const activity of activities) {
          if (!activity.proposalId) continue;
          if (session.revision() === initialRevision) {
            appliedTasks.current.set(activity.proposalId, { proposalId: activity.proposalId, document: activity.document });
            recoveredProposalIds.current.add(activity.proposalId);
          } else recordOutcome(activity.proposalId, { kind: "withdrawn" });
        }
        recoveryReady.current = true;
        setTaskReady(true);
      }).catch((cause) => { if (alive.current) setError(String(cause)); })
        .finally(() => { if (alive.current) setResuming(false); });
      };
      retryResume.current();
    } else setTaskReady(true);
    let previousRevision = session.revision();
    const refresh = () => {
      const changed = session.revision() !== previousRevision;
      previousRevision = session.revision();
      if (changed) {
        recoveredBytes.current = undefined;
        for (const id of recoveredProposalIds.current) {
          appliedTasks.current.delete(id);
          recordOutcome(id, { kind: "withdrawn" });
        }
        recoveredProposalIds.current.clear();
      }
      setRevision(session.revision());
      captureWorkingSelection(editor);
      const pending = suggestionRef.current;
      if (pending && (pending.phase === "streaming" || pending.phase === "reviewing")) {
        let unchanged = false;
        try {
          const target = session.captureTarget(pending.target.paragraph);
          unchanged = target.original === pending.target.original && target.structure === pending.target.structure;
        } catch (cause) {
          setError(String(cause));
        }
        if (!unchanged) {
          stopRef.current?.abort();
          updateSuggestion({ ...pending, phase: "withdrawn" });
          if (pending.activity) recordOutcome(pending.activity.id, { kind: "withdrawn" });
        }
      } else if (pending?.phase === "applied" && !session.isSuggestionApplied(pending.target, pending.proposed)) {
        updateSuggestion({ ...pending, phase: "withdrawn" });
      }
      for (const [id, applied] of appliedTasks.current) {
        if (applied.suggestion && !session.isSuggestionApplied(applied.suggestion.target, applied.suggestion.proposed)) {
          appliedTasks.current.delete(id);
          recordOutcome(id, { kind: "withdrawn" });
        }
      }
    };
    refresh();
    const documentChanged = session.subscribe(refresh);
    unsubscribeRef.current = documentChanged;
  }, [appProjectId, sessionId, source?.filename, updateSuggestion, recordOutcome, captureWorkingSelection]);

  useEffect(() => {
    if (suggestion?.phase !== "streaming" && suggestion?.phase !== "reviewing") editorRef.current?.getEditor()?.clearAnchorHighlight();
  }, [suggestion?.phase]);

  function accept() {
    const session = sessionRef.current;
    const pending = suggestionRef.current;
    if (!session || pending?.phase !== "reviewing" || discardingRef.current) return;
    // Publish the phase before the synchronous editor change event examines the old target.
    updateSuggestion({ ...pending, phase: "applied" });
    const result = session.applySuggestion(pending.target, pending.proposed);
    if (!result.ok) {
      updateSuggestion({ ...pending, phase: "withdrawn" });
      setError(result.message);
      if (pending.activity) recordOutcome(pending.activity.id, { kind: "withdrawn" });
    } else if (pending.activity) {
      appliedTasks.current.set(pending.activity.id, { proposalId: pending.activity.id, document: identityRef.current(), suggestion: pending });
      recordOutcome(pending.activity.id, { kind: "applied" });
    }
  }

  function stop() {
    stopRef.current?.abort();
    const pending = suggestionRef.current;
    if (pending) {
      updateSuggestion({ ...pending, phase: "withdrawn" });
      if (pending.activity) recordOutcome(pending.activity.id, { kind: "withdrawn" });
    }
  }

  function changeMaterialView(view: DocxMaterialView) {
    if (view === "original") revokeDocxTurnApproval(sessionId);
    setMaterialView(view);
    if (view !== "working") setOriginalKept(true);
    if (view === "working") setStackForeground("current");
    if (view === "original") setStackForeground("previous");
  }

  function clearVersionPreview() {
    versionLoad.current = null;
    setSelectedVersion(null);
    setVersionPreview(null);
    setVersionPreviewError(null);
  }

  function closeVersions() {
    clearVersionPreview();
    setSidePanel((panel) => panel === "versions" ? null : panel);
  }

  function showVersions() {
    if (sidePanel === "versions") { closeVersions(); return; }
    setPdfView(null);
    setShowCandidate(false);
    setSidePanel("versions");
  }

  async function previewVersion(version: DocxVersion) {
    if (versionPreview?.source.baseline_id === version.record.baseline_id) return;
    const loading = Symbol("DOCX version preview");
    versionLoad.current = loading;
    setSelectedVersion(version);
    setVersionPreview(null);
    setVersionPreviewError(null);
    try {
      const { project_id, baseline_id, source_sha256 } = version.record;
      const [retained, originalSha256] = await Promise.all([
        loadDocxSource(project_id, baseline_id),
        wordOriginalSha256(appProjectId, project_id, sourcePath).catch(() => undefined),
      ]);
      if (!alive.current || versionLoad.current !== loading) return;
      if (retained.project_id !== project_id || retained.baseline_id !== baseline_id || retained.source_sha256 !== source_sha256) {
        setVersionPreviewError(text.versionHistory.sourceMismatch);
        return;
      }
      revokeDocxTurnApproval(sessionId);
      setVersionPreview({ version, source: retained, originalSha256 });
    } catch {
      if (alive.current && versionLoad.current === loading) {
        setVersionPreviewError(text.versionHistory.previewFailed);
      }
    }
  }

  async function restoreVersion() {
    const editor = editorInstance.current;
    const session = sessionRef.current;
    if (!versionRestore || !editor || !session || busySave.current) return;
    if (!versionRestoreLock.current) {
      editor.surface?.flushPendingInput();
      if (versionRestoreBlocked || session.revision() !== savedRevision) return;
      if (baselineId !== versionRestore.baselineId || session.revision() !== versionRestore.revision) {
        setVersionRestore(null);
        clearVersionPreview();
        setVersionPreviewError(text.versionHistory.confirmAgain);
        return;
      }
      if (receipts.current.length || deferredWithdrawals.current.length || taskOperations.current.size) {
        setVersionRestoreError(text.versionHistory.busy);
        return;
      }
      const mode = editor.getEditingMode();
      const lock = editor.setEditingMode("viewing");
      if (!lock.ok) { setVersionRestoreError(lock.reason ?? text.notReady); return; }
      const registration = unregisterDocxAgentSession(sessionId);
      registeredSession.current = null;
      versionRestoreLock.current = { mode, registration };
    }
    setVersionRestoreError(null);
    try {
      const saved = await save(undefined, undefined, undefined, versionRestore.preview);
      if (alive.current && saved) setVersionRestore(null);
    } catch (cause) {
      if (!alive.current) return;
      if (fixedSavePending.current) setVersionRestoreError(text.versionHistory.retryRestoreHelp);
      else {
        setVersionRestore(null);
        setVersionPreviewError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (!fixedSavePending.current) {
        const held = versionRestoreLock.current;
        versionRestoreLock.current = null;
        if (held && alive.current && sessionRef.current === session) {
          const unlocked = editor.setEditingMode(held.mode);
          if (!unlocked.ok) setError(unlocked.reason ?? text.notReady);
          if (held.registration) {
            registerDocxAgentSession(held.registration);
            registeredSession.current = held.registration.sessionId;
          }
        }
      }
    }
  }

  async function annotateDocxMaterial(requireSelection: boolean) {
    const surface = materialView === "original" || (materialView === "compare" && stackForeground === "previous")
      ? "original" : "working";
    const liveEditor = surface === "original" ? originalEditorRef.current?.getEditor() : editorRef.current?.getEditor();
    if (!liveEditor) throw new Error(text.notReady);
    const selection = requireSelection ? readDocxMaterialSelection(liveEditor) : undefined;
    if (requireSelection && !selection) throw new Error(tEditor(($) => $.editor.materials.selectionMissing));
    const metadata = {
      projectId: appProjectId,
      documentId: `docx:${initialProject.current.project_id}`,
      title: (surface === "original" ? initialSourceRef.current : source)?.filename ?? project.name,
    };
    if (surface === "original") {
      const initialSource = initialSourceRef.current;
      if (!initialSource) throw new Error(text.notReady);
      const document = await captureRetainedDocxMaterial(metadata, initialSource.bytes);
      openMaterialAnnotations(document, selection?.anchor);
      return;
    }
    const session = sessionRef.current;
    if (!session) throw new Error(text.notReady);
    try {
      const captured = await captureWorkingDocxMaterial({ metadata, editor: { captureSnapshot: captureWorkingSnapshot }, session });
      if (sessionRef.current !== session || editorInstance.current !== liveEditor || session.revision() !== captured.sessionRevision) {
        throw new DocxMaterialCaptureError();
      }
      const capturedIdentity = identityRef.current();
      openMaterialAnnotations(captured.document, selection?.anchor, {
        beforeStartTask: async (taskId) => {
          if (!alive.current || sessionRef.current !== session || session.revision() !== captured.sessionRevision) {
            throw new Error(tEditor(($) => $.editor.materials.captureChanged));
          }
          await bindDocxTask(appProjectId, taskId, sessionId, captured.sessionRevision, capturedIdentity);
        },
      });
    } catch (cause) {
      if (cause instanceof DocxMaterialCaptureError) {
        throw new Error(tEditor(($) => $.editor.materials.captureChanged));
      }
      throw cause;
    }
  }

  async function save(expectedRevision?: number, signal?: AbortSignal, operation?: DocxRecoverySaveOperation, restore?: DocxVersionPreview): Promise<DocxSaveResult | undefined> {
    const session = sessionRef.current;
    const editor = editorInstance.current;
    if (!source || !session || !editor || busySave.current || discardingRef.current || checkInFlight.current || checking ||
      recoveryConflict || resuming || !taskReady || saveRefused || (versionRestoreLock.current && !restore)) {
      if (restore) throw new Error(text.versionHistory.busy);
      if (expectedRevision !== undefined) throw new Error("The DOCX working copy cannot be saved while another document operation is pending.");
      return;
    }
    if (signal?.aborted) throw new Error("The DOCX save was cancelled before it started.");
    if (expectedRevision !== undefined && session.revision() !== expectedRevision) throw new Error("The DOCX session changed before saving.");
    busySave.current = true;
    revokeDocxTurnApproval(sessionId);
    recoveryEpoch.current += 1;
    setSaving(true);
    setError(null);
    try {
      await recoveryQueueRef.current;
      let request = pendingSave;
      let snapshot = pendingCheckpoint.current;
      if (!request || !snapshot) {
        if (signal?.aborted) throw new Error("The DOCX save was cancelled before it started.");
        if (expectedRevision !== undefined && session.revision() !== expectedRevision) throw new Error("The DOCX session changed before saving.");
        if (restore) {
          const currentOriginal = await wordOriginalSha256(appProjectId, source.project_id, sourcePath).catch(() => undefined);
          if (currentOriginal === undefined || currentOriginal !== restore.originalSha256) throw new Error(text.versionHistory.sourceChanged);
          if (!alive.current || sessionRef.current !== session || session.revision() !== savedRevision) throw new Error(text.versionHistory.saveFirst);
        }
        if (!restore && !recoveredBytes.current) await editor.prepareSave({ refreshFields: expectedRevision === undefined });
        if (!alive.current || sessionRef.current !== session || editorInstance.current !== editor) throw new Error(text.notReady);
        signal?.throwIfAborted();
        if (expectedRevision !== undefined && session.revision() !== expectedRevision) throw new Error("The DOCX session changed before saving.");
        const capture = restore ? { revision: session.revision(), bytes: Promise.resolve(new Uint8Array(restore.source.bytes).buffer) }
          : captureWorkingSnapshot();
        const exportRevision = capture.revision;
        if (expectedRevision !== undefined && exportRevision !== expectedRevision) throw new Error("The DOCX session changed before saving.");
        const taskState: DocxRecoveryTaskState = restore ? { document: identityRef.current(), applied: [], receipts: [] } : taskStateAtExport();
        const bytes = await capture.bytes;
        if (signal?.aborted) throw new Error("The DOCX save was cancelled before the fixed save was created.");
        if (restore && session.revision() !== savedRevision) throw new Error(text.versionHistory.saveFirst);
        request = prepareDocxSave({ ...source, baseline_id: baselineId }, exportRevision, bytes);
        if (restore) request.reason = docxRestoreReason(restore.source.baseline_id);
        taskState.pendingSave = recoveryPendingSave(request, operation);
        snapshot = { appProjectId, workbenchProjectId: source.project_id, baseBaselineId: baselineId,
          sourceSha256: source.source_sha256, revision: exportRevision, bytes: new Uint8Array(bytes), taskState,
          recoveryKey: "", contentSha256: "", updatedAt: "" };
        pendingCheckpoint.current = snapshot;
        fixedSavePending.current = true;
        setPendingSave(request);
      }
      const committedBytes = base64ToBytes(request.content_base64);
      if (!snapshot.recoveryKey) {
        try {
          const metadata = await queueRecoveryWrite(source, request.expected_baseline_id, request.revision,
            new Uint8Array(committedBytes).buffer, snapshot.taskState);
          snapshot = { ...snapshot, ...metadata };
          pendingCheckpoint.current = snapshot;
        } catch (cause) {
          // Native save writes the checkpoint before replaying its task receipts.
          // A receipt failure can leave the fixed request durably stored already.
          const stored = await readDocxRecovery(snapshot);
          if (stored?.taskState?.pendingSave?.requestId === request.request_id &&
            stored.contentSha256 === await docxContentSha256(committedBytes)) {
            pendingCheckpoint.current = { ...stored, taskState: stored.taskState };
          }
          throw cause;
        }
      }
      signal?.throwIfAborted();
      const result = await commitDocxRecovery(snapshot);
      if (!alive.current) return;
      if ("refusal" in result) {
        if (restore) {
          pendingCheckpoint.current = null;
          fixedSavePending.current = false;
          setPendingSave(null);
          const message = result.refusal === "BASELINE_CONFLICT" ? text.versionHistory.newBaseline : text.versionHistory.restoreFailed;
          try {
            if (!await discardDocxRecovery(snapshot)) setError(text.versionHistory.clearFailed);
          } catch {
            if (alive.current) setError(text.versionHistory.clearFailed);
          }
          throw new Error(message);
        }
        setRefusedSave({ checkpoint: `${snapshot.recoveryKey}:${snapshot.contentSha256}`, reason: result.refusal });
        if (expectedRevision !== undefined) {
          const message = result.refusal === "BASELINE_CONFLICT" ? text.recovery.conflict : text.recovery.saveRefused;
          throw new DocxSaveRefused(message, { http_status: result.http_status, workbench: result.workbench });
        }
        return;
      }
      let restoreSuperseded = false;
      if (restore) {
        const state = await journalRequest<JournalState>("/api/state");
        if (!alive.current) return;
        const current = state.projects.find((item) => item.project_id === source.project_id);
        restoreSuperseded = current?.baseline_id !== result.baselineId;
      }
      const sourceSha256 = result.sourceSha256;
      const savedSource = { ...source, baseline_id: result.baselineId, source_sha256: sourceSha256 };
      // Native commit settles the frozen receipts and appends Saved before answering.
      const frozenReceipts = snapshot.taskState?.receipts ?? [];
      receipts.current = receipts.current.filter((receipt) => !frozenReceipts.some((frozen) =>
        frozen.proposalId === receipt.proposalId && frozen.outcome.kind === receipt.outcome.kind &&
        frozen.document.sessionId === receipt.document.sessionId && frozen.document.sessionRevision === receipt.document.sessionRevision));
      for (const operation of snapshot.taskState?.operations ?? []) taskOperations.current.delete(operation.operationId);
      pendingCheckpoint.current = null;
      fixedSavePending.current = false;
      setPendingSave(null);
      let savedSessionId = sessionId;
      if (restore && !restoreSuperseded) {
        appliedTasks.current.clear();
        recoveredProposalIds.current.clear();
        setRecoveredActivities([]);
        receiptCheckpoint.current = null;
        savedSessionId = replaceWorkingVersion({ ...savedSource, bytes: committedBytes });
      } else if (!restore) {
        savedBytes.current = committedBytes;
        setBaselineId(result.baselineId);
        setSource(savedSource);
        setSavedRevision(result.revision);
        identityRef.current = () => ({ sessionId, appProjectId, workbenchProjectId: source.project_id,
          baselineId: result.baselineId, sourceSha256, sessionRevision: session.revision(), savedRevision: result.revision });
        updateDocxAgentSession(sessionId, { baselineId: result.baselineId, savedRevision: result.revision, sourceSha256 });
      }
      useDocxWorkspaceStore.getState().saved();
      recoveredBytes.current = undefined;
      setCheck(null);
      try {
        const cleared = await clearDocxRecovery({ appProjectId, workbenchProjectId: source.project_id,
          baseBaselineId: request.expected_baseline_id, sourceSha256: source.source_sha256 }, committedBytes);
        if (!cleared) throw new Error(text.recovery.clearFailed);
      } catch (cause) { if (alive.current) setError(String(cause)); }
      try { await onSavedRef.current(); }
      catch (cause) { if (alive.current) setError(`${text.refreshFailed}: ${String(cause)}`); }
      if (restoreSuperseded) throw new Error(text.newBaseline);
      // The baseline save has committed. A later derivation failure is reported as such.
      let formatStatus: NonNullable<DocxSaveResult["formatStatus"]> = "not_requested";
      let formatError: string | undefined;
      if (world?.template) {
        try { await retainDocxFormat(source.project_id, result.baselineId); }
        catch (cause) { formatError = String(cause); if (alive.current) setError(formatError); }
        formatStatus = formatError ? "failed" : "recorded";
      }
      const sessionRevision = restore ? 0 : session.revision();
      const storedRevision = restore ? 0 : result.revision;
      return { baselineId: result.baselineId, revision: storedRevision, sourceSha256, formatStatus, ...(formatError ? { formatError } : {}),
        document: { sessionId: savedSessionId, baselineId: result.baselineId, sessionRevision, savedRevision: storedRevision, dirty: sessionRevision !== storedRevision } };
    } catch (cause) {
      if (restore || cause instanceof DocxSaveRefused) throw cause;
      if (alive.current) setError(String(cause));
      if (expectedRevision !== undefined) throw cause;
    } finally {
      busySave.current = false;
      if (!fixedSavePending.current) {
        receipts.current.push(...deferredWithdrawals.current);
        deferredWithdrawals.current = [];
      }
      if (alive.current) { setSaving(false); setPendingReceipts(receipts.current.length); }
      if (!fixedSavePending.current && receipts.current.length) {
        void checkpointCurrent.current().then(flushReceipts).catch((cause) => { if (alive.current) setError(String(cause)); });
      }
    }
  }

  liveSaveRef.current = async ({ expectedRevision, signal, operation }) => {
    const result = await save(expectedRevision, signal, operation);
    if (!result) throw new Error("The fixed DOCX save has not committed. Resolve the displayed save state before retrying.");
    return result;
  };
  livePrepareFontsRef.current = async () => {
    const editor = editorInstance.current;
    if (!alive.current) throw new Error("The Word working copy closed during font preparation.");
    const acquisition = await inspectRequiredDocxFonts(world);
    if (!alive.current || editorInstance.current !== editor) throw new Error("The Word working copy closed during font preparation.");
    fontReport.refresh();
    return { acquisition, ...await refreshFonts() };
  };
  liveExportRef.current = download;
  liveFormatRef.current = async (query) => {
    const session = sessionRef.current;
    const editor = editorInstance.current;
    if (!session || !editor || !source) throw new Error(text.notReady);
    formatDocumentRef.current = { sessionId, filename: source.filename, baselineId, savedRevision };
    if (formatReaderRef.current?.session !== session) {
      formatReaderRef.current = { session, read: createDocxFormatReader({
        session, captureSnapshot: () => editor.captureSnapshot(), document: () => formatDocumentRef.current,
      }) };
    }
    return formatReaderRef.current.read(query);
  };
  liveCheckRef.current = async ({ template, signal }) => {
    if (!source || sessionRef.current?.revision() !== savedRevision || pendingSave) throw new Error(text.checkSaveFirst);
    if (busySave.current || checkInFlight.current || checking || discardingRef.current) throw new Error("A document operation is in progress. Wait for it to finish before checking.");
    signal?.throwIfAborted();
    checkInFlight.current = true;
    setChecking(true);
    try {
      const state = await journalRequest<JournalState>("/api/state");
      const current = state.projects.find((item) => item.project_id === source.project_id);
      if (!current || current.baseline_id !== baselineId) throw new Error(text.newBaseline);
      signal?.throwIfAborted();
      const result = await checkJournalTemplate(current, template, "agent");
      if (alive.current) { setCheck(result); useDocxWorkspaceStore.getState().saved(); await onSavedRef.current(); }
      return { template, check: { ...result } };
    } finally {
      checkInFlight.current = false;
      if (alive.current) setChecking(false);
    }
  };

  function currentWorldId() {
    const { request, context } = useDocxWorkspaceStore.getState();
    return request?.appProjectId === appProjectId && request.project.project_id === project.project_id
      ? context?.world?.version_id
      : selectedWorld.current?.version_id;
  }

  function openJournalForDocument(versionId: string | null, checkId?: string) {
    useWorkspaceSurfaceStore.getState().openJournal({ appProjectId, manuscriptId: project.project_id, versionId, checkId });
  }

  function openCheckResults() {
    setPdfView(null);
    setShowCandidate(false);
    clearVersionPreview();
    changeMaterialView("working");
    setSidePanel("check");
  }

  function wordError(cause: unknown, fallback: string) {
    if (cause instanceof JournalWorkbenchError) {
      switch (cause.detail.code) {
        case "baseline_conflict":
        case "template_baseline_changed": return text.newBaseline;
        case "binding_conflict":
        case "template_selection_required":
        case "template_world_unavailable": return text.checkTemplateChanged;
      }
      if (cause.detail.action === "recapture_template") return text.replaceTemplate;
    }
    return fallback;
  }

  async function checkSaved(targetWorld: JournalWorld, { isSelectionCurrent, refresh }: DraftCheckOptions = {}) {
    const session = sessionRef.current;
    const selectionMatches = (versionId: string) => currentWorldId() === versionId && (isSelectionCurrent?.() ?? true);
    if (!source || !session || saveBlocked || busySave.current || checkInFlight.current || discardingRef.current ||
      !selectionMatches(targetWorld.version_id) || (refresh && (refresh !== pendingCheckRefresh || refresh.revision !== session.revision()))) return;
    const requestedRevision = session.revision();
    if (requestedRevision !== savedRevision || pendingSave) {
      useWorkspaceSurfaceStore.getState().showWord();
      setError(text.checkSaveFirst);
      return;
    }
    const startingRequest = useDocxWorkspaceStore.getState().request;
    const startingSurface = useWorkspaceSurfaceStore.getState().active;
    const startingProject = useFilesStore.getState().projectId;
    const workspaceUnchanged = () => useWorkspaceSurfaceStore.getState().active === startingSurface &&
      useFilesStore.getState().projectId === startingProject;
    const draftMatches = () => useFilesStore.getState().projectId === startingProject &&
      useDocxWorkspaceStore.getState().request === startingRequest &&
      sessionRef.current === session && session.revision() === requestedRevision;
    const checkedBaseline = baselineId;
    checkInFlight.current = true;
    setChecking(true);
    setError(null);
    setCheckRefresh(null);
    try {
      const assertDraft = (expectedWorld: string) => {
        if (!draftMatches()) throw new Error(text.checkDraftChanged);
        if (!selectionMatches(expectedWorld)) throw new Error(text.checkTemplateChanged);
      };
      assertDraft(targetWorld.version_id);
      const state = await journalRequest<JournalState>("/api/state");
      if (!alive.current) return;
      const current = state.projects.find((item) => item.project_id === source.project_id);
      if (!current || current.baseline_id !== checkedBaseline) {
        setCheck((previous) => previous ? { ...previous, validity: "STALE" } : null);
        throw new Error(text.newBaseline);
      }
      assertDraft(targetWorld.version_id);
      const reusable = current.latest_check;
      setCheck(reusable);
      if (!refresh && reusable?.validity === "CURRENT" && reusable.baseline_id === checkedBaseline && reusable.world_version_id === targetWorld.version_id) {
        if (workspaceUnchanged() && startingSurface === "word") openCheckResults();
        return;
      }
      let checkedWorld = targetWorld;
      let result: JournalCheck;
      if (targetWorld.template) {
        const prepared = refresh?.prepared ?? await prepareJournalTemplate(source.project_id, checkedBaseline, targetWorld.version_id, "user", true);
        if (!alive.current) return;
        assertDraft(targetWorld.version_id);
        if (prepared.binding?.binding_id !== current.binding?.binding_id) throw new Error(text.checkTemplateChanged);
        checkedWorld = prepared.world;
        if (checkedWorld.version_id !== targetWorld.version_id) {
          if (!prepared.refreshed) throw new Error(text.checkTemplateChanged);
          if (current.binding && !refresh) {
            setCheckRefresh({ previous: targetWorld, prepared, baselineId: checkedBaseline, revision: requestedRevision, sessionId });
            return;
          }
        }
        result = prepared.snapshot_reference
          ? await checkRetainedJournalTemplate(current, checkedWorld.version_id, "user", undefined, prepared.snapshot_reference)
          : await checkJournalTemplate(current, checkedWorld.version_id);
      } else {
        const change = journalBindingChange(current, targetWorld.version_id);
        if (change) {
          const binding = await journalRequest<JournalBinding>("/api/bind", change);
          if (binding.baseline_id !== checkedBaseline || binding.world_version_id !== targetWorld.version_id) throw new Error(text.newBaseline);
        }
        if (!alive.current) return;
        assertDraft(targetWorld.version_id);
        result = await journalRequest<JournalCheck>("/api/check", { project_id: source.project_id });
      }
      if (!alive.current) return;
      if (result.baseline_id !== checkedBaseline || result.validity !== "CURRENT") throw new Error(text.newBaseline);
      if (result.world_version_id !== checkedWorld.version_id) throw new Error(text.checkTemplateChanged);
      setCheck(result);
      let expectedWorldId = targetWorld.version_id;
      if (checkedWorld.version_id !== expectedWorldId && draftMatches() && selectionMatches(expectedWorldId)) {
        syncWordTemplate(checkedWorld);
        expectedWorldId = checkedWorld.version_id;
      } else useDocxWorkspaceStore.getState().saved();
      await onSavedRef.current();
      if (!alive.current) return;
      assertDraft(expectedWorldId);
      if (startingSurface === "word" && workspaceUnchanged()) openCheckResults();
    } catch (cause) {
      if (alive.current) {
        const message = cause instanceof Error && [text.newBaseline, text.checkDraftChanged, text.checkTemplateChanged].includes(cause.message)
          ? cause.message : wordError(cause, text.checkFailed);
        setError(message);
      }
    } finally {
      checkInFlight.current = false;
      if (alive.current) setChecking(false);
    }
  }
  draftCheckAction.current = checkSaved;
  useEffect(() => {
    const request = useDocxWorkspaceStore.getState().request;
    if (request?.appProjectId !== appProjectId || request.project.project_id !== project.project_id) return;
    const draftCheck: DocxDraftCheck = {
      dirty: dirty || !!pendingSave,
      disabled: saveBlocked,
      run: (target, isSelectionCurrent) => draftCheckAction.current(target, { isSelectionCurrent }),
      ...(pendingCheckRefresh ? { refresh: {
        fromVersionId: pendingCheckRefresh.previous.version_id,
        run: (isSelectionCurrent) => draftCheckAction.current(pendingCheckRefresh.previous, { isSelectionCurrent, refresh: pendingCheckRefresh }),
      } } : {}),
    };
    useDocxWorkspaceStore.setState({ draftCheck });
    return () => {
      if (useDocxWorkspaceStore.getState().draftCheck === draftCheck) useDocxWorkspaceStore.setState({ draftCheck: null });
    };
  }, [appProjectId, dirty, pendingCheckRefresh, pendingSave, project.project_id, saveBlocked]);

  const saveShortcut = useRef<() => void>(() => {});
  saveShortcut.current = () => { if (canSave && !closePrompt) void save(); };
  useEffect(() => {
    const root = interactionRoot.current;
    if (!root) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || useWorkspaceSurfaceStore.getState().active !== "word" ||
        !matchesShortcut(event, { key: "s", mod: true })) return;
      event.preventDefault();
      if (!event.repeat) saveShortcut.current();
    };
    root.addEventListener("keydown", onKey, true);
    return () => root.removeEventListener("keydown", onKey, true);
  }, []);

  async function download() {
    setError(null);
    try {
      if (!source) throw new Error(text.notReady);
      const capture = captureWorkingSnapshot();
      const bytes = new Uint8Array(await capture.bytes);
      const result = await downloadWithPublicationReview(bytes, source.filename);
      return { result, filename: source.filename, sessionId, sessionRevision: capture.revision, byteLength: bytes.byteLength };
    } catch (cause) {
      if (alive.current) setError(cause instanceof Error && cause.message === text.notReady ? text.notReady : text.export.failed);
      throw cause;
    }
  }

  function downloadWithPublicationReview(bytes: Uint8Array, filename: string) {
    const findings = publicationFindingsForMode(inspectDocxPublicationReview(bytes), anonymousPublication);
    if (alive.current) setExportPublicationReview(findings.length ? { format: "docx", findings } : null);
    return downloadDocxCopy(bytes, filename);
  }

  async function exportSavedPdf(confirmed?: DocxRender) {
    if (!source || !editorReady || fontMeasurement.resolving || exportingPdf) return;
    setPendingPdfExport(null);
    setExportingPdf(true);
    setError(null);
    setExportPublicationReview(null);
    const matchesVersion = (render: DocxRender) => {
      const current = identityRef.current();
      return current.baselineId === render.baseline_id && current.sourceSha256 === render.manifest.source_sha256;
    };
    try {
      const render = confirmed ?? await queryClient.fetchQuery(savedDocxRenderQuery(source.project_id, baselineId, fontRevision));
      if (!alive.current) return;
      if (!render) { setError(text.export.rendererRequired); return; }
      if (render.baseline_id !== baselineId || !matchesVersion(render)) {
        setError(text.newBaseline);
        return;
      }
      if (render.manifest.layout?.findings.some((finding) => isConfirmedDocxLayoutFinding(finding) &&
        (finding.code === "container_text_missing" || finding.code === "container_overflow"))) {
        setPdfView(render);
        setError(text.export.layoutBlocked);
        return;
      }
      const findings = publicationFindingsForMode(render.manifest.publication_review?.findings ?? [{ code: "pdf_review_unverified" }], anonymousPublication);
      const disclosed = findings.some(({ code }) => code === "pdf_review_annotations" || code === "pdf_deleted_revision_text" || code === "pdf_author_metadata");
      if (disclosed && !confirmed) {
        setPendingPdfExport(render);
        return;
      }
      const bytes = await loadDocxPdf(source.project_id, render);
      if (!alive.current) return;
      if (!matchesVersion(render)) { setError(text.newBaseline); return; }
      if (findings.length) setExportPublicationReview({ format: "pdf", findings });
      setPdfView((view) => view && view !== "latest" ? render : view);
      await downloadSavedDocxPdf(bytes, source.filename);
    } catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : text.export.failed); }
    finally { if (alive.current) setExportingPdf(false); }
  }

  function syncWordTemplate(next: JournalWorld) {
    const store = useDocxWorkspaceStore.getState();
    if (store.request?.appProjectId === appProjectId && store.request.project.project_id === project.project_id && store.context) {
      store.updateContext({ ...store.context, world: next });
    }
    store.saved();
  }

  function showRefreshedTemplate(prepared: PreparedJournalTemplate, selectedId: string | undefined) {
    if (!alive.current || !prepared.refreshed) return;
    const store = useDocxWorkspaceStore.getState();
    if (store.request?.appProjectId === appProjectId && store.request.project.project_id === project.project_id &&
        store.context && store.context.world?.version_id === selectedId) {
      store.updateContext({ ...store.context, world: prepared.world });
    }
    store.saved();
  }

  async function refreshTemplate() {
    if (checking || checkInFlight.current || busySave.current) return;
    checkInFlight.current = true;
    setChecking(true);
    setError(null);
    try {
      const prepared = await prepareJournalTemplate(project.project_id, baselineId, activeTemplateWorldId, "user", true);
      showRefreshedTemplate(prepared, activeTemplateWorldId);
    } catch (cause) {
      if (alive.current) setError(wordError(cause, text.replaceTemplate));
    } finally {
      checkInFlight.current = false;
      if (alive.current) setChecking(false);
    }
  }

  async function startFormatCandidate({ chat, signal, worldVersionId }: { chat: boolean; signal?: AbortSignal; worldVersionId?: string }) {
    const editor = editorRef.current;
    const session = sessionRef.current;
    if (!source || !editor || !session || !taskReady || !reviewLoaded || busySave.current) throw new Error(text.notReady);
    if (candidateRun.current) throw new Error(text.formatCandidate.running);
    signal?.throwIfAborted();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    candidateRun.current = controller;
    try {
      if (chat) useDocxWorkspaceStore.getState().restore();
      setShowCandidate(false);
      setPdfView(null);
      clearVersionPreview();
      changeMaterialView("working");
      setSidePanel("format");
      controller.signal.throwIfAborted();
      setError(null);
      setFormatCandidate({ phase: "running" });
      const identity = identityRef.current();
      const expectedCheckId = pendingCandidate.current?.checkId ?? null;
      const capture = captureWorkingSnapshot();
      const [bytes, originalHash] = await Promise.all([capture.bytes, wordOriginalSha256(appProjectId, source.project_id, sourcePath)]);
      const captured: DocxSource = { ...source, baseline_id: identity.baselineId, source_sha256: identity.sourceSha256, bytes: new Uint8Array(bytes) };
      let execution: { effort?: EffortLevel } | "chat-tool" = "chat-tool";
      if (!chat) {
        const config = await getConfig();
        const metadata = config.ai_provider_models?.[config.ai_provider]?.find((item) => item.id === config.ai_model)?.metadata;
        execution = { effort: clampEffort("medium", effortChoicesFor(config.ai_provider, config.ai_model, metadata)) ?? undefined };
      }
      const { prepareDocxFormatCandidate } = await import("@/lib/docx-format-candidate-flow");
      const selectedId = worldVersionId ?? activeTemplateWorldId;
      const result = await prepareDocxFormatCandidate({ captured, worldVersionId: selectedId,
        onPrepared: (prepared) => { if (!controller.signal.aborted) showRefreshedTemplate(prepared, selectedId); }, execution, signal: controller.signal,
        name: `${project.name} · ${text.formatCandidate.title}` });
      controller.signal.throwIfAborted();
      const check = result.candidateCheck;
      const record: DocxCandidateReviewRecord = {
        candidate_project_id: check.project_id,
        input_baseline_id: result.inputBaselineId,
        input_source_sha256: result.inputSourceSha256,
        candidate_baseline_id: check.baseline_id,
        candidate_source_sha256: check.source_sha256,
        candidate_binding_id: check.binding_id,
        candidate_check_id: check.check_id,
        world_version_id: check.world_version_id,
        snapshot_artifact_version_id: check.snapshot_artifact_version_id,
        snapshot_method_version: check.reader_version,
        target_baseline_id: captured.baseline_id,
        target_source_sha256: captured.source_sha256,
        target_binding_id: result.binding?.binding_id ?? null,
        original_source_sha256: originalHash,
        confirmed_items: retainedReviewItems(result.changes),
        unconfirmed_items: retainedReviewItems(result.unconfirmedChanges),
        layout: result.layout,
      };
      const retained = await saveCandidateReview(captured.project_id, expectedCheckId, record);
      pendingCandidate.current = { checkId: check.check_id, basis: identity };
      const current = alive.current ? identityRef.current() : null;
      const matches = retained.status === "ready" && current?.sessionId === identity.sessionId &&
        current.baselineId === identity.baselineId && current.sessionRevision === identity.sessionRevision;
      const unchanged = !result.changes.length && !result.unconfirmedChanges.length;
      if (alive.current) {
        const { bytes: nextBytes, world: nextWorld, refreshed, changes, unconfirmedChanges, findingReview } = result;
        const review = { filename: captured.filename, bytes: nextBytes, world: nextWorld, refreshed, changes, unconfirmedChanges, findingReview, layout: retained.layout };
        if (!matches) setFormatCandidate({ phase: "conflict", review });
        else if (unchanged) setFormatCandidate({ phase: "unchanged", review });
        else setFormatCandidate({ phase: "ready", review, adoption: {
          captured, sessionId: identity.sessionId, revision: identity.sessionRevision, record,
        } });
      }
      return { ...(matches ? { ok: true as const, status: unchanged ? "unchanged" as const : "pending_review" as const }
        : { ok: false as const, status: "conflict" as const, message: "The saved candidate no longer matches the working copy or its binding. Nothing was applied; read the retained review." }),
        candidateCheckId: check.check_id, changes: result.changes.length, unresolvedGroups: result.unresolvedGroupCount,
        unconfirmedChanges: result.unconfirmedChanges.length, refreshed: result.refreshed,
        template: { versionId: result.world.version_id, journal: result.world.journal_name, version: result.world.version_ordinal,
          status: "ready" as const, analyzerVersion: result.world.analyzer_version ?? null } };
    } catch (cause) {
      if (alive.current) {
        setFormatCandidate(controller.signal.aborted ? null : { phase: "failed", error: wordError(cause, text.formatFailed) });
      }
      throw cause;
    } finally {
      signal?.removeEventListener("abort", cancel);
      candidateRun.current = null;
    }
  }
  candidateCommand.current = {
    getTemplates: () => ({ selected: selectedTemplate ? describeDocxFormatTemplate(selectedTemplate) : null,
      bound: boundTemplate ? describeDocxFormatTemplate(boundTemplate) : null }),
    prepare: ({ signal, worldVersionId }) => startFormatCandidate({ chat: true, signal, worldVersionId }),
  };

  async function startFormatFromButton(worldVersionId?: string) {
    if (await ensureAiProviderOrOpenSettings()) await startFormatCandidate({ chat: false, worldVersionId });
  }

  function replaceWorkingVersion(next: DocxSource) {
    unsubscribeRef.current?.();
    sessionRef.current?.dispose();
    sessionRef.current = null;
    editorInstance.current = null;
    savedBytes.current = next.bytes;
    const nextSessionId = `docx:${crypto.randomUUID()}`;
    flushSync(() => {
      clearVersionPreview();
      setShowCandidate(false);
      setPdfView(null);
      changeMaterialView("working");
      setEditorReady(false);
      setTaskReady(false);
      setSource(next);
      setBaselineId(next.baseline_id);
      setRevision(0);
      setSavedRevision(0);
      setCheck(null);
      setPreview(null);
      setWorkingMaterialSelection(null);
      setWorkingViewSelection(null);
      updateSuggestion(null);
      recoveredBytes.current = undefined;
      setSessionId(nextSessionId);
      setLocalFontResolver(() => createFontResolver());
      fontMappingsRef.current = [];
      setFontMappings([]);
      setFontLoadError(null);
      fontStatusRef.current = { probed: false, missing: [], aliases: [] };
      setFontStatus(fontStatusRef.current);
    });
    return nextSessionId;
  }

  async function adoptFormatCandidate() {
    const editor = editorInstance.current;
    if (formatCandidate?.phase !== "ready" || !editor || busySave.current || checking || pendingSave || pendingReceipts || recoveryConflict) return;
    const { review, adoption: { captured, sessionId: capturedSessionId, revision: capturedRevision, record } } = formatCandidate;
    const current = identityRef.current();
    if (current.sessionId !== capturedSessionId || current.sessionRevision !== capturedRevision || current.baselineId !== captured.baseline_id) {
      setFormatCandidate({ phase: "conflict", review });
      return;
    }
    const previousMode = editor.getEditingMode();
    const lock = editor.setEditingMode("viewing");
    if (!lock.ok) { setError(lock.reason ?? text.notReady); return; }
    const registration = unregisterDocxAgentSession(sessionId);
    registeredSession.current = null;
    busySave.current = true;
    recoveryEpoch.current += 1;
    setAdopting(true);
    setError(null);
    let adopted = false;
    try {
      await recoveryQueueRef.current;
      const originalHash = await wordOriginalSha256(appProjectId, captured.project_id, sourcePath).catch(() => undefined);
      if (identityRef.current().sessionRevision !== capturedRevision || originalHash !== record.original_source_sha256) {
        setFormatCandidate({ phase: "conflict", review });
        return;
      }
      const oldRecovery = await readDocxRecovery({ appProjectId, workbenchProjectId: captured.project_id,
        baseBaselineId: captured.baseline_id, sourceSha256: captured.source_sha256 });
      const { source: next } = await adoptDocxFormatCandidate(captured, record);
      adopted = true;
      pendingCandidate.current = null;
      replaceWorkingVersion(next);
      setFormatCandidate({ phase: "adopted", review });
      syncWordTemplate(review.world);
      if (oldRecovery) await discardDocxRecovery(oldRecovery);
      await onSavedRef.current();
    } catch (cause) {
      if (cause instanceof JournalWorkbenchError && ["baseline_conflict", "binding_conflict", "candidate_review_conflict"].includes(cause.detail.code)) setFormatCandidate({ phase: "conflict", review });
      else setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (!adopted) {
        editor.setEditingMode(previousMode);
        if (registration) {
          registerDocxAgentSession(registration);
          registeredSession.current = registration.sessionId;
        }
      }
      busySave.current = false;
      setAdopting(false);
    }
  }

  function jumpToCandidate(paraId: string) {
    setPdfView(null);
    changeMaterialView("working");
    setCheckedTarget({ paraId });
    if (formatCandidate?.phase !== "adopted") {
      revokeDocxTurnApproval(sessionId);
      setCandidateTarget({ paraId });
      setShowCandidate(true);
    }
  }

  function close() {
    if (closeBlocked || busySave.current || discardingRef.current) return false;
    if (source && (dirty || pendingSave)) {
      setClosePrompt(true);
      return false;
    }
    return finishClose();
  }

  async function saveBeforeClosing() {
    const session = sessionRef.current;
    const result = await save();
    if (result && alive.current && session && sessionRef.current === session && session.revision() === result.revision && !receipts.current.length) await finishClose();
  }

  async function finishClose(discardChanges = false): Promise<boolean> {
    if (discardingRef.current || busySave.current || (fixedSavePending.current && !saveRefused)) return false;
    const pending = suggestionRef.current;
    const proposal = pending?.phase === "reviewing" ? pending.activity : undefined;
    const closeDocument = () => {
      setClosePrompt(false);
      onClose();
      return true;
    };
    if (!source || (!discardChanges && !proposal)) return closeDocument();
    const closingRevision = sessionRef.current?.revision();
    discardingRef.current = true;
    revokeDocxTurnApproval(sessionId);
    recoveryEpoch.current += 1;
    setDiscarding(true);
    setError(null);
    try {
      await recoveryQueueRef.current;
      if (pending && proposal) {
        await settleDocxTaskActivity(appProjectId, source.project_id, proposal.id,
          identityRef.current(), { kind: "withdrawn" });
        if (suggestionRef.current === pending) updateSuggestion({ ...pending, phase: "withdrawn" });
      }
      if (!discardChanges) {
        if (!alive.current) return false;
        if (sessionRef.current?.revision() !== closingRevision) {
          setClosePrompt(true);
          return false;
        }
        return closeDocument();
      }
      for (const proposalId of appliedTasks.current.keys()) {
        await settleDocxTaskActivity(appProjectId, source.project_id, proposalId,
          identityRef.current(), { kind: "withdrawn" });
        appliedTasks.current.delete(proposalId);
      }
      while (deferredWithdrawals.current.length) {
        const receipt = deferredWithdrawals.current[0];
        await settleDocxTaskActivity(appProjectId, source.project_id, receipt.proposalId,
          receipt.document, receipt.outcome);
        deferredWithdrawals.current.shift();
      }
      const current = identityRef.current();
      const identity = {
        appProjectId,
        workbenchProjectId: source.project_id,
        baseBaselineId: current.baselineId,
        sourceSha256: current.sourceSha256,
      };
      const snapshot = saveRefused ? pendingCheckpoint.current : await readDocxRecovery(identity);
      if (snapshot) {
        const cleared = saveRefused ? await discardDocxRecovery(snapshot) : await clearDocxRecovery(identity, snapshot.bytes);
        if (!cleared) throw new Error("The DOCX recovery snapshot changed before it could be discarded.");
      }
      return closeDocument();
    } catch (cause) {
      if (alive.current) setError(String(cause));
      return false;
    } finally {
      discardingRef.current = false;
      if (alive.current) setDiscarding(false);
    }
  }

  closeAction.current = close;
  const showVersionPreview = sidePanel === "versions" && !!versionPreview;
  const originalInFront = materialView === "original" || (materialView === "compare" && stackForeground === "previous");
  const approvalInView = activeSurface === "word" && editorReady && !originalInFront && !showPdf &&
    !showVersionPreview && !closePrompt && !versionRestore && !saving && !adopting && !checking ? editApproval : null;
  const formatVisible = sidePanel === "format" && !!formatCandidate && !showPdf && !approvalInView;
  const candidateVisible = formatVisible && showCandidate && "review" in formatCandidate;
  const showAuthoringToolbar = !zen && !originalInFront && !showPdf;
  const canPreviewFonts = editorReady && activeSurface === "word" && !originalInFront && !showPdf && !candidateVisible && !showVersionPreview && !saving && !adopting && !checking && !discarding;
  fontPreviewAllowed.current = canPreviewFonts;
  const sideLabel = sidePanel === "fonts" ? text.fonts.title : sidePanel === "equation" ? text.equationTools.title
    : sidePanel === "activity" ? text.taskActivity.title : sidePanel === "versions" ? text.versions
      : sidePanel === "check" ? text.checked : text.suggestionTitle;
  const visiblePanel = !approvalInView && !showPdf && !!sidePanel && sidePanel !== "format" && (sidePanel !== "suggestion" || !!suggestion);
  const checkReview = sidePanel === "check" && check && check.baseline_id === baselineId && check.world_version_id === world?.version_id ? check : null;
  const visibleMaterialSelection = originalInFront ? originalMaterialSelection : workingMaterialSelection;

  function showPanel(panel: DocxSidePanel) {
    setPdfView(null);
    setShowCandidate(false);
    if (sidePanel === "versions") clearVersionPreview();
    setSidePanel((previous) => previous === panel && !showPdf ? null : panel);
  }
  const equationAvailable = activeSurface === "word" && !originalInFront && !showPdf && !candidateVisible && !showVersionPreview;
  const equationOpen = sidePanel === "equation" && equationAvailable && !approvalInView;
  const equationBlocked = saving || adopting || checking || discarding;
  const canEditEquation = editorReady && !equationBlocked && !!(workingViewSelection?.paraId || workingViewSelection?.paragraphRef);
  const pdfDocument = useMemo<MaterialDocument | null>(() => {
    if (!showPdf || !preview || !source) return null;
    return {
      projectId: appProjectId,
      documentId: `docx-render:${preview.projectId}:${preview.render.baseline_id}:${preview.render.bundle_id}`,
      path: null,
      title: `${source.filename} · ${text.render.title}`,
      kind: "pdf",
      revision: preview.render.manifest.pdf_sha256,
      source: { bytes: preview.bytes, mediaType: "application/pdf" },
    };
  }, [appProjectId, preview, showPdf, source, text.render.title]);
  const pdfDocumentId = pdfDocument?.documentId;
  useEffect(() => () => {
    if (pdfDocumentId) useAgentWorkspaceStore.getState().clearView(appProjectId, pdfDocumentId);
  }, [appProjectId, pdfDocumentId]);
  useEffect(() => {
    if (!source || activeSurface !== "word") return;
    if (showPdf || candidateVisible || showVersionPreview) { useAgentWorkspaceStore.getState().clearView(appProjectId, `docx:${project.project_id}`); return; }
    const initial = initialSourceRef.current;
    const viewRevision = originalInFront ? initial?.source_sha256 : String(revision);
    if (!viewRevision) return;
    const selection = originalInFront ? originalViewSelection : workingViewSelection;
    useAgentWorkspaceStore.getState().publishView({
      projectId: appProjectId, documentId: `docx:${project.project_id}`, title: source.filename,
      kind: "docx", role: originalInFront ? "original" : "working", revision: viewRevision,
      ...(originalInFront ? {} : { sessionId, sessionRevision: revision, dirty }),
      selection: selection?.revision === viewRevision ? selection : null,
    });
  }, [activeSurface, appProjectId, candidateVisible, dirty, originalInFront, originalViewSelection, project.project_id, revision,
    sessionId, showPdf, showVersionPreview, source, workingViewSelection]);

  return <>
      <section
        ref={interactionRoot}
        className="flex h-full min-h-0 min-w-0 flex-col"
        aria-label={text.title}
        data-testid="docx-workspace"
        data-docx-history={originalInFront || showPdf ? "readonly" : "working"}
      >
        {showAuthoringToolbar && <div ref={setToolbarTarget} className="shrink-0 empty:hidden" data-testid="docx-formatting-tools" />}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-3">
        <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
          <div className="mr-auto min-w-0">
            <h2 className="truncate text-sm font-semibold">{project.name}</h2>
            {activeTemplateLabel && <p className="truncate text-muted-foreground" data-testid="docx-template-status" data-status={activeTemplate?.template_preparation.state}>{activeTemplateLabel}</p>}
          </div>
          <div role="status" data-testid="docx-save-state" className="text-muted-foreground">
            {dirty || pendingSave ? text.unsaved : editorReady ? text.saved : null}
          </div>
          {showPdf && <Button size="sm" variant="ghost" onClick={() => setPdfView(null)}>{t(($) => $.researchTools.workspace.backToDocument)}</Button>}
          <Button type="button" size="sm" variant="default" disabled={!canSave} aria-busy={saving && !checking} data-testid="docx-save"
            onClick={() => void save()}>
            {saving && !checking ? <Spinner size="sm" /> : <Save />}{text.save}
          </Button>
          <Button size="sm" variant="outline" aria-busy={checking} data-testid="docx-check" data-check-state={checkCurrent ? "current" : check ? "earlier" : "none"}
            disabled={checking || saving || adopting || (!!world && saveBlocked)} onClick={() => {
              if (!world) {
                useSettingsStore.getState().setRailTab("journal");
                useSettingsStore.getState().setShowTree(true);
                openJournalForDocument(null);
              } else void checkSaved(world);
            }}>
            {checking ? <Spinner size="sm" /> : <Check />}{text.check}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" data-testid="docx-export" aria-busy={exportingPdf} disabled={!source || adopting}>
                {exportingPdf ? <Spinner size="sm" /> : <Download />}{text.export.title}<ChevronDown className="size-3" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem data-testid="docx-download" disabled={!editorReady || saving || adopting} onSelect={() => void download().catch(() => {})}>
                {text.export.currentDocx}
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="docx-export-pdf" disabled={!editorReady || fontMeasurement.resolving || exportingPdf} onSelect={() => void exportSavedPdf()}>
                {text.export.savedPdf}
              </DropdownMenuItem>
              {formatCandidate && "review" in formatCandidate && formatCandidate.phase !== "adopted" && <>
                <DropdownMenuSeparator />
                <DropdownMenuItem data-testid="docx-download-candidate" onSelect={() => void downloadWithPublicationReview(formatCandidate.review.bytes, formatCandidate.review.filename)
                  .catch(() => setError(text.export.failed))}>{text.formatCandidate.download}</DropdownMenuItem>
              </>}
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem checked={anonymousPublication} onCheckedChange={setAnonymousPublication}>
                {text.publication.anonymous}
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {formatCandidate ? <Tooltip label={text.formatCandidate.title}>
            <Button size="icon" className="size-8" variant="ghost" aria-label={text.formatCandidate.title} aria-pressed={formatVisible}
              data-testid="docx-open-format-candidate" disabled={adopting} onClick={() => showPanel("format")}><Sparkles /></Button>
          </Tooltip> : (world?.template || boundTemplate ? <Tooltip label={text.formatCandidate.start}>
            <Button size="icon" className="size-8" variant="ghost" aria-label={text.formatCandidate.start} data-testid="docx-start-format-candidate"
              disabled={saveBlocked || !reviewLoaded || !!pendingSave} onClick={() => void startFormatFromButton().catch(() => {})}><Sparkles /></Button>
          </Tooltip> : <Tooltip label={text.askAgent}>
            <Button size="icon" className="size-8" variant="ghost" aria-label={text.askAgent} onClick={() => {
              handoffToAssistant(t(($) => $.researchTools.workspace.reviewDocumentPrompt, { name: project.name }), { autoSend: false });
            }}><Sparkles /></Button>
          </Tooltip>)}
          {source && <div ref={setFontToolbar} className="flex min-w-0 flex-wrap items-center gap-1 empty:hidden"
            data-testid="docx-font-state" data-measurer={fontMeasurement.measurer} data-resolving={fontMeasurement.resolving} />}
          {hasSuggestion && !approvalInView && (!visiblePanel || sidePanel !== "suggestion") && <Button size="sm" variant="ghost" onClick={() => showPanel("suggestion")}>{text.suggestionTitle}</Button>}
          <DocxMaterialTools
            view={materialView}
            onViewChange={(view) => { setPdfView(null); setShowCandidate(false); closeVersions(); changeMaterialView(view); }}
            onOpenVersions={showVersions}
            selectionAvailable={!!visibleMaterialSelection}
            disabled={!source || adopting}
            showAnnotation={!showPdf && !candidateVisible && !showVersionPreview}
            onAnnotateWhole={() => annotateDocxMaterial(false)}
            onAnnotateSelection={() => annotateDocxMaterial(true)}
          >
            <DropdownMenuItem data-testid="docx-open-pdf" disabled={!source || adopting || showPdf} onSelect={() => {
              revokeDocxTurnApproval(sessionId);
              setShowCandidate(false);
              closeVersions();
              setPdfView("latest");
            }}><FileText className="size-4" />{text.render.open}</DropdownMenuItem>
            <DropdownMenuItem data-testid="docx-open-fonts" disabled={!source} onSelect={() => showPanel("fonts")}><Type className="size-4" />{text.fonts.title}</DropdownMenuItem>
            <DropdownMenuItem data-testid="docx-open-activity" disabled={!source} onSelect={() => showPanel("activity")}><History className="size-4" />{text.taskActivity.title}</DropdownMenuItem>
            {world && <DropdownMenuItem onSelect={() => openJournalForDocument(world.version_id)}>{t(($) => $.researchTools.journal.title)}</DropdownMenuItem>}
            {activeTemplate?.template_preparation.state === "pending_refresh" && <DropdownMenuItem
              disabled={saving || adopting || checking || formatCandidate?.phase === "running"} onSelect={() => void refreshTemplate()}>{text.formatCandidate.refreshTemplate}</DropdownMenuItem>}
          </DocxMaterialTools>
          <Button size="icon" variant="ghost" className="size-7" aria-label={t(($) => $.researchTools.workspace.closeDocument)} disabled={closeBlocked} onClick={close}><X className="size-3.5" /></Button>
        </div>
        {saveProblem && !closePrompt && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/40 p-2 text-xs">
          <span>{saveProblem}</span>
          <Button size="sm" variant="outline" disabled={!editorReady} onClick={() => void download().catch(() => {})}><Download />{text.download}</Button>
        </div>}
        {newerSavedVersion && !saveProblem && <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/40 p-2 text-xs" data-testid="docx-newer-saved-version">
          <span>{dirty ? text.externalDraftChanged : text.newBaseline}</span>
          {dirty && <Button size="sm" variant="outline" disabled={saving} onClick={() => void download().catch(() => {})}><Download />{text.download}</Button>}
        </div>}
        {pendingReceipts > 0 && receiptFailure.current && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/40 p-2 text-xs">
          <span>{text.taskActivity.recordFailed}</span>
          <Button size="sm" variant="outline" disabled={saving || !!pendingSave} onClick={() => void checkpointCurrent.current().then(flushReceipts).catch((cause) => setError(String(cause)))}>{text.taskActivity.retry}</Button>
        </div>}
        {error && !(pendingReceipts > 0 && error === receiptFailure.current) && <p role="alert" className="break-words rounded border border-destructive/30 p-2 text-xs text-destructive">{error}</p>}
        {exportPublicationReview && <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-1">
          <DocxPublicationNotice {...exportPublicationReview} anonymous />
          <Button size="icon" variant="ghost" className="size-7" aria-label={text.closePanel} onClick={() => setExportPublicationReview(null)}><X /></Button>
        </div>}
        {pendingCheckRefresh && activeSurface === "word" && <div>
          <Button size="sm" variant="outline" disabled={saveBlocked}
            onClick={() => void checkSaved(pendingCheckRefresh.previous, { refresh: pendingCheckRefresh })}>
            <Check />{text.checkWithUpdatedTemplate}
          </Button>
        </div>}
        <div className={`grid min-h-0 flex-1 gap-3 ${formatVisible || visiblePanel || approvalInView ? "grid-cols-[minmax(0,1fr)_clamp(13rem,30%,25rem)]" : "grid-cols-1"}`}>
          <div hidden={showPdf} className={showPdf ? "hidden" : "@container min-h-0 min-w-0"}>
            <div className={`grid h-full min-h-0 ${candidateVisible || showVersionPreview ? "grid-rows-2 gap-2 @min-[42rem]:grid-cols-2 @min-[42rem]:grid-rows-1" : "grid-cols-1"}`}>
            <WordSurface
              view={materialView}
              onViewChange={changeMaterialView}
              className="min-w-0"
              foreground={stackForeground}
              onForegroundChange={(side) => {
                if (side === "previous") revokeDocxTurnApproval(sessionId);
                setStackForeground(side);
              }}
              originalLabel={tEditor(($) => $.editor.materials.docxOriginal)}
              workingLabel={tEditor(($) => $.editor.materials.docxWorking)}
              working={<div inert={adopting} className="h-full min-h-0 overflow-hidden rounded border bg-muted/20" data-testid="docx-editor-surface">
              {source ? <WordDocument
                key={sessionId}
                ref={editorRef} document={source.bytes} fonts={fonts} fontShaping={fontShaping} mode="edit" locale={editorLocale.current}
                title={source.filename} author="Oleafly User"
                colorMode="system"
                className="h-full"
                onFontError={(cause) => setFontLoadError(cause.message)}
              >{showAuthoringToolbar && <WordToolbarPortal target={toolbarTarget} disabled={adopting} labels={{
                toolbar: tEditor(($) => $.editor.toolbar.authoring),
                undo: tEditor(($) => $.editor.toolbar.undo, { shortcut: "Mod+Z" }),
                redo: tEditor(($) => $.editor.toolbar.redo, { shortcut: "Mod+Shift+Z" }),
                bold: tEditor(($) => $.editor.toolbar.bold), italic: tEditor(($) => $.editor.toolbar.italic),
                fontFamily: tEditor(($) => $.editor.wordTools.fontFamily), fontSize: tEditor(($) => $.editor.wordTools.fontSize),
                mixed: tEditor(($) => $.editor.wordTools.mixed), alignLeft: tEditor(($) => $.editor.wordTools.alignLeft),
                alignCenter: tEditor(($) => $.editor.wordTools.alignCenter), alignRight: tEditor(($) => $.editor.wordTools.alignRight),
                moreTools: tEditor(($) => $.editor.toolbar.moreOptions), fewerTools: tEditor(($) => $.editor.wordTools.fewerTools),
              }}>
                {equationAvailable && <AuthoringToolbarIconButton label={text.equationTools.title} expanded={equationOpen} data-testid="docx-open-equation"
                  disabled={!equationOpen && !canEditEquation} onClick={() => {
                    if (!equationOpen) setFocusEquationRequest((value) => value + 1);
                    showPanel("equation");
                  }}><Sigma /></AuthoringToolbarIconButton>}
              </WordToolbarPortal>}<SessionBridge onReady={ready} onMeasurement={setFontMeasurement} onSelection={captureWorkingSelection} />
              <ReviewAnchor target={sidePanel === "check" && checkCurrent ? checkedTarget : formatVisible ? candidateTarget : null} />
              </WordDocument> : !error && <div className="p-6"><Spinner size="sm" role="status" aria-label={text.loading} className="text-muted-foreground" /></div>}
            </div>}
              original={originalKept && initialSourceRef.current ? <div className="h-full min-h-0 overflow-hidden rounded border bg-muted/20" data-testid="docx-original-surface" data-docx-history="readonly">
              <WordDocument
                ref={originalEditorRef} document={initialSourceRef.current.bytes} fonts={readOnlyFonts}
                fontShaping={fontShaping} mode="view" locale={editorLocale.current}
                title={`${initialSourceRef.current.filename} · ${tEditor(($) => $.editor.materials.docxOriginal)}`}
                colorMode="system" className="h-full"
              ><ReadOnlySelectionBridge onSelection={captureOriginalSelection} /></WordDocument>
            </div> : null}
            />
            {showVersionPreview && versionPreview && <section data-testid="docx-version-preview" data-docx-history="readonly"
              data-baseline-id={versionPreview.source.baseline_id} className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded border">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b px-2 py-1.5 text-xs">
                <span>{t(($) => $.researchTools.docx.versionHistory.number, { number: versionPreview.version.number })} · {text.versionHistory.readOnly}</span>
                <Tooltip label={text.versionHistory.closePreview}>
                  <Button size="icon" variant="ghost" className="size-7" aria-label={text.versionHistory.closePreview}
                    data-testid="docx-version-back" onClick={clearVersionPreview}><X /></Button>
                </Tooltip>
              </div>
              <WordDocument key={versionPreview.source.baseline_id} document={versionPreview.source.bytes} mode="view"
                fonts={readOnlyFonts} fontShaping={fontShaping} locale={editorLocale.current}
                title={versionPreview.source.filename} colorMode="system" className="min-h-0 flex-1" />
            </section>}
          {candidateVisible && <section className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded border" data-testid="docx-format-candidate-preview" data-docx-history="readonly">
            <div className="flex shrink-0 items-center justify-between border-b px-2 py-1.5 text-xs">
              <span>{text.formatCandidate.title}</span>
              <Button size="icon" variant="ghost" className="size-7" aria-label={text.versionHistory.closePreview} onClick={() => setShowCandidate(false)}><X /></Button>
            </div>
            <WordDocument document={formatCandidate.review.bytes} mode="view" fonts={readOnlyFonts} fontShaping={fontShaping} locale={editorLocale.current} title={text.formatCandidate.title} colorMode="system" className="flex-1">
              <ReviewAnchor target={candidateTarget} />
            </WordDocument>
          </section>}
            </div>
          </div>
          <section hidden={!showPdf} className={showPdf ? "flex min-h-0 flex-col overflow-hidden rounded border" : "hidden"} data-testid="docx-render-preview" data-docx-history="readonly">
            <DocxRenderPanel projectId={project.project_id} baselineId={baselineId} dirty={dirty} fontRevision={fontRevision}
              fontsReady={editorReady && !fontMeasurement.resolving} enabled={showPdf && activeSurface === "word"}
              selectedRender={pdfView === "latest" ? undefined : pdfView ?? undefined} anonymous={anonymousPublication} onPreview={setPreview} />
            <div className="min-h-0 flex-1">
              {pdfDocument && preview && <MaterialViewContext key={pdfDocument.documentId} document={pdfDocument} active={activeSurface === "word"} materialRole="result"><MaterialPdfView document={pdfDocument} bytes={preview.bytes} /></MaterialViewContext>}
            </div>
          </section>
          {formatVisible && <DocxFormatCandidatePanel state={formatCandidate} adopting={adopting} onJump={jumpToCandidate}
            anonymous={anonymousPublication}
            adoptDisabled={saveBlocked || !!pendingSave || pendingReceipts > 0}
            onAdopt={() => void adoptFormatCandidate()} onStop={() => candidateRun.current?.abort()} onClose={() => { setShowCandidate(false); setFormatCandidate(null); setSidePanel(null); }}
            onReformat={() => { if ("review" in formatCandidate) void startFormatFromButton(formatCandidate.review.world.version_id).catch(() => {}); }} />}
          {approvalInView && <aside className="min-h-0 min-w-0 overflow-y-auto" aria-label={text.suggestionTitle} data-docx-history="field">
            <DocxEditApprovalPanel approval={approvalInView} />
          </aside>}
          <aside hidden={!visiblePanel} className="min-h-0 space-y-2 overflow-y-auto" aria-label={sideLabel} data-docx-history="field">
            <div className="flex justify-end">
              <Button size="icon" variant="ghost" className="size-7" aria-label={text.closePanel}
                onClick={() => { if (sidePanel === "versions") closeVersions(); else setSidePanel(null); }}><X /></Button>
            </div>
            {sidePanel === "versions" && source && <DocxVersionHistory projectId={source.project_id} baselineId={baselineId}
              observedBaselineId={observed?.project.baseline_id}
              currentBytes={savedBytes.current} currentSha256={source.source_sha256} selected={selectedVersion} preview={versionPreview}
              previewError={versionPreviewError} restoreBlocked={versionRestoreBlocked} onSelect={(version) => void previewVersion(version)}
              onRestore={(retained) => { setVersionRestore({ preview: retained, baselineId, revision }); setVersionRestoreError(null); }} />}
            {sidePanel === "check" && <section aria-label={text.checked} className="space-y-2 text-xs" data-testid="docx-check-results"
              data-state={checkCurrent ? "current" : "earlier"}>
              <DocxPublicationNotice findings={checkedPublicationReview} format="docx" anonymous={anonymousPublication} />
              {checkedBytes && <DocxReferenceNotice projectId={project.project_id} baselineId={baselineId} bytes={checkedBytes}
                onJump={(paraId) => { changeMaterialView("working"); setCheckedTarget({ paraId }); }} />}
              {checkReview && checkCurrent && world
                ? world.template
                  ? <JournalTemplatePanel world={world} project={retainedProject} check={checkReview} compact
                    onJump={({ para_id }) => { if (para_id) setCheckedTarget({ paraId: para_id }); }} />
                  : <Button size="sm" variant="outline" onClick={() => openJournalForDocument(world.version_id, checkReview.check_id)}>{text.checked}</Button>
                : <p role="status" className="px-2 text-muted-foreground">{
                  newerSavedVersion || check?.validity === "STALE" ? t(($) => $.researchTools.journal.stale)
                    : check?.world_version_id && check.world_version_id !== world?.version_id ? text.checkTemplateChanged : text.checkDraftChanged
                }</p>}
            </section>}
            {source && fontToolbar && <DocxFontsPanel world={world} declarations={declarations} report={fontReport} status={fontStatus}
              loadFailed={!!fontLoadError} onRefresh={editorReady ? refreshFonts : undefined} onFixStart={beginFontFix}
              open={visiblePanel && sidePanel === "fonts"} toolbar={{ target: fontToolbar, enabled: !originalInFront && !candidateVisible && !showPdf,
                toggle: () => showPanel("fonts") }}
              preview={{ mappings: fontMappings, enabled: canPreviewFonts, documentKey: sessionId, update: refreshFonts }} />}
            {sessionRef.current && <div hidden={!equationOpen}><DocxEquationPanel
              key={sessionId}
              active={equationOpen}
              blocked={equationBlocked}
              focusRequest={focusEquationRequest}
              sessionId={sessionId}
              session={sessionRef.current}
              selection={workingViewSelection}
            /></div>}
            {sidePanel === "activity" && <>
              {recovery?.taskState && !taskReady && <Button size="sm" variant="outline" disabled={resuming} onClick={() => retryResume.current()}>{text.recovery.restore}</Button>}
              {recoveredActivities.map((activity) => <div key={activity.id} className="rounded border p-2 text-xs" data-testid="docx-recovered-source">
                <p>{text.taskActivity.events.recovered}</p><DocxActivitySource activity={activity} />
              </div>)}
              <DocxTaskActivity projectId={appProjectId} workbenchProjectId={project.project_id} sessionId={taskReady ? sessionId : null} />
            </>}
            {sidePanel === "suggestion" && suggestion && <section className="space-y-2 rounded border p-3 text-xs" data-testid="docx-suggestion">
              {suggestion.activity && <DocxActivitySource activity={suggestion.activity} />}
              {!hasSuggestion && <p className="font-medium">{text.phases[suggestion.phase]}</p>}
              <div aria-live="polite" className="min-h-8 whitespace-pre-wrap" data-testid="docx-proposed">
                {streaming ? suggestion.proposed : <DocxTextReview before={suggestion.target.original} after={suggestion.proposed} />}
              </div>
              {streaming && <Button size="sm" variant="outline" aria-busy="true" onClick={stop}>
                <Spinner size="xs" aria-hidden="true" />{text.stop}
              </Button>}
              {suggestion.phase === "reviewing" && <div className="flex gap-2">
                <Button size="sm" onClick={accept}><Check className="mr-1 size-3" />{text.accept}</Button>
                <Button size="sm" variant="ghost" onClick={() => { if (suggestion.activity) recordOutcome(suggestion.activity.id, { kind: "rejected" }); updateSuggestion(null); }}><X className="mr-1 size-3" />{text.reject}</Button>
              </div>}
            </section>}
          </aside>
        </div>
        </div>
      </section>
    <Dialog open={pendingPdfExport !== null} onOpenChange={(open) => { if (!open) setPendingPdfExport(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{text.publication.confirmPdf}</DialogTitle>
          <DialogDescription>{text.publication.pdfHelp}</DialogDescription>
        </DialogHeader>
        {pendingPdfExport?.manifest.publication_review && <DocxPublicationNotice
          findings={pendingPdfExport.manifest.publication_review.findings} format="pdf" anonymous={anonymousPublication} expanded />}
        {pendingPdfExport && <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" onClick={() => setPendingPdfExport(null)}>{text.publication.cancel}</Button>
          <Button variant="outline" onClick={() => { setPdfView(pendingPdfExport); setPendingPdfExport(null); }}>{text.render.open}</Button>
          <Button onClick={() => void exportSavedPdf(pendingPdfExport)}>{text.publication.exportAnyway}</Button>
        </div>}
      </DialogContent>
    </Dialog>
    <Dialog open={versionRestore !== null} onOpenChange={(open) => {
      if (!open && !busySave.current && !versionRestoreLock.current) setVersionRestore(null);
    }}>
      <DialogContent closeDisabled={saving || !!versionRestoreLock.current}>
        <DialogHeader>
          <DialogTitle>{text.versionHistory.confirmTitle}</DialogTitle>
          {versionRestore && <DialogDescription>{t(($) => $.researchTools.docx.versionHistory.confirmHelp, { number: versionRestore.preview.version.number })}</DialogDescription>}
        </DialogHeader>
        {versionRestoreError && <p role="alert" className="break-words text-sm text-destructive">{versionRestoreError}</p>}
        {!versionRestoreLock.current && versionRestoreBlocked && <p role="status" className="text-sm text-muted-foreground">
          {versionRestoreBlocked === "dirty" ? text.versionHistory.saveFirst : text.versionHistory.busy}
        </p>}
        <div className="flex justify-end">
          <Button aria-busy={saving} disabled={saving || (!!versionRestoreBlocked && !versionRestoreLock.current)}
            data-testid="docx-version-confirm-restore" onClick={() => void restoreVersion()}>
            {saving && <Spinner size="xs" />}{versionRestoreLock.current && !saving ? text.versionHistory.retryRestore : text.versionHistory.restore}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
    <Dialog open={closePrompt} onOpenChange={(open) => { if (!saving && !discarding) setClosePrompt(open); }}>
      <DialogContent closeDisabled={saving || discarding}>
        <DialogHeader><DialogTitle>{text.closeTitle}</DialogTitle>
          <DialogDescription role={!saving && (saveProblem || error) ? "alert" : undefined}>
            {saveProblem ?? (pendingSave && !saving ? text.pendingSaveCloseHelp : error ?? text.closeHelp)}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap justify-end gap-2">
          {saveProblem && <Button variant="outline" disabled={!editorReady || discarding} onClick={() => void download().catch(() => {})}><Download />{text.download}</Button>}
          <Button variant="ghost" disabled={saving || discarding} onClick={() => setClosePrompt(false)}>{text.keepEditing}</Button>
          {(!pendingSave || saveRefused) && <Button variant="outline" className="text-destructive" disabled={discarding || saving || (!saveRefused && pendingReceipts > 0)} onClick={() => void finishClose(true)}>{text.discard}</Button>}
          {(canSave || saving) && <Button aria-busy={saving} disabled={!canSave} onClick={() => void saveBeforeClosing()}>{saving && <Spinner size="xs" />}{text.save}</Button>}
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
