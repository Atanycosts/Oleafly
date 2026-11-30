import { create } from "zustand";
import { CHECK_IDS, detectSubmissionProfile, runPreflight } from "@oleafly/preflight";
import type { PdfExtract } from "@oleafly/preflight/pdf-extract";
import type { CheckId, CompileContext, PreflightEngine, PreflightReport, SubmissionProfileId } from "@oleafly/preflight";
import { preflightCompileFindings, type DocumentEngineDescriptor, type TexFlavor } from "@/lib/tauri";
import { buildProjectContext, buildRefsContext, type PreflightContextInput } from "@/lib/preflight-context";
import { i18n } from "@/i18n";
import { logError } from "@/lib/log";
import { resolveEffectiveMainDoc } from "@/lib/tex-root";
import { engineErrorMessage, useFilesStore } from "@/store/files";
import { isCompileCheckpointCurrent, useCompileStore } from "@/store/compile";
import { useIndexStore } from "@/store/project-index";

export function preflightEngineFor(
  engine: DocumentEngineDescriptor["id"],
  flavor: TexFlavor | null | undefined,
): PreflightEngine {
  if (engine === "latex") return "bundled";
  if (engine === "latexmk") return flavor === "uplatex" || flavor === "platex" ? "unknown" : (flavor ?? "unknown");
  if (engine === "typst") return "typst";
  return "unknown";
}

type FilesState = ReturnType<typeof useFilesStore.getState>;

function contextInput(files: FilesState, mainDoc: string): PreflightContextInput {
  const indexState = useIndexStore.getState();
  return {
    mainDoc,
    treePaths: files.tree.filter((f) => !f.is_dir).map((f) => f.path),
    indexTexts: indexState.texts,
    openTexts: Object.fromEntries(Object.entries(files.files).map(([path, state]) => [path, state.content])),
    index: indexState.index,
  };
}

function engineNotLoadedMessage(files: FilesState): string {
  if (files.engineError) return engineErrorMessage(files.engineError);
  return i18n.t(($) => $.core.engine.error.stillLoading);
}

function compileInputFor(compileState: ReturnType<typeof useCompileStore.getState>): {
  outputIsCurrent: boolean;
  compile: CompileContext;
} {
  const outputIsCurrent = isCompileCheckpointCurrent(compileState.lastCompileCheckpoint);
  const settledStatus =
    compileState.status === "success" && outputIsCurrent ? "success" : "idle";
  const compileStatus =
    compileState.status === "error" || compileState.status === "unavailable"
      ? compileState.status
      : settledStatus;
  return {
    outputIsCurrent,
    compile: { status: compileStatus, log: compileStatus === "idle" ? "" : compileState.log } as const,
  };
}

let preflightSeq = 0;

export type CheckFlags = Record<CheckId, boolean>;
const NO_FLAGS = Object.fromEntries(CHECK_IDS.map((id) => [id, false])) as CheckFlags;
const IDLE_RUN = { running: false, runningCheck: null };
const EMPTY_RESULTS = {
  ...IDLE_RUN,
  report: null,
  pageText: [] as string[],
  showReader: false,
  error: null,
  ran: NO_FLAGS,
};
const DEFAULT_OPTIONS = { enabled: null, open: null, submissionProfile: null, anonymousReview: false };

interface PreflightStore {
  report: PreflightReport | null;
  pageText: string[];
  running: boolean;
  runningCheck: CheckId | "all" | null;
  showReader: boolean;
  error: string | null;
  ran: CheckFlags;
  enabled: CheckFlags | null;
  open: CheckFlags | null;
  submissionProfile: SubmissionProfileId | null;
  anonymousReview: boolean;
  setRan: (f: CheckFlags) => void;
  setEnabled: (f: CheckFlags) => void;
  setOpen: (f: CheckFlags) => void;
  setSubmissionProfile: (profile: SubmissionProfileId) => void;
  setAnonymousReview: (value: boolean) => void;
  toggleReader: () => void;
  run: (check?: CheckId | "all") => Promise<void>;
  invalidateResults: () => void;
  reset: () => void;
}

export const usePreflightStore = create<PreflightStore>((set, get) => ({
  ...EMPTY_RESULTS,
  ...DEFAULT_OPTIONS,

  setRan: (ran) => set({ ran }),
  setEnabled: (enabled) => set({ enabled }),
  setOpen: (open) => set({ open }),
  setSubmissionProfile: (submissionProfile) => set({ submissionProfile }),
  setAnonymousReview: (anonymousReview) => set({ anonymousReview }),
  toggleReader: () => set((s) => ({ showReader: !s.showReader })),
  invalidateResults: () => {
    preflightSeq++;
    set(EMPTY_RESULTS);
  },
  reset: () => {
    preflightSeq++;
    set({ ...EMPTY_RESULTS, ...DEFAULT_OPTIONS });
  },

  run: async (check) => {
    const seq = ++preflightSeq;
    const stale = () => seq !== preflightSeq;
    const files = useFilesStore.getState();
    set({ running: true, runningCheck: check ?? null, error: null });
    try {
      if (!files.engineLoaded) {
        set({ ...IDLE_RUN, error: engineNotLoadedMessage(files) });
        return;
      }
      const { mainDoc } = resolveEffectiveMainDoc();
      const path = files.activePath ?? mainDoc;
      const source = files.files[path]?.content ?? files.files[mainDoc]?.content ?? "";

      const input = contextInput(files, mainDoc);
      const refs = buildRefsContext(input);
      const project = buildProjectContext(input);
      const { submissionProfile, anonymousReview } = get();
      const profileSource = project.files.find((file) => file.path === mainDoc)?.content ?? source;
      const compileState = useCompileStore.getState();
      const { outputIsCurrent, compile } = compileInputFor(compileState);

      const engine = preflightEngineFor(files.engine.id, files.engine.tex_flavor);
      const bytes = outputIsCurrent ? compileState.pdfBytes : null;
      const sourceProfile = files.engine.capabilities.source_preflight_profile;
      const typst =
        sourceProfile === "typst"
          ? await import("@/store/preflight-typst").then(({ typstPreflightInputs }) =>
              typstPreflightInputs(files.projectId, project, files.engine),
            )
          : null;
      if (stale()) return;
      const common = {
        source,
        sourceProfile,
        refs,
        project: typst?.project ?? project,
        ...(typst ? { sourceRules: typst.sourceRules, typstVersion: typst.typstVersion } : {}),
        submissionProfile: submissionProfile ?? detectSubmissionProfile(profileSource),
        anonymousReview,
        engine,
      };
      let extracted: PdfExtract | undefined;
      if (bytes) {
        const { extractForPreflight } = await import("@oleafly/preflight/pdf-extract");
        if (stale()) return;
        extracted = await extractForPreflight(bytes);
        if (stale()) return;
      }
      const findings = compile.status === "idle" && !extracted
        ? []
        : await preflightCompileFindings(compile, extracted?.facts.pages ?? []);
      if (stale()) return;
      const report = runPreflight({
        ...common,
        compile: { status: compile.status, findings },
        ...(extracted ? {
          pages: extracted.pages,
          meta: { lang: extracted.lang, title: extracted.title, tagged: extracted.tagged },
          extraction: extracted.extraction,
          readerText: extracted.pageText.join("\n"),
          struct: extracted.struct,
          facts: extracted.facts,
        } : {}),
      });
      set({ ...IDLE_RUN, report, pageText: extracted?.pageText ?? [], ...(!extracted ? { showReader: false } : {}) });
    } catch (e) {
      if (!stale()) set({ ...IDLE_RUN, error: String(e) });
      void logError("preflight", e);
    }
  },
}));

function preflightEngineChanged(files: FilesState, previous: FilesState): boolean {
  const { engine } = files;
  const before = previous.engine;
  return files.engineLoaded !== previous.engineLoaded ||
    files.engineError !== previous.engineError ||
    engine.id !== before.id ||
    engine.tex_flavor !== before.tex_flavor ||
    engine.capabilities.source_preflight_profile !== before.capabilities.source_preflight_profile ||
    engine.typst_resolved?.version !== before.typst_resolved?.version;
}

let effectiveMainDoc = resolveEffectiveMainDoc().mainDoc;
useFilesStore.subscribe((files, previous) => {
  const mainDoc = resolveEffectiveMainDoc().mainDoc;
  const mainChanged = mainDoc !== effectiveMainDoc;
  effectiveMainDoc = mainDoc;
  const preflight = usePreflightStore.getState();
  if (files.projectId !== previous.projectId) {
    preflight.reset();
  } else if (mainChanged || preflightEngineChanged(files, previous)) {
    preflight.invalidateResults();
  }
});
