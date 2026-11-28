import type { AutomationHandle } from "@docx-editor.dev/core/automation";
import { invoke } from "@tauri-apps/api/core";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFilesStore } from "@/store/files";
import type {
  DocxApplyResult,
  DocxFormatBatchOperation,
  DocxInlineAtom,
  DocxParagraph,
  DocxSession,
  DocxTarget,
} from "./docx-session";

const mocks = vi.hoisted(() => ({
  runInlineCompletion: vi.fn(),
  templateSource: vi.fn(),
  compileDocxEquation: vi.fn(),
}));

vi.mock("@/lib/ai-inline", () => ({
  runInlineCompletion: mocks.runInlineCompletion,
}));
vi.mock("@tauri-apps/api/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/core")>();
  return { ...actual, invoke: vi.fn(actual.invoke) };
});
vi.mock("@/lib/docx-template-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/docx-template-client")>();
  return { ...actual, loadTemplateSource: mocks.templateSource };
});
vi.mock("@/lib/docx-equation-conversion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./docx-equation-conversion")>();
  return { ...actual, compileDocxEquation: mocks.compileDocxEquation };
});

import {
  type DocxAgentRegistration,
  createDocxAgentTools,
  getDocxWorkspaceContext,
  revealDocxWorkspaceTarget,
  DOCX_AGENT_HOST,
  registerDocxAgentSession,
  resetDocxAgentHostForTest,
  runTaskDocxOperation,
  readTaskDocxDocumentPage,
  readTaskDocxImage,
  settleTaskDocxOperation,
  subscribeDocxAgentSessions,
  unregisterDocxAgentSession,
  updateDocxAgentSession,
} from "./docx-agent-host";
import { useAgentWorkspaceStore } from "@/store/agent-workspace";
import {
  approveWordTurn,
  beginChatRun,
  endChatRun,
  revokeWordTurnApproval,
  wordTurnCommitGuard,
} from "@/components/ai/chat-run-registry";
import {
  docxReadForTool,
  type DocxApprovalScope,
  type DocxReadQuery,
  type DocxToolApprovalRequest,
} from "@oleafly/ai-tools";
import { DocxEquationConversionError, type CompiledDocxEquation } from "./docx-equation-conversion";
import type { DocxActivity } from "./docx-task-activity";
import { JournalWorkbenchError } from "./journal-workbench";
import { useChatsStore } from "@/store/chats";
import { useWorkspaceSurfaceStore } from "@/store/workspace-surface";

type DocxFormatReadQuery = Parameters<NonNullable<typeof DOCX_AGENT_HOST.readFormat>>[1];
type Exec = (input?: unknown) => Promise<unknown>;

function paragraph(ref: string, text: string, paraId = ref): DocxParagraph {
  return {
    handle: { kind: "paragraph", ref } as AutomationHandle<"paragraph">,
    text,
    paraId,
  };
}

function semantics(paragraph: DocxParagraph, revision = 0, overrides: {
  modelText?: string;
  displayText?: string;
  atoms?: readonly DocxInlineAtom[];
  editableRanges?: readonly { start: number; end: number }[];
} = {}) {
  const modelText = overrides.modelText ?? paragraph.text;
  const displayText = overrides.displayText ?? paragraph.text;
  const atoms = overrides.atoms ?? [];
  const editableRanges = overrides.editableRanges ?? (modelText ? [{ start: 0, end: modelText.length }] : []);
  return {
    paragraphRef: paragraph.handle.ref,
    revision,
    ...(paragraph.paraId ? { paraId: paragraph.paraId } : {}),
    modelText,
    displayText,
    atoms,
    editableRanges,
  };
}

function compiledEquation(overrides: Partial<CompiledDocxEquation> = {}): CompiledDocxEquation {
  return {
    latex: "x^2",
    macros: "",
    omml: "<m:oMath />",
    snippet: "<m:oMath />",
    warnings: [],
    sourceHash: "e".repeat(64),
    shape: {
      expectedMathObjects: 1,
      actualMathObjects: 1,
      display: true,
      structures: ["superscript"],
      mathVariants: [],
      variantCorrections: [],
    },
    ...overrides,
  };
}

function harness(
  initial = [paragraph("p1", "Original paragraph.")],
  initialSemantics?: (paragraph: DocxParagraph, revision: number) => ReturnType<typeof semantics>,
) {
  let revision = 0;
  let paragraphs = [...initial];
  const listeners = new Set<(revision: number) => void>();
  const session: DocxSession = {
    revision: () => revision,
    listParagraphs: () => paragraphs,
    listParagraphHandles: () => paragraphs.map((item) => item.handle),
    readParagraph: (handle) => {
      const current = paragraphs.find((item) => item.handle.ref === handle.ref);
      if (!current) throw new Error("missing paragraph");
      return initialSemantics?.(current, revision) ?? semantics(current, revision);
    },
    replaceParagraphRange: vi.fn((input) => {
      const current = paragraphs.find((item) => item.handle.ref === input.paragraphRef);
      if (!current || revision !== input.expectedRevision) {
        return { ok: false, code: "stale-target", message: "The paragraph changed.",
          revision, changed: false } as DocxApplyResult;
      }
      const expected = current.text.slice(input.modelRange.start, input.modelRange.end);
      if (expected !== input.expectedText) {
        return { ok: false, code: "expected-text-mismatch", message: "The expected text changed.",
          revision, changed: false } as DocxApplyResult;
      }
      paragraphs = paragraphs.map((item) => item.handle.ref === current.handle.ref
        ? { ...item, text: current.text.slice(0, input.modelRange.start) +
          input.text + current.text.slice(input.modelRange.end) }
        : item);
      revision += 1;
      for (const listener of listeners) listener(revision);
      return { ok: true, revision, changed: true } as DocxApplyResult;
    }),
    captureTarget: (handle): DocxTarget => {
      const paragraph = paragraphs.find((item) => item.handle.ref === handle.ref);
      if (!paragraph) throw new Error("missing paragraph");
      return {
        paragraph: paragraph.handle,
        original: paragraph.text,
        revision,
        paraId: paragraph.paraId,
        structure: `structure:${paragraph.text}`,
      };
    },
    applySuggestion: vi.fn((target: DocxTarget, text: string): DocxApplyResult => {
      const current = paragraphs.find((item) => item.handle.ref === target.paragraph.ref);
      if (!current || current.text !== target.original) {
        return {
          ok: false,
          code: "stale-target",
          message: "The target changed.",
          revision,
          changed: false,
        };
      }
      paragraphs = paragraphs.map((item) =>
        item.handle.ref === target.paragraph.ref ? { ...item, text } : item,
      );
      revision += 1;
      for (const listener of listeners) listener(revision);
      return { ok: true, revision, changed: true };
    }),
    isSuggestionApplied: (target, text) =>
      paragraphs.find((item) => item.handle.ref === target.paragraph.ref)?.text === text,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: vi.fn(),
  };
  return {
    session,
    edit(ref: string, text: string) {
      paragraphs = paragraphs.map((item) =>
        item.handle.ref === ref ? { ...item, text } : item,
      );
      revision += 1;
      for (const listener of listeners) listener(revision);
    },
  };
}

function register(session: DocxSession, overrides: Record<string, unknown> = {}) {
  return registerDocxAgentSession({
    sessionId: "session-1",
    appProjectId: "app-project",
    workbenchProjectId: "paper-project",
    title: "Paper",
    filename: "paper.docx",
    baselineId: "baseline-1",
    savedRevision: 0,
    sourceSha256: "a".repeat(64),
    session,
    ...overrides,
  });
}

function tool(name: keyof ReturnType<typeof createDocxAgentTools>): Exec {
  return createDocxAgentTools()[name].execute as Exec;
}

beforeEach(() => {
  resetDocxAgentHostForTest();
  vi.mocked(invoke).mockReset();
  useFilesStore.setState({ projectId: "app-project" });
  mocks.runInlineCompletion.mockReset();
  mocks.compileDocxEquation.mockReset();
  useChatsStore.setState({ projectId: null, activeId: null, chats: [] });
  useWorkspaceSurfaceStore.setState({ active: "files" });
  useAgentWorkspaceStore.setState({ projectId: "app-project", views: {}, operations: [], following: null,
    navigation: null, latestTarget: null, paused: false, sequence: 0 });
});

describe("Word workspace context and execution feedback", () => {
  it("advertises only the live session's available operations and keeps other projects out of context", () => {
    const local = harness();
    register(local.session);
    register(harness().session, { sessionId: "foreign-session", appProjectId: "foreign-project" });
    const readOnlyContext = getDocxWorkspaceContext();
    expect(readOnlyContext.writable.map((item) => item.sessionId)).toEqual(["session-1"]);
    expect(readOnlyContext.capabilities).toEqual([{
      sessionId: "session-1",
      operations: ["read_docx_document", "capture_docx_target", "apply_docx_suggestion"],
    }]);

    unregisterDocxAgentSession("session-1");
    register({
      ...local.session,
      readImage: vi.fn(), formatParagraph: vi.fn(), formatBatch: vi.fn(),
      writeEquation: vi.fn(), importTemplateStyles: vi.fn(),
    }, {
      readFormat: vi.fn(), save: vi.fn(), check: vi.fn(), prepareFonts: vi.fn(),
      exportDocument: vi.fn(), reveal: vi.fn(),
    });
    expect(getDocxWorkspaceContext().capabilities).toEqual([{
      sessionId: "session-1",
      operations: [
        "read_docx_document", "capture_docx_target", "apply_docx_suggestion",
        "read_docx_image", "read_docx_format", "apply_docx_format", "apply_docx_format_batch",
        "write_docx_equation", "import_docx_template_styles", "save_docx_document",
        "check_docx_template", "prepare_docx_fonts", "export_docx_document", "reveal_docx_working_copy",
      ],
    }]);
    expect(getDocxWorkspaceContext("foreign-project").writable.map((item) => item.sessionId))
      .toEqual(["foreign-session"]);
    expect(getDocxWorkspaceContext("unopened-project")).toMatchObject({
      viewed: null, writable: [], capabilities: [], selectionWriteTarget: null,
    });
  });

  it("notifies session observers about edits and saved baselines, then removes a closed active session", async () => {
    const local = harness();
    const listener = vi.fn();
    const unsubscribe = subscribeDocxAgentSessions(listener);
    register(local.session);
    expect(listener).toHaveBeenCalledTimes(1);
    local.edit("p1", "Unsaved edit.");
    expect(listener).toHaveBeenCalledTimes(2);
    updateDocxAgentSession("session-1", { baselineId: "saved-edit", savedRevision: 1 });
    expect(listener).toHaveBeenCalledTimes(3);

    const second = harness([paragraph("p2", "Second working copy.")]);
    register(second.session, { sessionId: "session-2", filename: "second.docx" });
    expect((await DOCX_AGENT_HOST.readDocument()).document.sessionId).toBe("session-2");
    unregisterDocxAgentSession("session-2");
    expect((await DOCX_AGENT_HOST.readDocument()).document).toMatchObject({
      sessionId: "session-1", baselineId: "saved-edit", sessionRevision: 1, dirty: false,
    });
    const calls = listener.mock.calls.length;
    second.edit("p2", "Closed session edit.");
    expect(listener).toHaveBeenCalledTimes(calls);
    unsubscribe();
    local.edit("p1", "Later edit.");
    expect(listener).toHaveBeenCalledTimes(calls);
  });

  it("projects candidate capabilities and exact templates only for live workspace contexts", async () => {
    const selected = {
      versionId: "world-selected", journal: "IEEE", version: 7,
      status: "ready" as const, analyzerVersion: "analyzer-1",
    };
    const bound = {
      versionId: "world-bound", journal: "ACM", version: 3,
      status: "pending_refresh" as const, analyzerVersion: "analyzer-old",
    };
    register(harness().session, {
      prepareFormatCandidate: vi.fn(),
      getFormatCandidateTemplates: () => ({ selected, bound }),
    });
    register(harness().session, {
      sessionId: "session-2",
      workbenchProjectId: "paper-2",
      getFormatCandidateTemplates: () => ({ selected: null, bound: null }),
    });
    register(harness().session, {
      sessionId: "foreign-session",
      appProjectId: "foreign-project",
      prepareFormatCandidate: vi.fn(),
      getFormatCandidateTemplates: () => ({ selected, bound }),
    });

    const context = getDocxWorkspaceContext();
    expect(context.capabilities?.find((item) => item.sessionId === "session-1")?.operations)
      .toContain("create_docx_format_candidate");
    expect(context.journalTemplates).toEqual([
      { sessionId: "session-1", selected, bound },
      { sessionId: "session-2", selected: null, bound: null },
    ]);
    expect(await tool("get_docx_workspace_context")({})).toMatchObject({
      journalTemplates: context.journalTemplates,
    });
    expect(getDocxWorkspaceContext("foreign-project").journalTemplates)
      .toEqual([{ sessionId: "foreign-session", selected, bound }]);

    const taskContext = await runTaskDocxOperation({
      projectId: "app-project", workbenchProjectId: "paper-project",
    }, "session-1", "context", {});
    expect(taskContext.result).toMatchObject({
      writable: [{ sessionId: "session-1" }],
      capabilities: [{ sessionId: "session-1" }],
      journalTemplates: [{ sessionId: "session-1", selected, bound }],
    });
  });

  it("lists only retained template worlds with their readiness projection", async () => {
    const scope = { article_type: "journal", stage: "submission", language: "en" };
    vi.mocked(invoke).mockResolvedValueOnce({
      worlds: [
        {
          version_id: "world-template", journal_id: "ieee", journal_name: "IEEE",
          version_ordinal: 7, created_at: "2026-11-24T00:00:00Z", scope,
          template_preparation: {
            state: "ready", reason: null, analyzer_version: "analyzer-7",
            current_analyzer_version: "analyzer-7",
          },
        },
        {
          version_id: "world-rules", journal_id: "ieee", journal_name: "IEEE",
          version_ordinal: 6, created_at: "2026-11-23T00:00:00Z", scope,
        },
      ],
      projects: [],
    });

    await expect(tool("list_docx_templates")({})).resolves.toEqual({
      templates: [{
        versionId: "world-template",
        journal: "IEEE",
        version: 7,
        status: "ready",
        analyzerVersion: "analyzer-7",
      }],
    });
    expect(vi.mocked(invoke)).toHaveBeenCalledExactlyOnceWith("journal_workbench_request", {
      path: "/api/state",
      payload: null,
    });
  });

  it("registers check and candidate reads only for the matching ordinary-chat run", () => {
    const invocation = vi.mocked(invoke);
    expect(createDocxAgentTools()).not.toHaveProperty("read_docx_template_check");
    expect(createDocxAgentTools()).not.toHaveProperty("read_docx_candidate_review");
    expect(createDocxAgentTools()).not.toHaveProperty("read_docx_saved_content");
    expect(createDocxAgentTools()).not.toHaveProperty("read_docx_template_styles");
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    try {
      const wrongSignal = createDocxAgentTools({ signal: new AbortController().signal });
      expect(wrongSignal).not.toHaveProperty("read_docx_template_check");
      expect(wrongSignal).not.toHaveProperty("read_docx_candidate_review");
      expect(wrongSignal).not.toHaveProperty("read_docx_saved_content");
      expect(wrongSignal).not.toHaveProperty("read_docx_template_styles");
      const tools = createDocxAgentTools({ signal: controller.signal });
      expect(tools).toHaveProperty("read_docx_template_check");
      expect(tools).toHaveProperty("read_docx_candidate_review");
      expect(tools).toHaveProperty("read_docx_saved_content");
      expect(tools).toHaveProperty("read_docx_template_styles");
      expect(invocation).not.toHaveBeenCalled();
    } finally {
      endChatRun(run);
    }
    expect(createDocxAgentTools({ signal: controller.signal }))
      .not.toHaveProperty("read_docx_template_check");
    expect(createDocxAgentTools({ signal: controller.signal }))
      .not.toHaveProperty("read_docx_saved_content");

    const otherController = new AbortController();
    const otherRun = beginChatRun(otherController, "other-project");
    try {
      const tools = createDocxAgentTools({ signal: otherController.signal });
      expect(tools).not.toHaveProperty("read_docx_template_check");
      expect(tools).not.toHaveProperty("read_docx_candidate_review");
      expect(tools).not.toHaveProperty("read_docx_saved_content");
      expect(tools).not.toHaveProperty("read_docx_template_styles");
    } finally {
      endChatRun(otherRun);
    }
  });

  it("reads exact saved-check status through its Word session without checking or navigating", async () => {
    register(harness().session, {
      getFormatCandidateTemplates: () => ({
        selected: {
          versionId: "world-first", journal: "First", version: 1,
          status: "ready", analyzerVersion: "analyzer-first",
        },
        bound: null,
      }),
    });
    const local = harness();
    const check = vi.fn();
    const selectedTemplate = {
      versionId: "world-selected", journal: "IEEE", version: 7,
      status: "ready" as const, analyzerVersion: "analyzer-1",
    };
    local.edit("p1", "Live revision one.");
    register(local.session, {
      sessionId: "session-2",
      workbenchProjectId: "paper-2",
      baselineId: "baseline-2",
      sourceSha256: "c".repeat(64),
      check,
      getFormatCandidateTemplates: () => ({ selected: selectedTemplate, bound: null }),
    });
    const response = {
      operation: "status",
      scope: "current",
      project: { project_id: "paper-2" },
      check: { check_id: "check-2" },
    };
    const invocation = vi.mocked(invoke).mockResolvedValueOnce(response);
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    try {
      const { read_docx_template_check: read } = createDocxAgentTools({ signal: controller.signal });
      await expect(read.execute({
        session_id: "session-2", operation: "status", check_id: "check-2",
      })).resolves.toMatchObject({
        ...response,
        document: {
          sessionId: "session-2",
          baselineId: "baseline-2",
          sourceSha256: "c".repeat(64),
          sessionRevision: 1,
          savedRevision: 0,
          dirty: true,
        },
        selectedTemplate,
        candidateReviewRead: {
          tool: "read_docx_candidate_review",
          arguments: { session_id: "session-2" },
        },
      });
      expect(invocation).toHaveBeenCalledExactlyOnceWith("journal_docx_check_for_agent", {
        projectId: "paper-2",
        sessionId: "session-2",
        query: { operation: "status", check_id: "check-2" },
      });
      expect(check).not.toHaveBeenCalled();
      expect(local.session.revision()).toBe(1);
      expect(useAgentWorkspaceStore.getState().operations).toEqual([]);
      expect(useAgentWorkspaceStore.getState().latestTarget).toBeNull();

      unregisterDocxAgentSession("session-2");
      await expect(read.execute({
        session_id: "session-2", operation: "status", check_id: "check-2",
      })).resolves.toHaveProperty("error");
      expect(invocation).toHaveBeenCalledOnce();
    } finally {
      endChatRun(run);
    }
  });

  it("reads the pending candidate only for the explicit Word session in ordinary chat", async () => {
    register(harness().session);
    register(harness().session, { sessionId: "session-2", workbenchProjectId: "other-paper" });
    register(harness().session, { sessionId: "foreign-session", appProjectId: "foreign-project" });
    expect(createDocxAgentTools()).not.toHaveProperty("read_docx_candidate_review");
    const result = { schema_version: 1, summary: { candidate_check_id: "check-1" } };
    const invocation = vi.mocked(invoke).mockResolvedValueOnce(result);
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    try {
      const { read_docx_candidate_review: read } = createDocxAgentTools({ signal: controller.signal });
      await expect(read.execute({})).resolves.toHaveProperty("error");
      await expect(read.execute({ session_id: "foreign-session" })).resolves.toMatchObject({
        error: expect.stringContaining("not bound"),
      });
      expect(invocation).not.toHaveBeenCalled();
      const query = { check_id: "check-1", collection: "remaining", offset: 20, limit: 20 };
      await expect(read.execute({ session_id: "session-1", ...query })).resolves.toEqual(result);
      expect(invocation).toHaveBeenCalledExactlyOnceWith("journal_candidate_review_for_agent", {
        projectId: "paper-project", sessionId: "session-1", query,
      });
      expect(useAgentWorkspaceStore.getState().operations).toEqual([]);
      expect(useAgentWorkspaceStore.getState().latestTarget).toBeNull();
      unregisterDocxAgentSession("session-1");
      await expect(read.execute({ session_id: "session-1", ...query })).resolves.toHaveProperty("error");
      expect(invocation).toHaveBeenCalledTimes(1);
    } finally {
      endChatRun(run);
    }
  });

  it("passes the ordinary-chat candidate basis without checking or navigating", async () => {
    const local = harness();
    const basis = { check_id: "candidate-1", matches: true };
    const check = vi.fn();
    register(local.session, { check, getFormatCandidateBasis: () => basis });
    const invocation = vi.mocked(invoke).mockResolvedValueOnce({ review_status: "pending_review" });
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    try {
      const { read_docx_candidate_review: read } = createDocxAgentTools({ signal: controller.signal });
      const query = { check_id: "candidate-1", collection: "remaining", offset: 20, limit: 20 };
      await expect(read.execute({ session_id: "session-1", ...query }))
        .resolves.toEqual({ review_status: "pending_review" });
      expect(invocation).toHaveBeenCalledExactlyOnceWith("journal_candidate_review_for_agent", {
        projectId: "paper-project", sessionId: "session-1", query, liveBasis: basis,
      });
      expect(check).not.toHaveBeenCalled();
      expect(local.session.revision()).toBe(0);
      expect(useAgentWorkspaceStore.getState().operations).toEqual([]);
      expect(useAgentWorkspaceStore.getState().latestTarget).toBeNull();
    } finally {
      endChatRun(run);
    }
  });

  it("refuses a chat-only check read after its run ends", async () => {
    register(harness().session);
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    const { read_docx_template_check: read } = createDocxAgentTools({ signal: controller.signal });
    endChatRun(run);

    await expect(read.execute({ session_id: "session-1", operation: "status" }))
      .resolves.toMatchObject({ error: expect.stringContaining("no longer owns") });
    expect(vi.mocked(invoke)).not.toHaveBeenCalled();
  });

  it.each([
    ["read_docx_saved_content", { operation: "content" }],
    ["read_docx_template_styles", {}],
  ] as const)("keeps %s bound to the owning chat and an open same-project session", async (name, query) => {
    register(harness().session);
    register(harness().session, { sessionId: "foreign-session", appProjectId: "foreign-project" });
    const invocation = vi.mocked(invoke);
    const readFor = (signal: AbortSignal) =>
      (createDocxAgentTools({ signal }) as Record<string, { execute: Exec }>)[name];

    let controller = new AbortController();
    let run = beginChatRun(controller, "app-project");
    try {
      const read = readFor(controller.signal);
      await expect(read.execute(query)).resolves.toHaveProperty("error");
      await expect(read.execute({ session_id: "foreign-session", ...query })).resolves.toMatchObject({
        error: expect.stringContaining("not bound"),
      });
      expect(invocation).not.toHaveBeenCalled();

      endChatRun(run);
      await expect(read.execute({ session_id: "session-1", ...query })).resolves.toMatchObject({
        error: expect.stringContaining("no longer owns"),
      });
      expect(invocation).not.toHaveBeenCalled();

      controller = new AbortController();
      const duringRun = beginChatRun(controller, "app-project");
      run = duringRun;
      invocation.mockImplementationOnce(async () => {
        endChatRun(duringRun);
        return { stale: true };
      });
      await expect(readFor(controller.signal).execute({ session_id: "session-1", ...query }))
        .resolves.toMatchObject({ error: expect.stringContaining("no longer owns") });
      expect(invocation).toHaveBeenCalledOnce();

      unregisterDocxAgentSession("session-1");
      controller = new AbortController();
      run = beginChatRun(controller, "app-project");
      await expect(readFor(controller.signal).execute({ session_id: "session-1", ...query }))
        .resolves.toMatchObject({ error: expect.stringContaining("not bound") });
      expect(invocation).toHaveBeenCalledOnce();
    } finally {
      endChatRun(run);
    }
  });

  it("pages a pinned saved baseline and replays its retained record without touching the live document", async () => {
    const local = harness();
    const reveal = vi.fn();
    local.edit("p1", "Unsaved revision one.");
    register(local.session, {
      reveal,
      workbenchProjectId: "paper-project",
      baselineId: "baseline-1",
      sourceSha256: "b".repeat(64),
    });
    const invocation = vi.mocked(invoke);
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    try {
      const { read_docx_saved_content: read } = createDocxAgentTools({ signal: controller.signal });
      const query = {
        baseline_id: "baseline-history",
        expected_source_sha256: "d".repeat(64),
        query: { object_type: "reference", page_number: 2, page_size: 1, cursor: "cursor-2" },
      };
      const nextQuery = {
        ...query,
        query: { ...query.query, page_number: 3, cursor: "cursor-3" },
      };
      const fullQuery = {
        operation: "saved_read",
        read_record_id: "read-compact",
        baseline_id: "baseline-history",
        expected_source_sha256: "d".repeat(64),
        detail: "full",
      };
      const compact = {
        items: [{ object_type: "reference", object_id: "reference-2", text: "Smith, 2024." }],
        delivery: { read_record_id: "read-compact" },
        nextRead: {
          tool: "read_docx_saved_content",
          arguments: { session_id: "session-1", operation: "content", ...nextQuery },
        },
        fullRead: {
          tool: "read_docx_saved_content",
          arguments: { session_id: "session-1", ...fullQuery },
        },
      };
      invocation.mockResolvedValueOnce(compact);
      await expect(read.execute({ session_id: "session-1", operation: "content", ...query }))
        .resolves.toEqual(compact);
      expect(invocation).toHaveBeenNthCalledWith(1, "journal_docx_content_for_agent", {
        projectId: "paper-project",
        sessionId: "session-1",
        baselineId: "baseline-1",
        sourceSha256: "b".repeat(64),
        query: { operation: "content", ...query },
      });

      const next = {
        items: [{ object_type: "reference", object_id: "reference-3", text: "Jones, 2025." }],
        delivery: { read_record_id: "read-next" },
        nextRead: null,
        fullRead: {
          tool: "read_docx_saved_content",
          arguments: { session_id: "session-1", ...fullQuery, read_record_id: "read-next" },
        },
      };
      invocation.mockResolvedValueOnce(next);
      await expect(read.execute(compact.nextRead.arguments)).resolves.toEqual(next);
      expect(invocation).toHaveBeenNthCalledWith(2, "journal_docx_content_for_agent", {
        projectId: "paper-project",
        sessionId: "session-1",
        baselineId: "baseline-1",
        sourceSha256: "b".repeat(64),
        query: { operation: "content", ...nextQuery },
      });

      const retained = {
        items: [{ object_type: "reference", object_id: "reference-2", text: "Smith, 2024." }],
        delivery: { read_record_id: "read-compact" },
        nextRead: null,
      };
      invocation.mockResolvedValueOnce(retained);
      await expect(read.execute(compact.fullRead.arguments)).resolves.toEqual(retained);
      expect(invocation).toHaveBeenNthCalledWith(3, "journal_docx_content_for_agent", {
        projectId: "paper-project",
        sessionId: "session-1",
        baselineId: "baseline-1",
        sourceSha256: "b".repeat(64),
        query: fullQuery,
      });
      expect(local.session.revision()).toBe(1);
      expect(reveal).not.toHaveBeenCalled();
      expect(useAgentWorkspaceStore.getState().operations).toEqual([]);
      expect(useAgentWorkspaceStore.getState().latestTarget).toBeNull();
    } finally {
      endChatRun(run);
    }
  });

  it("returns the bound template styles exactly instead of the application's selected template", async () => {
    const local = harness();
    const reveal = vi.fn();
    const selectedTemplate = {
      versionId: "world-app-picked", journal: "Application pick", version: 1,
      status: "ready" as const, analyzerVersion: "analyzer-app",
    };
    const getFormatCandidateTemplates = vi.fn(() => ({ selected: selectedTemplate, bound: null }));
    register(local.session, { reveal, getFormatCandidateTemplates });
    const invocation = vi.mocked(invoke);
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    try {
      const { read_docx_template_styles: read } = createDocxAgentTools({ signal: controller.signal });
      const query = {
        role: "heading", heading_level: 2, style_id: "Heading2",
        offset: 20, limit: 20, expected_binding_id: "binding-backend",
      };
      const response = {
        schema_version: 1,
        operation: "template_styles",
        project_id: "paper-project",
        status: "available",
        binding: {
          binding_id: "binding-backend", baseline_id: "baseline-1", world_version_id: "world-bound",
          previous_binding_id: null,
        },
        source_sha256: "e".repeat(64),
        styles: [{ style_id: "Heading2", role: "heading", heading_level: 2 }],
        total: 2,
        has_more: true,
        next_offset: 40,
        nextRead: {
          tool: "read_docx_template_styles",
          arguments: {
            session_id: "session-1",
            role: "heading", heading_level: 2, style_id: "Heading2",
            offset: 40, limit: 20, expected_binding_id: "binding-backend",
          },
        },
      };
      invocation.mockResolvedValueOnce(response);
      await expect(read.execute({ session_id: "session-1", ...query })).resolves.toEqual(response);
      expect(invocation).toHaveBeenCalledExactlyOnceWith("journal_docx_template_styles_for_agent", {
        projectId: "paper-project", sessionId: "session-1", query,
      });
      expect(local.session.revision()).toBe(0);
      expect(reveal).not.toHaveBeenCalled();
      expect(useAgentWorkspaceStore.getState().operations).toEqual([]);
      expect(useAgentWorkspaceStore.getState().latestTarget).toBeNull();
    } finally {
      endChatRun(run);
    }
  });

  it("refuses a duplicate session ID without replacing the live registration", async () => {
    const original = harness([paragraph("p1", "Original session.")]);
    const replacement = harness([paragraph("p1", "Replacement session.")]);
    register(original.session);
    replacement.edit("p1", "Unregistered replacement edit.");

    expect(() => register(replacement.session, {
      baselineId: "replacement-baseline",
      sourceSha256: "f".repeat(64),
    })).toThrow("already registered");
    expect(await DOCX_AGENT_HOST.readDocument()).toMatchObject({
      document: {
        sessionId: "session-1",
        baselineId: "baseline-1",
        sourceSha256: "a".repeat(64),
        sessionRevision: 0,
      },
      paragraphs: [{ text: "Original session." }],
    });
  });

  it("settles a recorded task operation only in its original project and working copy", async () => {
    const recorded = vi.fn(async () => {});
    register(harness().session, { onTaskOperationRecorded: recorded });
    const scope = { projectId: "app-project", workbenchProjectId: "paper-project" };
    await settleTaskDocxOperation(scope, "committed-operation", "session-1");
    expect(recorded).toHaveBeenCalledExactlyOnceWith("committed-operation");
    await expect(settleTaskDocxOperation(
      { ...scope, workbenchProjectId: "other-paper" }, "committed-operation", "session-1",
    )).rejects.toThrow("unavailable or ambiguous");
    unregisterDocxAgentSession("session-1");
    await expect(settleTaskDocxOperation(scope, "committed-operation", "session-1"))
      .rejects.toThrow("unavailable or ambiguous");
    expect(recorded).toHaveBeenCalledOnce();
  });

  it("resolves the engine paragraph ID only when context is requested and refuses stale or reference selections", () => {
    const local = harness();
    const readParagraphs = vi.spyOn(local.session, "listParagraphs");
    register(local.session);
    const view = { projectId: "app-project", documentId: "paper", title: "Paper", kind: "docx" as const,
      role: "working" as const, revision: "0", sessionId: "session-1", sessionRevision: 0,
      selection: { revision: "0", paraId: "p1", quote: "Original paragraph." } };
    useAgentWorkspaceStore.getState().publishView(view);
    expect(readParagraphs).not.toHaveBeenCalled();
    expect(getDocxWorkspaceContext().selectionWriteTarget).toEqual({ sessionId: "session-1", paragraphRef: "p1", revision: 0 });
    expect(readParagraphs).toHaveBeenCalledOnce();
    readParagraphs.mockClear();

    local.edit("p1", "Manual edit");
    expect(getDocxWorkspaceContext().selectionWriteTarget).toBeNull();
    expect(readParagraphs).not.toHaveBeenCalled();
    const fresh = { ...view, revision: "1", sessionRevision: 1, selection: { ...view.selection, revision: "1" } };
    useAgentWorkspaceStore.getState().publishView({ ...fresh, role: "original" });
    expect(getDocxWorkspaceContext().selectionWriteTarget).toBeNull();
    expect(readParagraphs).not.toHaveBeenCalled();

    useAgentWorkspaceStore.getState().publishView({ ...fresh, selection: { revision: "1", paraId: "removed" } });
    expect(getDocxWorkspaceContext().selectionWriteTarget).toBeNull();
    useAgentWorkspaceStore.getState().publishView({ ...fresh, selection: { ...fresh.selection, paragraphRef: "another-paragraph" } });
    expect(getDocxWorkspaceContext().selectionWriteTarget).toBeNull();
    useAgentWorkspaceStore.getState().publishView(fresh);
    expect(getDocxWorkspaceContext().selectionWriteTarget).toEqual({ sessionId: "session-1", paragraphRef: "p1", revision: 1 });
  });

  it("keeps original selections separate and validates live write addresses against manual edits", () => {
    const local = harness();
    register(local.session);
    const view = { projectId: "app-project", documentId: "paper", title: "Paper", kind: "docx" as const,
      role: "original" as const, revision: "original-hash", sessionId: "session-1",
      selection: { revision: "0", paragraphRef: "p1", quote: "Original paragraph." } };
    useAgentWorkspaceStore.getState().publishView(view);
    expect(getDocxWorkspaceContext()).toMatchObject({ viewed: { role: "original" }, selectionWriteTarget: null,
      writable: [{ sessionId: "session-1", sessionRevision: 0, dirty: false }] });
    useAgentWorkspaceStore.getState().publishView({ ...view, role: "working" });
    expect(getDocxWorkspaceContext().selectionWriteTarget).toEqual({ sessionId: "session-1", paragraphRef: "p1", revision: 0 });
    local.edit("p1", "Manual edit");
    expect(getDocxWorkspaceContext()).toMatchObject({ selectionWriteTarget: null,
      writable: [{ sessionRevision: 1, dirty: true }] });
  });

  it("reports actual chat start, refusal and save success while respecting paused navigation", async () => {
    const local = harness();
    let finishSave!: (value: unknown) => void;
    const save = vi.fn(() => new Promise((resolve) => { finishSave = resolve; }));
    local.session.formatParagraph = vi.fn((): DocxApplyResult => ({ ok: false, code: "stale-target", message: "Manual edit advanced revision", changed: false, revision: 0 }));
    register(local.session, { save });
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    const tools = createDocxAgentTools({ signal: controller.signal });
    const pending = tools.save_docx_document.execute({ expected_revision: 0 });
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({ operation: "save", phase: "started",
      origin: { kind: "chat", flowId: run.flowId } });
    useAgentWorkspaceStore.getState().pause();
    const navigation = useAgentWorkspaceStore.getState().navigation;
    finishSave({ baselineId: "saved", revision: 0, sourceSha256: "b".repeat(64),
      document: { sessionId: "session-1", baselineId: "saved", sessionRevision: 0, savedRevision: 0, dirty: false } });
    await pending;
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({ phase: "succeeded", operation: "save", result: { baselineId: "saved" } });
    expect(useAgentWorkspaceStore.getState().navigation).toBe(navigation);
    await tools.apply_docx_format.execute({ paragraph_ref: "p1", expected_revision: 0, font: { size: 19 } });
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({ phase: "failed", operation: "format", error: "Manual edit advanced revision" });
    endChatRun(run);
  });

  it("stops consecutive approved equation writes when approval is withdrawn or a request is cancelled", async () => {
    const local = harness();
    const writeEquation = vi.fn((): DocxApplyResult => {
      local.edit("p1", "x^2");
      return { ok: true, changed: true, revision: local.session.revision() };
    });
    Object.assign(local.session, { writeEquation, isEditing: () => true });
    register(local.session);
    useWorkspaceSurfaceStore.setState({ active: "word" });
    useChatsStore.setState({ projectId: "app-project", activeId: "chat-1", chats: [] });
    useAgentWorkspaceStore.getState().publishView({
      projectId: "app-project",
      documentId: "paper",
      title: "Paper",
      kind: "docx",
      role: "working",
      revision: "0",
      sessionId: "session-1",
      sessionRevision: 0,
    });
    mocks.compileDocxEquation.mockResolvedValue(compiledEquation());
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    run.chatId = "chat-1";
    let allowContinuation = true;
    let capturedGuard: (() => void) | undefined;
    try {
      const tools = createDocxAgentTools({
        signal: controller.signal,
        confirmDocx: async (request: DocxToolApprovalRequest, scope: DocxApprovalScope) => {
          if (!allowContinuation) return false;
          approveWordTurn(run, request, scope);
          capturedGuard = wordTurnCommitGuard(run, request, scope);
          return capturedGuard ?? false;
        },
      });

      expect(await tools.write_docx_equation.execute({
        paragraph_ref: "p1", expected_revision: 0, latex: "x^2", offset: 0,
      })).toMatchObject({ ok: true, changed: true, revision: 1 });
      expect(run.wordApproval).not.toBeNull();
      const guard = capturedGuard;
      if (!guard) throw new Error("Continuous Word approval was not established.");

      revokeWordTurnApproval(run);
      expect(run.wordApproval).toBeNull();
      expect(() => guard()).toThrow("Continuous Word approval ended before this edit");
      allowContinuation = false;
      expect(await tools.write_docx_equation.execute({
        paragraph_ref: "p1", expected_revision: 1, latex: "y^2", offset: 0,
      })).toMatchObject({ declined: true });
      expect(writeEquation).toHaveBeenCalledOnce();
      expect(local.session.revision()).toBe(1);

      const cancelled = new AbortController();
      expect(await createDocxAgentTools({
        signal: cancelled.signal,
        confirmDocx: async () => {
          cancelled.abort();
          return true;
        },
      }).write_docx_equation.execute({
        paragraph_ref: "p1", expected_revision: 1, latex: "z^2", offset: 0,
      })).toMatchObject({ error: expect.stringContaining("cancelled before mutation") });
      expect(writeEquation).toHaveBeenCalledOnce();
    } finally {
      endChatRun(run);
    }
  });

  it("denies an approved equation write when the Word surface changes during conversion", async () => {
    const local = harness();
    const writeEquation = vi.fn((): DocxApplyResult => {
      local.edit("p1", "x^2");
      return { ok: true, changed: true, revision: local.session.revision() };
    });
    Object.assign(local.session, { writeEquation, isEditing: () => true });
    register(local.session);
    useWorkspaceSurfaceStore.setState({ active: "word" });
    useChatsStore.setState({ projectId: "app-project", activeId: "chat-1", chats: [] });
    useAgentWorkspaceStore.getState().publishView({
      projectId: "app-project",
      documentId: "paper",
      title: "Paper",
      kind: "docx",
      role: "working",
      revision: "0",
      sessionId: "session-1",
      sessionRevision: 0,
    });
    let resolveConversion!: (compiled: CompiledDocxEquation) => void;
    mocks.compileDocxEquation.mockReturnValueOnce(
      new Promise<CompiledDocxEquation>((resolve) => {
        resolveConversion = resolve;
      }),
    );
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    run.chatId = "chat-1";
    try {
      const tools = createDocxAgentTools({
        signal: controller.signal,
        confirmDocx: async (request: DocxToolApprovalRequest, scope: DocxApprovalScope) => {
          approveWordTurn(run, request, scope);
          return wordTurnCommitGuard(run, request, scope) ?? false;
        },
      });
      const pending = tools.write_docx_equation.execute({
        paragraph_ref: "p1", expected_revision: 0, latex: "x^2", offset: 0,
      });
      await vi.waitFor(() => expect(mocks.compileDocxEquation).toHaveBeenCalledOnce());
      expect(run.wordApproval).not.toBeNull();
      expect(writeEquation).not.toHaveBeenCalled();

      useWorkspaceSurfaceStore.setState({ active: "files" });
      const approvalCleared = run.wordApproval === null;
      resolveConversion(compiledEquation());
      expect(await pending).toMatchObject({
        error: expect.stringContaining("Continuous Word approval ended before this edit"),
      });
      expect(approvalCleared).toBe(true);
      expect(writeEquation).not.toHaveBeenCalled();
      expect(local.session.revision()).toBe(0);
      expect(local.session.listParagraphs()[0].text).toBe("Original paragraph.");
    } finally {
      resolveConversion(compiledEquation());
      endChatRun(run);
    }
  });

  it.each([
    ["the view becomes original", "view", true],
    ["editing ends", "edit", true],
    ["the active chat changes", "chat", false],
    ["the project changes", "project", true],
    ["the live session is replaced", "replacement", true],
  ] as const)("invalidates direct Word approval when %s", async (_description, invalidation, scopeLosesContinuity) => {
    const local = harness();
    let editing = true;
    const editingListeners = new Set<() => void>();
    Object.assign(local.session, {
      isEditing: () => editing,
      subscribeEditingMode: (listener: () => void) => {
        editingListeners.add(listener);
        return () => {
          editingListeners.delete(listener);
        };
      },
    });
    register(local.session);
    useWorkspaceSurfaceStore.setState({ active: "word" });
    useChatsStore.setState({ projectId: "app-project", activeId: "chat-1", chats: [] });
    const view = {
      projectId: "app-project",
      documentId: "paper",
      title: "Paper",
      kind: "docx" as const,
      role: "working" as const,
      revision: "0",
      sessionId: "session-1",
      sessionRevision: 0,
    };
    useAgentWorkspaceStore.getState().publishView(view);
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    run.chatId = "chat-1";
    try {
      const scopeFor = DOCX_AGENT_HOST.approvalScope;
      if (!scopeFor) throw new Error("The DOCX approval scope is unavailable.");
      const scope = scopeFor("session-1");
      const request: DocxToolApprovalRequest = {
        tool: "write_docx_equation",
        summary: "Approved Word edit",
        docxTarget: {
          projectId: "app-project",
          sessionId: "session-1",
          filename: "paper.docx",
          paragraphRef: "p1",
          revision: 0,
        },
        continuousEdit: true,
      };
      approveWordTurn(run, request, scope);
      expect(run.wordApproval).not.toBeNull();

      if (invalidation === "view") {
        useAgentWorkspaceStore.getState().publishView({ ...view, role: "original" });
      } else if (invalidation === "edit") {
        editing = false;
        for (const listener of editingListeners) listener();
      } else if (invalidation === "chat") {
        useChatsStore.setState({ activeId: "chat-2" });
      } else if (invalidation === "project") {
        useFilesStore.setState({ projectId: "other-project" });
      } else {
        unregisterDocxAgentSession("session-1");
        register(harness().session);
      }

      expect(scope.canContinue()).toBe(!scopeLosesContinuity);
      expect(run.wordApproval).toBeNull();
      expect(wordTurnCommitGuard(run, request, scope)).toBeUndefined();
    } finally {
      endChatRun(run);
    }
  });

  it("revokes Word auto-apply before a separately approved save, even if saving fails", async () => {
    const local = harness();
    Object.assign(local.session, { isEditing: () => true });
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    run.chatId = "chat-1";
    useWorkspaceSurfaceStore.setState({ active: "word" });
    useChatsStore.setState({ projectId: "app-project", activeId: "chat-1", chats: [] });
    useAgentWorkspaceStore.getState().publishView({
      projectId: "app-project",
      documentId: "paper",
      title: "Paper",
      kind: "docx",
      role: "working",
      revision: "0",
      sessionId: "session-1",
      sessionRevision: 0,
    });

    let approvalAtSave: unknown = "not called";
    const save = vi.fn<NonNullable<DocxAgentRegistration["save"]>>(async () => {
      approvalAtSave = run.wordApproval;
      throw new Error("DOCX save refused");
    });
    register(local.session, { save });
    const confirmDocx = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    try {
      const scopeFor = DOCX_AGENT_HOST.approvalScope;
      if (!scopeFor) throw new Error("The DOCX approval scope is unavailable.");
      approveWordTurn(run, {
        tool: "write_docx_equation",
        summary: "Approved Word edit",
        docxTarget: {
          projectId: "app-project",
          sessionId: "session-1",
          filename: "paper.docx",
          paragraphRef: "p1",
          revision: 0,
        },
        continuousEdit: true,
      }, scopeFor("session-1"));
      expect(run.wordApproval).not.toBeNull();

      const tools = createDocxAgentTools({ signal: controller.signal, confirmDocx });
      expect(await tools.save_docx_document.execute({ expected_revision: 0 }))
        .toEqual({ error: "Error: DOCX save refused" });
      expect(approvalAtSave).toBeNull();
      expect(run.wordApproval).toBeNull();
      expect(await tools.save_docx_document.execute({ expected_revision: 0 }))
        .toMatchObject({ declined: true });
      expect(save).toHaveBeenCalledOnce();
      expect(confirmDocx).toHaveBeenCalledTimes(2);
    } finally {
      endChatRun(run);
    }
  });

  it("queues reveal until the host consumes it and refuses changed revisions or projects", async () => {
    const local = harness();
    const reveal = vi.fn();
    register(local.session, { reveal });
    const result = await createDocxAgentTools().reveal_docx_working_copy.execute({ paragraph_ref: "p1", expected_revision: 0 });
    expect(result).toMatchObject({ navigation: "requested" });
    expect(reveal).not.toHaveBeenCalled();
    const target = useAgentWorkspaceStore.getState().operations.at(-1)!.target!;
    const cancelled = new AbortController();
    cancelled.abort();
    await revealDocxWorkspaceTarget(target, cancelled.signal);
    expect(reveal).not.toHaveBeenCalled();
    await revealDocxWorkspaceTarget(target);
    expect(reveal).toHaveBeenCalledWith({ paragraphRef: "p1", paraId: "p1", expectedRevision: 0 });
    local.edit("p1", "changed");
    await expect(revealDocxWorkspaceTarget(target)).rejects.toThrow("Read the current paragraph for a fresh reference and revision");
    await expect(revealDocxWorkspaceTarget({ ...target, projectId: "other" })).rejects.toThrow("another project");
    expect(reveal).toHaveBeenCalledOnce();
  });

  it("does not present an older saved-baseline check as current after manual edits", async () => {
    const local = harness();
    let finishCheck!: () => void;
    register(local.session, { check: () => new Promise((resolve) => {
      finishCheck = () => resolve({ template: "world", check: { check_id: "retained-old-check" } });
    }) });
    const checking = createDocxAgentTools().check_docx_template.execute({ template: "world" });
    await vi.waitFor(() => expect(finishCheck).toBeTypeOf("function"));
    local.edit("p1", "Manual edit during check");
    finishCheck();
    expect(await checking).toMatchObject({ error: expect.stringContaining("changed while its saved baseline") });
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({ operation: "check", phase: "failed" });
  });

  it("uses runtime task origin, scopes context and records callback failures", async () => {
    const local = harness();
    register(local.session, { prepareFonts: async () => ({ missing: ["SimSun"], resolving: true }),
      exportDocument: async () => { throw new Error("Export denied"); } });
    const origin = { kind: "task" as const, taskId: "actual-task", generation: 3 };
    const scope = { projectId: "app-project", workbenchProjectId: "paper-project", operationId: "op", origin };
    const result = await runTaskDocxOperation(scope, "session-1", "prepare_fonts", {});
    expect(result.result).toEqual({ missing: ["SimSun"], resolving: true });
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({ id: "op", origin, phase: "succeeded" });
    await expect(runTaskDocxOperation({ ...scope, operationId: "export" }, "session-1", "export", {})).rejects.toThrow("Export denied");
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({ id: "export", origin, phase: "failed", error: "Error: Export denied" });
    const context = await runTaskDocxOperation(scope, "session-1", "context", {});
    expect(context.result).toMatchObject({ writable: [{ sessionId: "session-1" }] });
  });
});

describe("active DOCX Agent host", () => {
  it.each<{ query: DocxReadQuery; error: string }>([
    { query: { offset: -1 }, error: "offset must be a non-negative integer" },
    { query: { limit: 51 }, error: "one to fifty DOCX paragraphs" },
    { query: { textOffset: 0 }, error: "textOffset and textLimit must be supplied together" },
    { query: { textOffset: -1, textLimit: 10 }, error: "textOffset must be a non-negative UTF-16 offset" },
    { query: { textOffset: 0, textLimit: 8001 }, error: "one to eight thousand UTF-16 units" },
    { query: { atomOffset: -1 }, error: "atomOffset must be a non-negative atom index" },
    { query: { payloadOffset: -1 }, error: "payloadOffset must be a non-negative UTF-16 offset" },
    { query: { atomOffset: 0 }, error: "atomOffset requires textOffset and textLimit" },
    { query: { payloadOffset: 0 }, error: "payloadOffset requires atomOffset" },
    { query: { expectedRevision: -1 }, error: "expectedRevision must be a non-negative integer" },
    { query: { offset: 1, textOffset: 0, textLimit: 10 }, error: "does not identify an existing paragraph" },
  ])("rejects a malformed read continuation before reading paragraph content: $query", async ({ query, error }) => {
    const local = harness();
    const read = vi.spyOn(local.session, "readParagraph");
    register(local.session);
    await expect(DOCX_AGENT_HOST.readDocument(query)).rejects.toThrow(error);
    expect(read).not.toHaveBeenCalled();
    expect(local.session.revision()).toBe(0);
  });

  it("keeps a fresh recovered session dirty until it has a saved session revision", async () => {
    const local = harness([paragraph("p1", "Recovered unsaved text.")]);
    register(local.session, { savedRevision: -1 });
    const read = await DOCX_AGENT_HOST.readDocument();
    expect(read.document).toMatchObject({ sessionRevision: 0, savedRevision: -1, dirty: true });
    expect(read.paragraphs[0].text).toBe("Recovered unsaved text.");
    updateDocxAgentSession("session-1", { baselineId: "recovered-saved", savedRevision: 0 });
    expect((await DOCX_AGENT_HOST.readDocument()).document).toMatchObject({ baselineId: "recovered-saved", dirty: false });
  });

  it("binds an empty live document through its stable viewed document ID", async () => {
    const local = harness([]);
    register(local.session);
    useAgentWorkspaceStore.getState().publishView({
      projectId: "app-project",
      documentId: "docx:paper-project",
      title: "Paper",
      kind: "docx",
      role: "working",
      revision: "0",
      sessionRevision: 0,
    });

    expect(await DOCX_AGENT_HOST.readDocument()).toEqual({
      document: expect.objectContaining({
        sessionId: "session-1",
        sessionRevision: 0,
        savedRevision: 0,
        dirty: false,
      }),
      paragraphs: [],
      offset: 0,
      nextOffset: null,
      totalParagraphs: 0,
      nextQuery: null,
    });
  });

  it("lists and reads the live session while separating it from the saved baseline", async () => {
    const local = harness();
    register(local.session);
    local.edit("p1", "Unsaved text.");

    expect(await tool("list_docx_documents")({})).toEqual({
      documents: [
        expect.objectContaining({
          sessionId: "session-1",
          baselineId: "baseline-1",
          sessionRevision: 1,
          savedRevision: 0,
          dirty: true,
        }),
      ],
    });
    expect(await tool("read_docx_document")({})).toMatchObject({
      document: expect.objectContaining({
        sessionRevision: 1,
        savedRevision: 0,
        dirty: true,
      }),
      paragraphs: [
        { paragraphRef: "p1", text: "Unsaved text.", paraId: "p1",
          modelText: "Unsaved text.", displayText: "Unsaved text.", atoms: [],
          editableRanges: [{ start: 0, end: 13 }] },
      ],
      offset: 0, nextOffset: null, totalParagraphs: 1, next_query: null,
    });

    updateDocxAgentSession("session-1", {
      baselineId: "baseline-2",
      savedRevision: 1,
    });
    expect(await tool("read_docx_document")({})).toMatchObject({
      document: {
        baselineId: "baseline-2",
        sessionRevision: 1,
        savedRevision: 1,
        dirty: false,
      },
    });
  });

  it("reads one paragraph through its live package pin and continues the same text window", async () => {
    const local = harness([
      paragraph("p1", "First paragraph."),
      paragraph("p2", "Second paragraph."),
      paragraph("p3", "Final paragraph."),
    ]);
    register({ ...local.session, readVersion: () => "live-package-7" });

    const first = await tool("read_docx_document")({
      session_id: "session-1",
      paragraph_ref: "p3",
      read_version: "live-package-7",
      expected_revision: 0,
      text_offset: 0,
      text_limit: 9,
    }) as {
      readVersion: string;
      paragraphs: Array<{ paragraphRef: string; text: string }>;
      offset: number;
      nextOffset: number | null;
      textWindow: { paragraphRef: string; offset: number; nextOffset: number | null };
      next_query: DocxReadQuery;
    };
    expect(first).toMatchObject({
      readVersion: "live-package-7",
      paragraphs: [{ paragraphRef: "p3", text: "Final par" }],
      offset: 2,
      nextOffset: null,
      textWindow: { paragraphRef: "p3", offset: 0, nextOffset: 9 },
      next_query: {
        session_id: "session-1",
        paragraph_ref: "p3",
        read_version: "live-package-7",
        expected_revision: 0,
        text_offset: 9,
        text_limit: 9,
      },
    });

    const second = await tool("read_docx_document")(first.next_query) as {
      readVersion: string;
      paragraphs: Array<{ text: string }>;
      next_query: DocxReadQuery | null;
    };
    expect(second).toMatchObject({
      readVersion: "live-package-7",
      paragraphs: [{ text: "agraph." }],
      next_query: null,
    });
    expect(first.paragraphs[0].text + second.paragraphs[0].text).toBe("Final paragraph.");
  });

  it("refuses incomplete, stale or missing live paragraph pins before reading content", async () => {
    const local = harness([paragraph("p1", "Original paragraph.")]);
    const readParagraph = vi.spyOn(local.session, "readParagraph");
    register({ ...local.session, readVersion: () => "live-package-7" });

    await expect(DOCX_AGENT_HOST.readDocument({ readVersion: "live-package-7", expectedRevision: 0 }))
      .rejects.toThrow("requires session_id and expected_revision");
    await expect(DOCX_AGENT_HOST.readDocument({ sessionId: "session-1", readVersion: "live-package-7" }))
      .rejects.toThrow("requires session_id and expected_revision");
    await expect(DOCX_AGENT_HOST.readDocument({ sessionId: "session-1", paragraphRef: "p1" }))
      .rejects.toThrow("requires the exact versioned read route");
    await expect(DOCX_AGENT_HOST.readDocument({
      sessionId: "session-1", paragraphRef: "p1", readVersion: "live-package-7", expectedRevision: 0, offset: 1,
    })).rejects.toThrow("requires the exact versioned read route");
    expect(readParagraph).not.toHaveBeenCalled();

    await expect(tool("read_docx_document")({
      session_id: "session-1",
      paragraph_ref: "p1",
      read_version: "stale-package-6",
      expected_revision: 0,
    })).resolves.toMatchObject({ error: expect.stringContaining("live DOCX package has changed") });
    await expect(tool("read_docx_document")({
      session_id: "session-1",
      paragraph_ref: "missing",
      read_version: "live-package-7",
      expected_revision: 0,
    })).resolves.toMatchObject({ error: expect.stringContaining("reference paragraph is not present") });
    expect(readParagraph).not.toHaveBeenCalled();
  });

  it.each(["revision", "package"] as const)(
    "refuses a live read when the %s changes while its page is being assembled",
    async (change) => {
      const local = harness([paragraph("p1", "Original paragraph.")]);
      let readVersion = "live-package-7";
      const readParagraph = local.session.readParagraph.bind(local.session);
      local.session.readParagraph = (handle) => {
        const value = readParagraph(handle);
        if (change === "revision") local.edit("p1", "Edited during the read.");
        else readVersion = "live-package-8";
        return value;
      };
      register({ ...local.session, readVersion: () => readVersion });

      await expect(tool("read_docx_document")({
        session_id: "session-1",
        read_version: "live-package-7",
        expected_revision: 0,
      })).resolves.toMatchObject({ error: expect.stringContaining("changed during this read") });
    },
  );

  it("bounds continuation atoms and pages that cannot shrink to the transport limit", async () => {
    register(harness().session);
    await expect(tool("read_docx_document")({
      session_id: "session-1",
      expected_revision: 0,
      text_offset: 0,
      text_limit: 20,
      atom_offset: 1,
    })).resolves.toMatchObject({ error: expect.stringContaining("atomOffset is beyond the atoms") });

    const atom: DocxInlineAtom = {
      objectRef: "x".repeat(11_000), kind: "drawing", modelRange: { start: 0, end: 1 },
      displayRange: { start: 0, end: 1 }, displayText: "\uFFFC", readable: true,
      complete: true, editable: false,
    };
    const oversized = harness([paragraph("p1", "\uFFFC")], (current, revision) =>
      semantics(current, revision, { atoms: [atom], editableRanges: [] }));
    register(oversized.session, { sessionId: "session-2", workbenchProjectId: "paper-2" });
    await expect(tool("read_docx_document")({
      session_id: "session-2",
      expected_revision: 0,
      text_offset: 0,
      text_limit: 1,
    })).resolves.toMatchObject({ error: expect.stringContaining("cannot fit in 10000 JSON characters") });
  });

  it("reports unavailable live-only operations without compiling or changing the working copy", async () => {
    const local = harness();
    register({ ...local.session, replaceParagraphRange: undefined } as unknown as DocxSession);
    const tools = createDocxAgentTools();

    await expect(tools.replace_docx_text_range.execute({
      paragraph_ref: "p1", expected_revision: 0,
      range: { start: 0, end: 8 }, expected_text: "Original", replacement: "Revised",
    })).resolves.toMatchObject({ error: expect.stringContaining("text-range editing is unavailable") });
    await expect(tools.read_docx_format.execute({
      query: { paragraph_ref: "p1", kind: "paragraphs" },
    })).resolves.toMatchObject({ error: expect.stringContaining("formatting reads are unavailable") });
    await expect(tools.write_docx_equation.execute({
      paragraph_ref: "p1", expected_revision: 0, latex: "x^2", offset: 0,
    })).resolves.toMatchObject({ error: expect.stringContaining("equation writing is unavailable") });

    expect(mocks.compileDocxEquation).not.toHaveBeenCalled();
    expect(local.session.revision()).toBe(0);
    expect(local.session.listParagraphs()[0].text).toBe("Original paragraph.");
  });

  it("captures, suggests and applies one current paragraph", async () => {
    const local = harness();
    register(local.session);
    mocks.runInlineCompletion.mockResolvedValue("Revised paragraph.");

    const captured = (await tool("capture_docx_target")({
      paragraph_ref: "p1",
    })) as { targetId: string; revision: number; structure: string };
    expect(captured).toMatchObject({
      paragraphRef: "p1",
      text: "Original paragraph.",
      revision: 0,
      structure: "structure:Original paragraph.",
    });

    const suggestion = (await tool("suggest_docx_change")({
      paragraph_ref: "p1",
      instruction: "Make it clearer.",
      expected_revision: 0,
    })) as {
      target: { targetId: string };
      proposed: string;
      document: { sessionRevision: number; dirty: boolean };
    };
    expect(mocks.runInlineCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        instruction: "Make it clearer.",
        selection: "Original paragraph.",
      }),
    );
    expect(suggestion).toMatchObject({
      proposed: "Revised paragraph.",
      document: { sessionRevision: 0, dirty: false },
    });

    expect(await tool("apply_docx_suggestion")({
      target_id: suggestion.target.targetId,
      expected_revision: 0,
      text: suggestion.proposed,
    })).toMatchObject({
      ok: true,
      changed: true,
      document: { sessionRevision: 1, savedRevision: 0, dirty: true },
    });
  });

  it("rejects stale expected and target revisions without overwriting newer text", async () => {
    const local = harness();
    register(local.session);
    mocks.runInlineCompletion.mockResolvedValue("Never applied.");
    const suggestion = (await tool("suggest_docx_change")({
      paragraph_ref: "p1",
      instruction: "Revise.",
    })) as { target: { targetId: string } };

    expect(await tool("suggest_docx_change")({
      paragraph_ref: "p1",
      instruction: "Revise.",
      expected_revision: 4,
    })).toEqual({
      error: expect.stringContaining("expected revision 4, current revision 0"),
    });
    expect(await tool("apply_docx_suggestion")({
      target_id: suggestion.target.targetId,
      expected_revision: 4,
      text: "Wrong revision.",
    })).toMatchObject({
      ok: false,
      code: "stale-target",
      changed: false,
    });

    local.edit("p1", "User changed this.");
    expect(await tool("apply_docx_suggestion")({
      target_id: suggestion.target.targetId,
      expected_revision: 0,
      text: "Never overwrite.",
    })).toEqual({
      error: "Error: The DOCX suggestion target changed since it was captured.",
    });
    expect(local.session.listParagraphs()[0].text).toBe("User changed this.");
  });

  it("rejects a target that changes while the suggestion is being generated", async () => {
    const local = harness();
    register(local.session);
    let finish!: (value: string) => void;
    mocks.runInlineCompletion.mockReturnValue(
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
    );

    const pending = tool("suggest_docx_change")({
      paragraph_ref: "p1",
      instruction: "Revise.",
    });
    local.edit("p1", "User changed this first.");
    finish("Late suggestion.");

    await expect(pending).resolves.toEqual({
      error:
        "Error: The DOCX request was cancelled or its target changed.",
    });
  });

  it("serializes suggestions and cancels a generation whose original session closes", async () => {
    const local = harness();
    register(local.session);
    let finish!: (value: string) => void;
    mocks.runInlineCompletion.mockReturnValueOnce(new Promise<string>((resolve) => {
      finish = resolve;
    }));
    const suggest = tool("suggest_docx_change");
    const pending = suggest({ paragraph_ref: "p1", instruction: "Revise." });
    await vi.waitFor(() => expect(mocks.runInlineCompletion).toHaveBeenCalledOnce());

    await expect(suggest({ paragraph_ref: "p1", instruction: "Revise again." }))
      .resolves.toEqual({ error: "Error: A DOCX suggestion is already streaming." });
    expect(mocks.runInlineCompletion).toHaveBeenCalledOnce();

    unregisterDocxAgentSession("session-1");
    const reopened = harness([paragraph("p1", "Reopened paragraph.")]);
    register(reopened.session);
    finish("Late suggestion.");

    await expect(pending).resolves.toEqual({
      error: "Error: The DOCX request was cancelled or its target changed.",
    });
    expect(reopened.session.applySuggestion).not.toHaveBeenCalled();
  });

  it("streams the candidate to the caller and honors cancellation", async () => {
    const local = harness();
    register(local.session);
    const controller = new AbortController();
    const onToken = vi.fn();
    mocks.runInlineCompletion.mockImplementation(
      async ({ signal, onToken: emit }) => {
        emit("Partial candidate");
        expect(signal.aborted).toBe(false);
        return "Partial candidate";
      },
    );

    const streamingTools = createDocxAgentTools({
      signal: controller.signal,
      onToken,
    });
    expect(await (streamingTools.suggest_docx_change.execute as Exec)({
      paragraph_ref: "p1",
      instruction: "Revise.",
    })).toMatchObject({ proposed: "Partial candidate" });
    expect(onToken).toHaveBeenCalledWith("Partial candidate");

    const captured = (await tool("capture_docx_target")({
      paragraph_ref: "p1",
    })) as { targetId: string };
    controller.abort();
    const cancelledTools = createDocxAgentTools({
      signal: controller.signal,
    });
    expect(await (cancelledTools.apply_docx_suggestion.execute as Exec)({
      target_id: captured.targetId,
      expected_revision: 0,
      text: "Changed.",
    })).toMatchObject({
      error: expect.stringContaining("cancelled"),
    });
  });

  it("cannot apply a target after its session closes", async () => {
    const local = harness();
    register(local.session);
    const captured = (await tool("capture_docx_target")({
      paragraph_ref: "p1",
    })) as { targetId: string };
    unregisterDocxAgentSession("session-1");
    const reopened = harness();
    register(reopened.session);

    expect(await tool("apply_docx_suggestion")({
      target_id: captured.targetId,
      expected_revision: 0,
      text: "Must not apply.",
    })).toMatchObject({
      error: expect.stringContaining("no longer available"),
    });
    expect(reopened.session.applySuggestion).not.toHaveBeenCalled();
  });

  it("cannot use a target ID from another app project", async () => {
    const local = harness();
    register(local.session);
    const captured = (await tool("capture_docx_target")({
      paragraph_ref: "p1",
    })) as { targetId: string };
    useFilesStore.setState({ projectId: "other-project" });

    expect(await tool("apply_docx_suggestion")({
      target_id: captured.targetId,
      expected_revision: 0,
      text: "Must not apply.",
    })).toMatchObject({
      error: expect.stringContaining("not bound to the Agent for this project"),
    });
    expect(local.session.applySuggestion).not.toHaveBeenCalled();
  });

  it("refuses an unbound or other-project session", async () => {
    expect(await tool("read_docx_document")({})).toEqual({
      error: "Error: No active DOCX working copy is bound to the Agent.",
    });
    const local = harness();
    register(local.session, { appProjectId: "other-project" });
    expect(await tool("read_docx_document")({ session_id: "session-1" })).toEqual({
      error:
        "Error: DOCX session session-1 is not bound to the Agent for this project.",
    });
  });

  it("removes targets when the working copy closes", async () => {
    const local = harness();
    register(local.session);
    const captured = (await tool("capture_docx_target")({
      paragraph_ref: "p1",
    })) as { targetId: string };
    unregisterDocxAgentSession("session-1");

    expect(await tool("apply_docx_suggestion")({
      target_id: captured.targetId,
      expected_revision: 0,
      text: "Changed.",
    })).toEqual({
      error: `Error: DOCX suggestion target ${captured.targetId} is no longer available.`,
    });
  });

  it("does not bypass the session's complex-structure refusal", async () => {
    const local = harness();
    register(local.session);
    local.session.applySuggestion = vi.fn((): DocxApplyResult => ({
      ok: false,
      code: "unsupported-target",
      message: "Mixed formatting.",
      revision: 0,
      changed: false,
    }));
    const captured = (await tool("capture_docx_target")({
      paragraph_ref: "p1",
    })) as { targetId: string };

    expect(await tool("apply_docx_suggestion")({
      target_id: captured.targetId,
      expected_revision: 0,
      text: "Flattened.",
    })).toMatchObject({
      ok: false,
      code: expect.any(String),
      changed: false,
    });
  });

  it("rejects a stale target when the approval flow inspects it again", async () => {
    const local = harness();
    register(local.session);
    const captured = (await tool("capture_docx_target")({
      paragraph_ref: "p1",
    })) as { targetId: string };

    local.edit("p1", "User changed this while approval was pending.");

    await expect(DOCX_AGENT_HOST.inspectTarget(captured.targetId)).rejects.toThrow(
      "The DOCX suggestion target changed since it was captured.",
    );
    expect(local.session.applySuggestion).not.toHaveBeenCalled();
  });
});

function readableFormat(revision = 0, dirty = false) {
  return {
    document: { sessionId: "session-1", baselineId: "baseline-1",
      sessionRevision: revision, savedRevision: 0, dirty, filename: "paper.docx" },
    sourceSha256: "b".repeat(64), revision,
    paragraph: { paragraphRef: "p1", text: "Original paragraph.", revision,
      font: { bold: null, italic: null, underline: null, strikeThrough: null,
        highlightColor: null, subscript: null, superscript: null, name: null, size: null, color: null },
      paragraph: { alignment: "Left" as const, style: null, firstLineIndent: null,
        leftIndent: null, rightIndent: null, lineSpacing: null, spaceBefore: null,
        spaceAfter: null, widowControl: null, keepNext: null, keepLines: null,
        pageBreakBefore: null, readingOrder: "LeftToRight" as const } },
    objects: [{ object_id: "word/document.xml#0.0", kind: "paragraph" }],
    total: 1, nextOffset: null,
  };
}

function retainedTemplateCheck(
  template = "world-v7",
  check: Record<string, unknown> = {},
) {
  return {
    template,
    check: {
      check_id: "check-7",
      project_id: "paper-project",
      baseline_id: "baseline-1",
      world_version_id: template,
      source_sha256: "a".repeat(64),
      validity: "CURRENT",
      stale_reasons: [],
      update_available: false,
      summary: {},
      ...check,
    },
  };
}

describe("live DOCX format, save and template tools", () => {
  it("validates a format-read paragraph against the live session before delegating", async () => {
    const local = harness();
    const readFormat = vi.fn(async () => readableFormat());
    register(local.session, { readFormat });
    const read = DOCX_AGENT_HOST.readFormat;
    if (!read) throw new Error("The DOCX format-read host is unavailable.");

    await expect(read("session-1", { paragraphRef: "missing", kind: "objects" }))
      .rejects.toThrow("Paragraph missing is not present");
    expect(readFormat).not.toHaveBeenCalled();

    await expect(read("session-1", { paragraphRef: "p1", kind: "objects" }))
      .resolves.toMatchObject({ paragraph: { paragraphRef: "p1" } });
    expect(readFormat).toHaveBeenCalledExactlyOnceWith({
      paragraphRef: "p1",
      kind: "objects",
    });
  });

  it("rejects a template check whose live session is replaced before its receipt", async () => {
    const original = harness();
    const check = vi.fn(async ({ template }) => {
      unregisterDocxAgentSession("session-1");
      const reopened = harness([paragraph("p1", "Reopened working copy.")]);
      register(reopened.session, { baselineId: "reopened-baseline", sourceSha256: "f".repeat(64) });
      return retainedTemplateCheck(template);
    });
    register(original.session, { check });
    const checkFromHost = DOCX_AGENT_HOST.checkTemplate;
    if (!checkFromHost) throw new Error("The DOCX template-check host is unavailable.");

    await expect(checkFromHost("session-1", "world-v7")).rejects.toThrow(
      "The DOCX session closed or changed",
    );
    expect(check).toHaveBeenCalledExactlyOnceWith({ template: "world-v7" });
    expect(await DOCX_AGENT_HOST.readDocument()).toMatchObject({
      document: {
        baselineId: "reopened-baseline",
        sourceSha256: "f".repeat(64),
        sessionRevision: 0,
      },
      paragraphs: [{ text: "Reopened working copy." }],
    });
  });

  it.each(["paragraph", "object", "batch"] as const)(
    "refuses a cancelled direct %s format before calling the live session",
    async (kind) => {
      const local = harness();
      const mutate = vi.fn((): DocxApplyResult => ({ ok: true, changed: true, revision: 1 }));
      Object.assign(local.session, { formatParagraph: mutate, formatObject: mutate, formatBatch: mutate });
      register(local.session);
      const controller = new AbortController();
      controller.abort();
      const context = { signal: controller.signal };
      const action = kind === "paragraph"
        ? DOCX_AGENT_HOST.formatParagraph!("session-1", "p1", 0, { font: { bold: true } }, context)
        : kind === "object"
          ? DOCX_AGENT_HOST.formatObject!("session-1", "p1", 0, { kind: "cell", cell: { fill: null } }, context)
          : DOCX_AGENT_HOST.formatBatch!("session-1", 0, [{ paragraphRef: "p1", font: { bold: true } }], context);
      await expect(action).rejects.toThrow("cancelled before mutation");
      expect(mutate).not.toHaveBeenCalled();
      expect(local.session.revision()).toBe(0);
    },
  );

  it("keeps the newer registration intact when an earlier session's save finishes after reopening", async () => {
    const original = harness();
    original.edit("p1", "Saved original session.");
    let finishSave!: (result: Awaited<ReturnType<NonNullable<DocxAgentRegistration["save"]>>>) => void;
    register(original.session, { save: () => new Promise((resolve) => { finishSave = resolve; }) });
    const pending = DOCX_AGENT_HOST.saveDocument!("session-1", 1);
    unregisterDocxAgentSession("session-1");
    const reopened = harness([paragraph("p1", "Reopened working copy.")]);
    register(reopened.session, { baselineId: "reopened-baseline", sourceSha256: "f".repeat(64) });
    finishSave({
      baselineId: "saved-old-baseline", revision: 1, sourceSha256: "b".repeat(64),
      document: { sessionId: "session-1", baselineId: "saved-old-baseline", sessionRevision: 1, savedRevision: 1, dirty: false },
    });
    await expect(pending).resolves.toMatchObject({ baselineId: "saved-old-baseline", revision: 1 });
    expect((await DOCX_AGENT_HOST.readDocument()).document).toMatchObject({
      baselineId: "reopened-baseline", sourceSha256: "f".repeat(64), sessionRevision: 0, savedRevision: 0,
    });
    expect(reopened.session.listParagraphs()[0].text).toBe("Reopened working copy.");
  });

  it.each([
    ["apply_docx_format", "format", { paragraph_ref: "p1", expected_revision: 0, scope: "cell", cell: { fill: "D9EAF7" } }],
    ["apply_docx_format_batch", "format_batch", { expected_revision: 0, operations: [{ paragraph_ref: "p1", font: { bold: true } }] }],
    ["import_docx_template_styles", "import_styles", { expected_revision: 0, template: "world-selected", style_ids: ["Title"] }],
    ["replace_docx_text_range", "replace_range", { paragraph_ref: "p1", expected_revision: 0, range: { start: 0, end: 8 }, expected_text: "Original", replacement: "Revised" }],
    ["write_docx_equation", "write_equation", { paragraph_ref: "p1", expected_revision: 0, latex: "x^2", offset: 0 }],
  ] as const)("reports a successful ordinary %s against the actual edited session", async (name, operation, input) => {
    const local = harness();
    const mutate = () => {
      local.edit("p1", "Edited working copy.");
      return { ok: true as const, changed: true, revision: local.session.revision() };
    };
    const formatObject = vi.fn<NonNullable<DocxSession["formatObject"]>>(mutate);
    const formatBatch = vi.fn<NonNullable<DocxSession["formatBatch"]>>(mutate);
    const importTemplateStyles = vi.fn<NonNullable<DocxSession["importTemplateStyles"]>>(() => ({
      ...mutate(), styleIdMap: { Title: "ImportedTitle" }, themePolicy: "literal-source-fonts-and-stored-color-fallbacks",
    }));
    const writeEquation = vi.fn<NonNullable<DocxSession["writeEquation"]>>(mutate);
    const replaceParagraphRange = local.session.replaceParagraphRange;
    Object.assign(local.session, { formatObject, formatBatch, importTemplateStyles, writeEquation });
    mocks.templateSource.mockResolvedValue({ bytes: new Uint8Array([80, 75]), sourceSha256: "f".repeat(64) });
    mocks.compileDocxEquation.mockResolvedValue(compiledEquation());
    register(local.session);
    const tools = createDocxAgentTools({ runId: () => "external-edit" });
    const result = await (tools[name].execute as Exec)(input);
    expect(result).toMatchObject({ ok: true, document: { sessionRevision: 1, savedRevision: 0, dirty: true } });
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({
      operation, phase: "succeeded", origin: { kind: "external", flowId: "external-edit" },
      target: { sessionId: "session-1", sessionRevision: 1 },
    });
    expect(local.session.revision()).toBe(1);
    if (name === "apply_docx_format") {
      expect(formatObject).toHaveBeenCalledExactlyOnceWith(
        paragraph("p1", "Original paragraph.").handle, 0, { kind: "cell", cell: { fill: "D9EAF7" } },
      );
    } else if (name === "apply_docx_format_batch") {
      expect(formatBatch).toHaveBeenCalledExactlyOnceWith([
        { target: paragraph("p1", "Original paragraph.").handle, font: { bold: true } },
      ], 0);
    } else if (name === "import_docx_template_styles") {
      expect(importTemplateStyles).toHaveBeenCalledExactlyOnceWith(new Uint8Array([80, 75]), ["Title"], 0);
    } else if (name === "replace_docx_text_range") {
      expect(replaceParagraphRange).toHaveBeenCalledExactlyOnceWith({
        paragraphRef: "p1", expectedRevision: 0, modelRange: { start: 0, end: 8 },
        expectedText: "Original", text: "Revised",
      });
      expect(local.session.listParagraphs()[0].text).toBe("Revised paragraph.");
    } else {
      expect(writeEquation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        paragraphRef: "p1", expectedRevision: 0, latex: "x^2", offset: 0,
      }), compiledEquation());
    }
  });

  it("reports a failed ordinary object format without claiming the working copy changed", async () => {
    const local = harness();
    local.session.formatObject = vi.fn<NonNullable<DocxSession["formatObject"]>>(() => ({ ok: false, changed: false,
      revision: 0, code: "transaction-refused", message: "The document is open for viewing." }));
    register(local.session);
    expect(await createDocxAgentTools().apply_docx_format.execute({
      paragraph_ref: "p1", expected_revision: 0, scope: "cell", cell: { fill: "D9EAF7" },
    })).toMatchObject({ ok: false, changed: false, document: { sessionRevision: 0, dirty: false } });
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({
      operation: "format", phase: "failed", error: "The document is open for viewing.",
    });
    expect(local.session.revision()).toBe(0);
  });

  it.each([
    ["prepare_docx_fonts", "prepare_fonts", "prepareFonts"],
    ["export_docx_document", "export", "exportDocument"],
  ] as const)("records the real %s callback result and failure without changing the document", async (name, operation, callback) => {
    const local = harness();
    const prepareOrExport = vi.fn().mockResolvedValueOnce({ status: "completed", artifact: "retained-result" })
      .mockRejectedValueOnce(new Error("The retained source is unavailable."));
    register(local.session, { [callback]: prepareOrExport });
    const tools = createDocxAgentTools();
    expect(await (tools[name].execute as Exec)({ session_id: "session-1" }))
      .toEqual({ status: "completed", artifact: "retained-result" });
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({
      operation, phase: "succeeded", result: { artifact: "retained-result" },
    });
    expect(await (tools[name].execute as Exec)({ session_id: "session-1" }))
      .toMatchObject({ error: expect.stringContaining("The retained source is unavailable.") });
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({
      operation, phase: "failed", error: expect.stringContaining("The retained source is unavailable."),
    });
    expect(local.session.revision()).toBe(0);
    expect(prepareOrExport).toHaveBeenCalledTimes(2);
  });

  it("resolves the complete batch before any edit and checkpoints one actual task transaction", async () => {
    const local = harness([paragraph("p1", "One"), paragraph("p2", "Two")]);
    const checkpoint = vi.fn(async () => {});
    local.session.formatBatch = vi.fn((operations: readonly DocxFormatBatchOperation[], expectedRevision: number): DocxApplyResult => {
      expect(operations.map(item => item.target.ref)).toEqual(["p1", "p2"]);
      expect(expectedRevision).toBe(0);
      local.edit("p1", "One");
      return { ok: true, changed: true, revision: 1 };
    });
    register(local.session, { onTaskOperation: checkpoint });
    await expect(DOCX_AGENT_HOST.formatBatch?.("session-1", 0, [
      { paragraphRef: "p1", font: { bold: true } }, { paragraphRef: "missing", font: { italic: true } },
    ])).rejects.toThrow("not present");
    expect(local.session.formatBatch).not.toHaveBeenCalled();
    expect(local.session.revision()).toBe(0);
    expect(await runTaskDocxOperation({ projectId: "app-project", workbenchProjectId: "paper-project", operationId: "batch-one" },
      "session-1", "format_batch", { expectedRevision: 0, operations: [
        { paragraphRef: "p1", range: { start: 0, end: 2 }, font: { bold: true } },
        { paragraphRef: "p2", objectFormat: { kind: "frame", frame: null } },
      ] })).toMatchObject({ operation: "format_batch", ok: true, document: { sessionRevision: 1 }, checkpoint: { status: "recorded" } });
    expect(checkpoint).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operationId: "batch-one" }));
  });

  it("imports only retained selected-template bytes and refuses cancellation after source reading", async () => {
    const local = harness();
    const bytes = new Uint8Array([80, 75]);
    const checkpoint = vi.fn(async () => {});
    mocks.templateSource.mockResolvedValue({ bytes, sourceSha256: "f".repeat(64), worldVersionId: "world-selected" });
    local.session.importTemplateStyles = vi.fn<NonNullable<DocxSession["importTemplateStyles"]>>((_bytes, _ids, revision) => {
      local.edit("p1", "Original paragraph.");
      return { ok: true, changed: true, revision: revision + 1, styleIdMap: { Title: "TitlePasted" }, themePolicy: "literal-source-fonts-and-stored-color-fallbacks" };
    });
    register(local.session, { onTaskOperation: checkpoint });
    const result = await runTaskDocxOperation({ projectId: "app-project", workbenchProjectId: "paper-project", operationId: "styles-one" },
      "session-1", "import_styles", { expectedRevision: 0, template: "world-selected", styleIds: ["Title"] });
    expect(result).toMatchObject({ operation: "import_styles", ok: true, result: {
      template: "world-selected", templateSourceSha256: "f".repeat(64), styleIdMap: { Title: "TitlePasted" },
    }, checkpoint: { status: "recorded" } });
    expect(local.session.importTemplateStyles).toHaveBeenCalledExactlyOnceWith(bytes, ["Title"], 0);
    const controller = new AbortController();
    mocks.templateSource.mockImplementationOnce(async () => { controller.abort(); return { bytes, sourceSha256: "f".repeat(64) }; });
    await expect(DOCX_AGENT_HOST.importTemplateStyles?.("session-1", "world-selected", ["Title"], 1, { signal: controller.signal })).rejects.toThrow("cancelled");
    expect(local.session.importTemplateStyles).toHaveBeenCalledTimes(1);

    const reopened = harness();
    mocks.templateSource.mockImplementationOnce(async () => {
      unregisterDocxAgentSession("session-1");
      register(reopened.session);
      return { bytes, sourceSha256: "e".repeat(64) };
    });
    await expect(DOCX_AGENT_HOST.importTemplateStyles?.(
      "session-1", "world-selected", ["Title"], 0,
    )).rejects.toThrow("closed or changed");
    expect(local.session.importTemplateStyles).toHaveBeenCalledOnce();
  });

  it("refuses an old task generation after template loading and preserves a committed edit receipt", async () => {
    const local = harness();
    const bytes = new Uint8Array([80, 75]);
    let generation = 1;
    const beforeCommit = vi.fn(async () => {
      if (generation !== 1) throw new Error("This DOCX task execution is no longer active.");
    });
    const checkpoint = vi.fn(async () => { generation = 2; });
    local.session.importTemplateStyles = vi.fn<NonNullable<DocxSession["importTemplateStyles"]>>((_bytes, _ids, revision) => {
      local.edit("p1", "Committed by generation 1");
      return { ok: true, changed: true, revision: revision + 1, styleIdMap: {}, themePolicy: "literal-source-fonts-and-stored-color-fallbacks" };
    });
    register(local.session, { onTaskOperation: checkpoint });
    const scope = { projectId: "app-project", workbenchProjectId: "paper-project", operationId: "old-generation", beforeCommit };
    mocks.templateSource.mockImplementationOnce(async () => {
      generation = 2;
      return { bytes, sourceSha256: "f".repeat(64) };
    });
    await expect(runTaskDocxOperation(scope, "session-1", "import_styles", {
      expectedRevision: 0, template: "world-selected", styleIds: ["Title"],
    })).rejects.toThrow("no longer active");
    expect(local.session.importTemplateStyles).not.toHaveBeenCalled();
    expect(checkpoint).not.toHaveBeenCalled();
    expect(local.session.revision()).toBe(0);

    generation = 1;
    mocks.templateSource.mockResolvedValue({ bytes, sourceSha256: "f".repeat(64) });
    await expect(runTaskDocxOperation(scope, "session-1", "import_styles", {
      expectedRevision: 0, template: "world-selected", styleIds: ["Title"],
    })).resolves.toMatchObject({ ok: true, document: { sessionRevision: 1 }, checkpoint: { status: "recorded" } });
    expect(generation).toBe(2);
    expect(local.session.importTemplateStyles).toHaveBeenCalledOnce();
    expect(checkpoint).toHaveBeenCalledOnce();
  });

  it("uses the paragraph handle for object formats and checkpoints the real task result", async () => {
    const local = harness();
    local.session.formatObject = vi.fn((handle, expectedRevision, format): DocxApplyResult => {
      expect(handle.ref).toBe("p1");
      expect(expectedRevision).toBe(local.session.revision());
      expect(format).toEqual({ kind: "cell", cell: { fill: "D9EAF7" } });
      local.edit("p1", "Original paragraph.");
      return { ok: true, revision: local.session.revision(), changed: true };
    });
    const checkpoint = vi.fn(async () => {});
    register(local.session, { onTaskOperation: checkpoint });
    const format = { kind: "cell" as const, cell: { fill: "D9EAF7" } };
    expect(await DOCX_AGENT_HOST.formatObject?.(undefined, "p1", 0, format)).toMatchObject({
      ok: true, document: { sessionRevision: 1, dirty: true },
    });
    expect(await runTaskDocxOperation({
      projectId: "app-project", workbenchProjectId: "paper-project", operationId: "cell-operation",
    }, "session-1", "format", { paragraphRef: "p1", expectedRevision: 1, objectFormat: format })).toMatchObject({
      operation: "format", ok: true, document: { sessionRevision: 2 }, checkpoint: { status: "recorded" },
    });
    expect(checkpoint).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "cell-operation", result: expect.objectContaining({ operation: "format", ok: true }),
    }));
  });

  it("reads scoped format, applies one revisioned format transaction and preserves the actual session state", async () => {
    const local = harness();
    const readFormat = vi.fn(async (_query: DocxFormatReadQuery) =>
      readableFormat(local.session.revision(), local.session.revision() !== 0));
    const formatParagraph = vi.fn((handle, expectedRevision, format): DocxApplyResult => {
      if (expectedRevision !== local.session.revision()) {
        return { ok: false, code: "stale-target", message: "stale",
          revision: local.session.revision(), changed: false };
      }
      expect(handle).toEqual(paragraph("p1", "Original paragraph.").handle);
      expect(format).toEqual({
        font: { name: "Arial", size: 12 },
        paragraph: { alignment: "Centered", spaceAfter: 6 },
      });
      local.edit("p1", "Original paragraph.");
      return { ok: true, revision: 1, changed: true };
    });
    local.session.formatParagraph = formatParagraph;
    register(local.session, { readFormat });
    const confirm = vi.fn(async () => true);
    const mutationAllowed = vi.fn(() => true);
    const tools = createDocxAgentTools({ confirm, mutationAllowed });

    expect(await (tools.read_docx_format.execute as Exec)({
      query: { paragraph_ref: "p1", kind: "objects", limit: 10 },
    })).toMatchObject({ paragraph: { paragraphRef: "p1" }, nextOffset: null });
    expect(await (tools.apply_docx_format.execute as Exec)({
      paragraph_ref: "p1",
      expected_revision: 0,
      font: { name: "Arial", size: 12 },
      paragraph: { alignment: "Centered", spaceAfter: 6 },
    })).toMatchObject({
      ok: true,
      changed: true,
      revision: 1,
      document: { sessionRevision: 1, savedRevision: 0, dirty: true },
    });
    expect(formatParagraph).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      tool: "apply_docx_format",
      docxTarget: expect.objectContaining({
        projectId: "app-project", sessionId: "session-1", filename: "paper.docx", paragraphRef: "p1", revision: 0,
      }),
    }));
    expect(mutationAllowed).toHaveBeenCalledTimes(3);
  });

  it("rejects blank runtime attribution before invoking a formatting mutation", async () => {
    const local = harness();
    const formatParagraph = vi.fn((): DocxApplyResult => ({
      ok: true, changed: true, revision: 1,
    }));
    local.session.formatParagraph = formatParagraph;
    register(local.session);

    expect(await createDocxAgentTools({
      attribution: { taskId: "task-1", memberId: " " },
    }).apply_docx_format.execute({
      paragraph_ref: "p1", expected_revision: 0, font: { bold: true },
    })).toEqual({ error: "Error: DOCX Agent attribution must use non-empty runtime IDs." });
    expect(formatParagraph).not.toHaveBeenCalled();
    expect(local.session.revision()).toBe(0);
  });

  it("honors decline and cancellation before changing the live session", async () => {
    const local = harness();
    const readFormat = vi.fn(async () => readableFormat());
    const formatParagraph = vi.fn(() => ({ ok: true as const, revision: 1, changed: true }));
    local.session.formatParagraph = formatParagraph;
    register(local.session, { readFormat });

    expect(await (createDocxAgentTools({ confirm: async () => false })
      .apply_docx_format.execute as Exec)({
      paragraph_ref: "p1", expected_revision: 0, font: { bold: true },
    })).toMatchObject({ declined: true });
    expect(formatParagraph).not.toHaveBeenCalled();

    const controller = new AbortController();
    controller.abort();
    expect(await (createDocxAgentTools({ signal: controller.signal })
      .apply_docx_format.execute as Exec)({
      paragraph_ref: "p1", expected_revision: 0, font: { bold: true },
    })).toEqual({
      error: "The external request was cancelled before mutation.",
    });
    expect(formatParagraph).not.toHaveBeenCalled();
  });

  it("passes the explicit world version and expected save revision to session callbacks", async () => {
    const local = harness();
    const save = vi.fn(async ({ expectedRevision }) => ({
      baselineId: "baseline-2", revision: expectedRevision, sourceSha256: "c".repeat(64),
      document: { sessionId: "session-1", baselineId: "baseline-2",
        sessionRevision: expectedRevision, savedRevision: expectedRevision, dirty: false },
    }));
    const check = vi.fn(async ({ template }) => retainedTemplateCheck(
      template,
      { baseline_id: "baseline-2", source_sha256: "c".repeat(64) },
    ));
    register(local.session, { save, check });
    const controller = new AbortController();
    const tools = createDocxAgentTools({ signal: controller.signal });

    expect(await (tools.save_docx_document.execute as Exec)({ expected_revision: 0 }))
      .toMatchObject({ baselineId: "baseline-2", revision: 0 });
    expect(await (tools.check_docx_template.execute as Exec)({
      template: "world-v7",
    })).toMatchObject({
      template: "world-v7",
      check: { check_id: "check-7" },
    });
    expect(save).toHaveBeenCalledWith({ expectedRevision: 0, signal: controller.signal });
    expect(check).toHaveBeenCalledWith({ template: "world-v7", signal: controller.signal });

    expect(await (tools.check_docx_template.execute as Exec)({ template: " " })).toEqual({
      error: "template must be an explicit world version ID.",
    });
    expect(check).toHaveBeenCalledOnce();
  });

  it.each(["ordinary", "task"] as const)(
    "refuses %s template checking while the working copy has unsaved edits",
    async (route) => {
      const local = harness();
      const check = vi.fn(async ({ template }) => retainedTemplateCheck(template));
      local.edit("p1", "Unsaved paragraph.");
      register(local.session, { check });
      const scope = {
        projectId: "app-project",
        workbenchProjectId: "paper-project",
        operationId: "dirty-check",
      };

      if (route === "ordinary") {
        expect(await createDocxAgentTools().check_docx_template.execute({ template: "world-v7" }))
          .toEqual({ error: "Error: Save the current DOCX working copy before checking it." });
      } else {
        await expect(runTaskDocxOperation(
          scope, "session-1", "check", { template: "world-v7" },
        )).rejects.toThrow("Save the current DOCX working copy before checking it.");
      }
      expect(check).not.toHaveBeenCalled();
    },
  );

  it.each(["ordinary", "task"] as const)(
    "refuses %s template check receipts for another requested baseline, world or source",
    async (route) => {
      const local = harness();
      let response = retainedTemplateCheck();
      const check = vi.fn(async () => response);
      register(local.session, { check });
      const scope = {
        projectId: "app-project",
        workbenchProjectId: "paper-project",
        operationId: "mismatched-check",
      };
      const scenarios = [
        { response: retainedTemplateCheck("world-old"), message: "requested saved baseline" },
        {
          response: retainedTemplateCheck("world-v7", { baseline_id: "baseline-old" }),
          message: "requested saved baseline",
        },
        {
          response: retainedTemplateCheck("world-v7", { world_version_id: "world-old" }),
          message: "requested saved baseline",
        },
        {
          response: retainedTemplateCheck("world-v7", { source_sha256: "b".repeat(64) }),
          message: "requested saved baseline",
        },
        {
          response: retainedTemplateCheck("world-v7", { validity: "STALE" }),
          message: "requested saved baseline",
        },
      ];

      for (const scenario of scenarios) {
        response = scenario.response;
        if (route === "ordinary") {
          expect(await createDocxAgentTools().check_docx_template.execute({ template: "world-v7" }))
            .toEqual({ error: expect.stringContaining(scenario.message) });
        } else {
          await expect(runTaskDocxOperation(
            scope, "session-1", "check", { template: "world-v7" },
          )).rejects.toThrow(scenario.message);
        }
      }
      expect(check).toHaveBeenCalledTimes(scenarios.length);
    },
  );

  it("refuses a save receipt from another working copy without replacing the registered baseline", async () => {
    const local = harness();
    local.edit("p1", "Unsaved revision.");
    const save: NonNullable<DocxAgentRegistration["save"]> = async ({ expectedRevision }) => ({
      baselineId: "baseline-other",
      revision: expectedRevision,
      sourceSha256: "f".repeat(64),
      document: {
        sessionId: "another-session",
        baselineId: "baseline-other",
        sessionRevision: expectedRevision,
        savedRevision: expectedRevision,
        dirty: false,
      },
    });
    register(local.session, { save });

    expect(await createDocxAgentTools().save_docx_document.execute({ expected_revision: 1 }))
      .toEqual({ error: "Error: The DOCX save receipt does not describe the registered working copy." });
    expect(await DOCX_AGENT_HOST.listDocuments()).toMatchObject([{
      sessionId: "session-1",
      baselineId: "baseline-1",
      sourceSha256: "a".repeat(64),
      sessionRevision: 1,
      savedRevision: 0,
      dirty: true,
    }]);
  });

  it.each(["ordinary", "task"] as const)(
    "refuses a stale %s save before invoking the native save callback",
    async (route) => {
      const local = harness();
      local.edit("p1", "Newer working copy.");
      const save = vi.fn(async () => {
        throw new Error("save callback must not run");
      });
      register(local.session, { save });
      const scope = {
        projectId: "app-project",
        workbenchProjectId: "paper-project",
        operationId: "stale-save-start",
      };

      if (route === "ordinary") {
        expect(await createDocxAgentTools().save_docx_document.execute({ expected_revision: 0 }))
          .toEqual({ error: "Error: DOCX save revision changed: expected 0, current 1." });
      } else {
        await expect(runTaskDocxOperation(
          scope, "session-1", "save", { expectedRevision: 0 },
        )).rejects.toThrow("DOCX save revision changed: expected 0, current 1");
      }
      expect(save).not.toHaveBeenCalled();
      expect(local.session.revision()).toBe(1);
    },
  );

  it.each(["ordinary", "task"] as const)(
    "preserves %s save receipts for an older fixed revision",
    async (route) => {
      const local = harness();
      local.edit("p1", "Revision one.");
      const save = vi.fn(async () => ({
        baselineId: "baseline-old",
        revision: 0,
        sourceSha256: "b".repeat(64),
        document: {
          sessionId: "session-1",
          baselineId: "baseline-old",
          sessionRevision: 1,
          savedRevision: 0,
          dirty: true,
        },
      }));
      const checkpoint = vi.fn(async () => {});
      register(local.session, { save, onTaskOperation: checkpoint });
      const scope = {
        projectId: "app-project",
        workbenchProjectId: "paper-project",
        operationId: "stale-save",
      };

      if (route === "ordinary") {
        expect(await createDocxAgentTools().save_docx_document.execute({ expected_revision: 1 }))
          .toMatchObject({
            ok: false,
            expectedRevision: 1,
            baselineId: "baseline-old",
            revision: 0,
            sourceSha256: "b".repeat(64),
            message: expect.stringContaining("committed revision 0, not the requested revision 1"),
            document: { sessionRevision: 1, savedRevision: 0, dirty: true },
          });
      } else {
        await expect(runTaskDocxOperation(
          scope, "session-1", "save", { expectedRevision: 1 },
        )).resolves.toMatchObject({
          operation: "save",
          ok: false,
          message: expect.stringContaining("committed revision 0, not the requested revision 1"),
          document: {
            baselineId: "baseline-old",
            sourceSha256: "b".repeat(64),
            sessionRevision: 1,
            savedRevision: 0,
          },
          result: {
            ok: false,
            expectedRevision: 1,
            baselineId: "baseline-old",
            revision: 0,
          },
        });
        expect(checkpoint).not.toHaveBeenCalled();
      }
      await expect(DOCX_AGENT_HOST.listDocuments()).resolves.toMatchObject([
        {
          baselineId: "baseline-old",
          sourceSha256: "b".repeat(64),
          sessionRevision: 1,
          savedRevision: 0,
          dirty: true,
        },
      ]);
    },
  );

  it("updates the registered baseline from an actual save without losing edits made during it", async () => {
    const local = harness();
    local.edit("p1", "Revision one.");
    const save = vi.fn(async ({ expectedRevision }) => {
      local.edit("p1", "Revision two while saving.");
      return {
        baselineId: "baseline-2",
        revision: expectedRevision,
        sourceSha256: "c".repeat(64),
        document: {
          sessionId: "session-1",
          baselineId: "baseline-2",
          sessionRevision: 2,
          savedRevision: expectedRevision,
          dirty: true,
        },
      };
    });
    register(local.session, { save });

    expect(await createDocxAgentTools().save_docx_document.execute({ expected_revision: 1 }))
      .toMatchObject({
        baselineId: "baseline-2",
        revision: 1,
        document: { sessionRevision: 2, savedRevision: 1, dirty: true },
      });
    expect(await DOCX_AGENT_HOST.readDocument()).toMatchObject({
      document: {
        baselineId: "baseline-2",
        sourceSha256: "c".repeat(64),
        sessionRevision: 2,
        savedRevision: 1,
        dirty: true,
      },
    });
  });

  it("links only clean saves to a review read and scopes the session id by route", async () => {
    const local = harness();
    let saveAttempts = 0;
    const save = vi.fn<NonNullable<DocxAgentRegistration["save"]>>(async ({ expectedRevision }) => {
      saveAttempts += 1;
      if (saveAttempts === 1) throw new Error("DOCX save rejected");
      if (saveAttempts === 4) local.edit("p1", "Revision two while saving.");
      if (saveAttempts === 5) {
        const baselineId = "baseline-6";
        return {
          baselineId,
          revision: 1,
          sourceSha256: "c".repeat(64),
          document: {
            sessionId: "session-1",
            baselineId,
            sessionRevision: 2,
            savedRevision: 1,
            dirty: true,
          },
        };
      }
      const baselineId = `baseline-${saveAttempts + 1}`;
      return {
        baselineId,
        revision: expectedRevision,
        sourceSha256: "c".repeat(64),
        document: {
          sessionId: "session-1",
          baselineId,
          sessionRevision: local.session.revision(),
          savedRevision: expectedRevision,
          dirty: local.session.revision() !== expectedRevision,
        },
      };
    });
    const readFormat = vi.fn(async () => readableFormat());
    register(local.session, { save, readFormat });
    const tools = createDocxAgentTools();

    expect(await tools.save_docx_document.execute({ expected_revision: 0 }))
      .toEqual({ error: "Error: DOCX save rejected" });

    const saved = await tools.save_docx_document.execute({ expected_revision: 0 }) as {
      reviewRead?: {
        tool: string;
        arguments: { session_id?: string; query: { kind: "review"; expected_revision: number } };
      };
    };
    expect(saved.reviewRead).toEqual({
      tool: "read_docx_format",
      arguments: {
        session_id: "session-1",
        query: { kind: "review", expected_revision: 0 },
      },
    });
    if (!saved.reviewRead) throw new Error("The ordinary save did not return a review read.");
    expect(await tools.read_docx_format.execute(saved.reviewRead.arguments)).toMatchObject({ revision: 0 });

    const task = await runTaskDocxOperation({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
    }, "session-1", "save", { expectedRevision: 0 });
    expect(task.result.reviewRead).toEqual({
      tool: "read_docx_format",
      arguments: { query: { kind: "review", expected_revision: 0 } },
    });
    if (!task.result.reviewRead) throw new Error("The task save did not return a review read.");
    expect(await tools.read_docx_format.execute(task.result.reviewRead.arguments)).toMatchObject({ revision: 0 });

    local.edit("p1", "Revision one.");
    expect(await tools.save_docx_document.execute({ expected_revision: 1 }))
      .not.toHaveProperty("reviewRead");

    const mismatch = await runTaskDocxOperation({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
    }, "session-1", "save", { expectedRevision: 2 });
    expect(mismatch).toMatchObject({
      operation: "save",
      ok: false,
      result: { revision: 1, expectedRevision: 2 },
    });
    expect(mismatch.result).not.toHaveProperty("reviewRead");
    expect(readFormat).toHaveBeenNthCalledWith(1, { kind: "review", expectedRevision: 0 });
    expect(readFormat).toHaveBeenNthCalledWith(2, { kind: "review", expectedRevision: 0 });
    expect(save).toHaveBeenCalledTimes(5);
  });

  it("passes the exact save-start identity only for a tracked task save", async () => {
    const local = harness();
    local.edit("p1", "Revision one.");
    const checkpoint = vi.fn(async () => { throw new Error("checkpoint must not run after native save"); });
    const save = vi.fn(async ({ expectedRevision, operation }) => {
      if (operation) {
        expect(operation).toEqual({
          operationId: "tracked-save",
          document: {
            sessionId: "session-1",
            appProjectId: "app-project",
            workbenchProjectId: "paper-project",
            baselineId: "baseline-1",
            sourceSha256: "a".repeat(64),
            sessionRevision: 1,
            savedRevision: 0,
          },
        });
      }
      local.edit("p1", "Revision two while saving.");
      return {
        baselineId: `baseline-${expectedRevision + 1}`,
        revision: expectedRevision,
        sourceSha256: (expectedRevision === 1 ? "c" : "d").repeat(64),
        document: {
          sessionId: "session-1",
          baselineId: `baseline-${expectedRevision + 1}`,
          sessionRevision: local.session.revision(),
          savedRevision: expectedRevision,
          dirty: true,
        },
      };
    });
    register(local.session, { save, onTaskOperation: checkpoint });

    await expect(runTaskDocxOperation({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
      operationId: "tracked-save",
    }, "session-1", "save", { expectedRevision: 1 })).resolves.toMatchObject({
      operation: "save",
      ok: true,
      document: {
        baselineId: "baseline-2",
        sourceSha256: "c".repeat(64),
        sessionRevision: 2,
        savedRevision: 1,
      },
    });
    expect(save).toHaveBeenCalledOnce();
    expect(checkpoint).not.toHaveBeenCalled();

    await expect(runTaskDocxOperation({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
    }, "session-1", "save", { expectedRevision: 2 })).resolves.toMatchObject({
      operation: "save",
      ok: true,
      document: { baselineId: "baseline-3", sessionRevision: 3, savedRevision: 2 },
    });
    expect(save).toHaveBeenNthCalledWith(2, { expectedRevision: 2 });
  });

  it("reads a committed task save's new baseline and source through its original task scope", async () => {
    const local = harness();
    local.edit("p1", "Saved revision one.");
    const save = vi.fn<NonNullable<DocxAgentRegistration["save"]>>(async ({ expectedRevision }) => ({
      baselineId: "baseline-2",
      revision: expectedRevision,
      sourceSha256: "c".repeat(64),
      document: {
        sessionId: "session-1",
        baselineId: "baseline-2",
        sessionRevision: expectedRevision,
        savedRevision: expectedRevision,
        dirty: false,
      },
    }));
    register(local.session, { save });
    const scope = { projectId: "app-project", workbenchProjectId: "paper-project" };
    useFilesStore.setState({ projectId: "another-ui-project" });

    await expect(runTaskDocxOperation(
      { ...scope, operationId: "save-then-read" },
      "session-1",
      "save",
      { expectedRevision: 1 },
    )).resolves.toMatchObject({
      operation: "save",
      ok: true,
      document: {
        appProjectId: "app-project",
        workbenchProjectId: "paper-project",
        baselineId: "baseline-2",
        sourceSha256: "c".repeat(64),
        sessionRevision: 1,
        savedRevision: 1,
      },
    });

    const page = readTaskDocxDocumentPage(scope, "session-1", {});
    expect(page).toMatchObject({
      document: {
        appProjectId: "app-project",
        workbenchProjectId: "paper-project",
        baselineId: "baseline-2",
        sourceSha256: "c".repeat(64),
        sessionRevision: 1,
        savedRevision: 1,
        dirty: false,
      },
      paragraphs: [{ paragraphRef: "p1", text: "Saved revision one." }],
    });
  });

  it("keeps a pending task format read on its own snapshot across a same-revision save", async () => {
    const local = harness();
    local.edit("p1", "Revision one.");
    let finishRead!: (result: Awaited<ReturnType<NonNullable<DocxAgentRegistration["readFormat"]>>>) => void;
    const readFormat = vi.fn<NonNullable<DocxAgentRegistration["readFormat"]>>(
      () => new Promise((resolve) => { finishRead = resolve; }),
    );
    const save = vi.fn<NonNullable<DocxAgentRegistration["save"]>>(async ({ expectedRevision }) => ({
      baselineId: "baseline-2",
      revision: expectedRevision,
      sourceSha256: "c".repeat(64),
      document: {
        sessionId: "session-1",
        baselineId: "baseline-2",
        sessionRevision: expectedRevision,
        savedRevision: expectedRevision,
        dirty: false,
      },
    }));
    register(local.session, { readFormat, save });
    const scope = { projectId: "app-project", workbenchProjectId: "paper-project" };
    const recorded = readableFormat(1, true);
    const snapshot = {
      ...recorded,
      paragraph: { ...recorded.paragraph, text: "Revision one." },
    };
    const pendingRead = runTaskDocxOperation(scope, "session-1", "read_format", {
      query: { paragraphRef: "p1", kind: "paragraphs" },
    });
    expect(readFormat).toHaveBeenCalledExactlyOnceWith({
      paragraphRef: "p1",
      kind: "paragraphs",
    });

    const saveDocument = DOCX_AGENT_HOST.saveDocument;
    if (!saveDocument) throw new Error("The DOCX save host is unavailable.");
    expect(await saveDocument("session-1", 1)).toMatchObject({
      baselineId: "baseline-2",
      revision: 1,
      sourceSha256: "c".repeat(64),
    });

    finishRead(snapshot);
    await expect(pendingRead).resolves.toMatchObject({
      operation: "read_format",
      ok: true,
      document: {
        sessionId: "session-1",
        appProjectId: "app-project",
        workbenchProjectId: "paper-project",
        baselineId: "baseline-1",
        sourceSha256: "a".repeat(64),
        sessionRevision: 1,
        savedRevision: 0,
      },
      result: {
        document: {
          baselineId: "baseline-1",
          sessionRevision: 1,
          savedRevision: 0,
          dirty: true,
        },
        sourceSha256: "b".repeat(64),
        revision: 1,
      },
    });
    expect((await DOCX_AGENT_HOST.readDocument()).document).toMatchObject({
      baselineId: "baseline-2",
      sourceSha256: "c".repeat(64),
      sessionRevision: 1,
      savedRevision: 1,
      dirty: false,
    });
  });

  it("reports unavailable callbacks instead of rebinding or adding a default", async () => {
    const local = harness();
    register(local.session);
    const tools = createDocxAgentTools();
    for (const [run, error] of [
      [() => (tools.read_docx_format.execute as Exec)({}),
        "Live DOCX formatting reads are unavailable for this working copy."],
      [() => (tools.save_docx_document.execute as Exec)({ expected_revision: 0 }),
        "Live DOCX saving is unavailable for this working copy."],
      [() => (tools.check_docx_template.execute as Exec)({ template: "world-v7" }),
        "Explicit DOCX template checking is unavailable for this working copy."],
    ] as const) expect(await run()).toEqual({ unavailable: true, error });
  });

  it("reports unavailable image pixels and refuses a result from another object", async () => {
    const unavailable = harness();
    register(unavailable.session);
    const readImageFromHost = DOCX_AGENT_HOST.readImage;
    if (!readImageFromHost) throw new Error("DOCX image host is unavailable.");
    await expect(readImageFromHost("session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 0,
    })).rejects.toThrow("Live DOCX image reading is unavailable");

    unregisterDocxAgentSession("session-1");
    const mismatched = harness();
    register({
      ...mismatched.session,
      readImage: vi.fn(() => ({
        revision: 0,
        objectRef: "drawing-other",
        part: "word/document.xml",
        relationshipId: "rId7",
        mediaPart: "word/media/image1.png",
        mimeType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
      })),
    });
    await expect(readImageFromHost("session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 0,
    })).rejects.toThrow("changed while its embedded pixels were being read");
  });

  it("binds DOCX image pixels to the current project, session and object revision", async () => {
    const local = harness();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const readImage = vi.fn((input: {
      paragraphRef: string;
      objectRef: string;
      expectedRevision: number;
    }) => ({
      revision: input.expectedRevision,
      objectRef: input.objectRef,
      part: "word/document.xml",
      relationshipId: "rId7",
      mediaPart: "word/media/image1.png",
      mimeType: "image/png",
      bytes,
    }));
    register({ ...local.session, readImage });
    const readImageFromHost = DOCX_AGENT_HOST.readImage;
    if (!readImageFromHost) throw new Error("DOCX image host is unavailable.");
    await expect(readImageFromHost("session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 0,
    })).resolves.toMatchObject({
      revision: 0,
      objectRef: "drawing-1",
      imageSha256: createHash("sha256").update(bytes).digest("hex"),
      sourceSha256: "a".repeat(64),
      document: {
        sessionId: "session-1",
        sessionRevision: 0,
        sourceSha256: "a".repeat(64),
      },
    });
    await expect(readTaskDocxImage({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
    }, "session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 0,
    })).resolves.toMatchObject({ mediaPart: "word/media/image1.png" });
    await expect(readImageFromHost("session-1", {
      paragraphRef: "missing",
      objectRef: "drawing-1",
      expectedRevision: 0,
    })).rejects.toThrow("not present");
    await expect(readImageFromHost("session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 2,
    })).rejects.toThrow("revision changed");
    expect(() => readTaskDocxImage({
      projectId: "app-project",
      workbenchProjectId: "another-paper",
    }, "session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 0,
    })).toThrow("unavailable or ambiguous");
    const hashing = readImageFromHost("session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 0,
    });
    local.edit("p1", "Edited while hashing.");
    await expect(hashing).rejects.toThrow("changed while its pixels were being hashed");
    const sourceChange = readImageFromHost("session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 1,
    });
    updateDocxAgentSession("session-1", {
      baselineId: "baseline-2",
      sourceSha256: "d".repeat(64),
    });
    await expect(sourceChange).rejects.toThrow("changed while its pixels were being hashed");
    useFilesStore.setState({ projectId: "other-project" });
    await expect(readImageFromHost("session-1", {
      paragraphRef: "p1",
      objectRef: "drawing-1",
      expectedRevision: 0,
    })).rejects.toThrow("not bound");
  });

  it("refuses unavailable direct navigation, formatting and file callbacks", async () => {
    const local = harness();
    register(local.session);
    await expect(revealDocxWorkspaceTarget({
      projectId: "app-project",
      sessionId: "session-1",
      sessionRevision: 0,
      paragraphRef: "p1",
    })).rejects.toThrow("Word navigation is unavailable");
    await expect(DOCX_AGENT_HOST.revealWorkingCopy?.({
      sessionId: "session-1",
      expectedRevision: 0,
      paragraphRef: "p1",
    })).rejects.toThrow("Word navigation is unavailable");
    await expect(DOCX_AGENT_HOST.prepareFonts?.("session-1"))
      .rejects.toThrow("font preparation is unavailable");
    await expect(DOCX_AGENT_HOST.exportDocument?.("session-1"))
      .rejects.toThrow("export is unavailable");
    await expect(DOCX_AGENT_HOST.formatParagraph?.(
      "session-1", "p1", 0, { font: { bold: true } },
    )).rejects.toThrow("Live DOCX formatting is unavailable");
    await expect(DOCX_AGENT_HOST.formatObject?.(
      "session-1", "p1", 0, { kind: "cell", cell: { fill: null } },
    )).rejects.toThrow("object formatting is unavailable");
    await expect(DOCX_AGENT_HOST.formatBatch?.(
      "session-1", 0, [{ paragraphRef: "p1", font: { bold: true } }],
    )).rejects.toThrow("Atomic DOCX formatting is unavailable");
    await expect(DOCX_AGENT_HOST.importTemplateStyles?.(
      "session-1", "world-1", ["Title"], 0,
    )).rejects.toThrow("template style import is unavailable");
    await expect(DOCX_AGENT_HOST.saveDocument?.("session-1", 0))
      .rejects.toThrow("Live DOCX saving is unavailable");
    await expect(DOCX_AGENT_HOST.checkTemplate?.("session-1", "world-1"))
      .rejects.toThrow("template checking is unavailable");
  });

  it("navigates to a paragraph by its captured id and refuses a removed paragraph", async () => {
    const local = harness();
    const reveal = vi.fn();
    register(local.session, { reveal });
    await revealDocxWorkspaceTarget({
      projectId: "app-project",
      sessionId: "session-1",
      sessionRevision: 0,
      paraId: "p1",
    });
    expect(reveal).toHaveBeenCalledExactlyOnceWith({
      paragraphRef: undefined,
      paraId: "p1",
      expectedRevision: 0,
    });
    await expect(revealDocxWorkspaceTarget({
      projectId: "app-project",
      sessionId: "session-1",
      sessionRevision: 0,
      paragraphRef: "missing",
    })).rejects.toThrow("paragraph is no longer present");
  });

  it("cancels direct writes and checks before starting their work", async () => {
    const local = harness();
    const importTemplateStyles = vi.fn();
    const save = vi.fn();
    const check = vi.fn();
    Object.assign(local.session, { importTemplateStyles });
    register(local.session, { save, check });
    mocks.templateSource.mockClear();
    const controller = new AbortController();
    controller.abort();
    const context = { signal: controller.signal };
    await expect(DOCX_AGENT_HOST.replaceTextRange?.({
      sessionId: "session-1",
      paragraphRef: "p1",
      expectedRevision: 0,
      range: { start: 0, end: 1 },
      expectedText: "O",
      replacement: "N",
    }, context)).rejects.toThrow("cancelled before mutation");
    await expect(DOCX_AGENT_HOST.importTemplateStyles?.(
      "session-1", "world-1", ["Title"], 0, context,
    )).rejects.toThrow("cancelled before mutation");
    await expect(DOCX_AGENT_HOST.saveDocument?.("session-1", 0, context))
      .rejects.toThrow("cancelled before it started");
    await expect(DOCX_AGENT_HOST.checkTemplate?.("session-1", "world-1", context))
      .rejects.toThrow("cancelled before it started");
    expect(local.session.replaceParagraphRange).not.toHaveBeenCalled();
    expect(importTemplateStyles).not.toHaveBeenCalled();
    expect(mocks.templateSource).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
  });

  it("publishes suggestion phases and applies the accepted proposal callback", async () => {
    const local = harness();
    const phases: string[] = [];
    const onApplied = vi.fn();
    const onSuggestion: DocxAgentRegistration["onSuggestion"] = ({ proposed, phase }) => {
      phases.push(`${phase}:${proposed}`);
    };
    register(local.session, { onSuggestion, onApplied });
    mocks.runInlineCompletion.mockImplementationOnce(async ({ onToken }) => {
      onToken?.("Partial");
      return "Final";
    });
    const suggestion = await tool("suggest_docx_change")({
      paragraph_ref: "p1",
      instruction: "Revise.",
    }) as { target: { targetId: string }; proposed: string };
    expect(phases).toEqual([
      "streaming:",
      "streaming:Partial",
      "reviewing:Final",
    ]);
    expect(suggestion.proposed).toBe("Final");
    await tool("apply_docx_suggestion")({
      target_id: suggestion.target.targetId,
      expected_revision: 0,
      text: suggestion.proposed,
    });
    expect(onApplied).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ original: "Original paragraph.", revision: 0 }),
      "Final",
    );

    mocks.runInlineCompletion.mockRejectedValueOnce(new Error("model failed"));
    await expect(tool("suggest_docx_change")({
      paragraph_ref: "p1",
      instruction: "Revise again.",
    })).resolves.toEqual({ error: "Error: model failed" });
    expect(phases.slice(-2)).toEqual(["streaming:", "withdrawn:"]);
  });

  it("rejects replacement, formatting and task work for a missing paragraph", async () => {
    const local = harness();
    const replaceParagraphRange = local.session.replaceParagraphRange;
    local.session.formatParagraph = vi.fn();
    local.session.formatObject = vi.fn();
    local.session.formatBatch = vi.fn();
    register(local.session);
    await expect(DOCX_AGENT_HOST.replaceTextRange?.({
      sessionId: "session-1",
      paragraphRef: "missing",
      expectedRevision: 0,
      range: { start: 0, end: 1 },
      expectedText: "O",
      replacement: "N",
    })).rejects.toThrow("not present");
    await expect(DOCX_AGENT_HOST.formatParagraph?.(
      "session-1", "missing", 0, { font: { bold: true } },
    )).rejects.toThrow("not present");
    await expect(DOCX_AGENT_HOST.formatObject?.(
      "session-1", "missing", 0, { kind: "cell", cell: { fill: null } },
    )).rejects.toThrow("not present");
    await expect(DOCX_AGENT_HOST.formatBatch?.(
      "session-1", 0, [{ paragraphRef: "missing", font: { bold: true } }],
    )).rejects.toThrow("not present");
    await expect(runTaskDocxOperation({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
    }, "session-1", "format", {
      paragraphRef: "missing",
      expectedRevision: 0,
      format: { font: { bold: true } },
    })).rejects.toThrow("not present");
    await expect(runTaskDocxOperation({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
    }, "session-1", "format_batch", {
      expectedRevision: 0,
      operations: [{ paragraphRef: "missing", font: { bold: true } }],
    })).rejects.toThrow("not present");
    expect(replaceParagraphRange).not.toHaveBeenCalled();
    expect(local.session.formatParagraph).not.toHaveBeenCalled();
    expect(local.session.formatObject).not.toHaveBeenCalled();
    expect(local.session.formatBatch).not.toHaveBeenCalled();
  });
});

describe("live DOCX equation writes", () => {
  const input = {
    sessionId: "session-1",
    paragraphRef: "p1",
    expectedRevision: 0,
    latex: "x^2",
    macros: "\\newcommand{\\R}{\\mathbb{R}}",
    objectRef: "math-1",
    expectedFingerprint: "fingerprint-1",
    adoptSource: true,
    offset: 3,
    display: true,
  };

  it("refuses cancellation and stale revisions before compiling an equation", async () => {
    const local = harness();
    const writeEquation = vi.fn();
    local.session.writeEquation = writeEquation;
    register(local.session);
    const writeEquationFromHost = DOCX_AGENT_HOST.writeEquation;
    if (!writeEquationFromHost) throw new Error("DOCX equation writes are unavailable.");

    const controller = new AbortController();
    controller.abort();
    await expect(writeEquationFromHost(input, { signal: controller.signal }))
      .rejects.toThrow("cancelled before conversion");

    local.edit("p1", "Current revision.");
    await expect(writeEquationFromHost(input)).resolves.toMatchObject({
      ok: false,
      code: "stale-target",
      changed: false,
      revision: 1,
      document: { sessionRevision: 1 },
    });
    expect(mocks.compileDocxEquation).not.toHaveBeenCalled();
    expect(writeEquation).not.toHaveBeenCalled();
  });

  it("does not write when cancellation arrives while conversion is pending", async () => {
    const local = harness();
    const writeEquation = vi.fn(() => ({
      ok: true as const,
      changed: true,
      revision: 1,
    }));
    local.session.writeEquation = writeEquation;
    register(local.session);
    let finishConversion!: (compiled: CompiledDocxEquation) => void;
    mocks.compileDocxEquation.mockReturnValueOnce(
      new Promise<CompiledDocxEquation>((resolve) => {
        finishConversion = resolve;
      }),
    );
    const controller = new AbortController();
    const writeEquationFromHost = DOCX_AGENT_HOST.writeEquation;
    if (!writeEquationFromHost) throw new Error("DOCX equation writes are unavailable.");
    const pending = writeEquationFromHost(input, { signal: controller.signal });

    await vi.waitFor(() => expect(mocks.compileDocxEquation).toHaveBeenCalledExactlyOnceWith(input));
    controller.abort();
    finishConversion(compiledEquation());

    await expect(pending).rejects.toThrow("cancelled before mutation");
    expect(writeEquation).not.toHaveBeenCalled();
    expect(local.session.revision()).toBe(0);
    expect(local.session.listParagraphs()[0].text).toBe("Original paragraph.");
  });

  it("returns a stale refusal when the revision changes during conversion", async () => {
    const local = harness();
    const writeEquation = vi.fn<NonNullable<DocxSession["writeEquation"]>>((request) => {
      if (local.session.revision() !== request.expectedRevision) {
        return {
          ok: false,
          code: "stale-target",
          message: "The equation revision changed. Read the current paragraph again.",
          revision: local.session.revision(),
          changed: false,
        };
      }
      local.edit("p1", "Equation inserted.");
      return { ok: true, changed: true, revision: local.session.revision() };
    });
    local.session.writeEquation = writeEquation;
    register(local.session);
    let finishConversion!: (compiled: CompiledDocxEquation) => void;
    mocks.compileDocxEquation.mockReturnValueOnce(
      new Promise<CompiledDocxEquation>((resolve) => {
        finishConversion = resolve;
      }),
    );
    const writeEquationFromHost = DOCX_AGENT_HOST.writeEquation;
    if (!writeEquationFromHost) throw new Error("DOCX equation writes are unavailable.");
    const pending = writeEquationFromHost(input);

    await vi.waitFor(() => expect(mocks.compileDocxEquation).toHaveBeenCalledOnce());
    local.edit("p1", "Manual edit during conversion.");
    finishConversion(compiledEquation());

    await expect(pending).resolves.toMatchObject({
      ok: false,
      code: "stale-target",
      changed: false,
      revision: 1,
      document: { sessionRevision: 1 },
    });
    expect(writeEquation).toHaveBeenCalledOnce();
    expect(local.session.revision()).toBe(1);
    expect(local.session.listParagraphs()[0].text).toBe("Manual edit during conversion.");
  });

  it("runs task commit validation after conversion and before the equation mutation", async () => {
    const local = harness();
    const order: string[] = [];
    let finishConversion!: (compiled: CompiledDocxEquation) => void;
    mocks.compileDocxEquation.mockImplementationOnce(() => {
      order.push("conversion");
      return new Promise<CompiledDocxEquation>((resolve) => {
        finishConversion = resolve;
      });
    });
    local.session.writeEquation = vi.fn<NonNullable<DocxSession["writeEquation"]>>((request) => {
      order.push("writeEquation");
      local.edit(request.paragraphRef, "Equation inserted.");
      return { ok: true, changed: true, revision: local.session.revision() };
    });
    register(local.session);
    const beforeCommit = vi.fn(async () => {
      order.push("beforeCommit");
    });
    const pending = runTaskDocxOperation({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
      beforeCommit,
    }, "session-1", "write_equation", input);

    await vi.waitFor(() => expect(mocks.compileDocxEquation).toHaveBeenCalledOnce());
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(local.session.writeEquation).not.toHaveBeenCalled();

    finishConversion(compiledEquation());
    await expect(pending).resolves.toMatchObject({
      operation: "write_equation",
      ok: true,
      document: { sessionRevision: 1 },
    });
    expect(order).toEqual(["conversion", "beforeCommit", "writeEquation"]);
  });

  it("returns conversion errors without touching the document", async () => {
    const local = harness();
    const writeEquation = vi.fn();
    local.session.writeEquation = writeEquation;
    register(local.session);
    mocks.compileDocxEquation.mockRejectedValueOnce(
      new DocxEquationConversionError("invalid-source", "The equation could not be parsed.", ["line 1"]),
    );

    const writeEquationFromHost = DOCX_AGENT_HOST.writeEquation;
    if (!writeEquationFromHost) throw new Error("DOCX equation writes are unavailable.");
    await expect(writeEquationFromHost(input)).resolves.toMatchObject({
      ok: false,
      code: "invalid-source",
      message: "The equation could not be parsed.",
      changed: false,
      revision: 0,
      warnings: ["line 1"],
      document: { sessionRevision: 0 },
    });
    expect(writeEquation).not.toHaveBeenCalled();
    expect(local.session.revision()).toBe(0);
    expect(local.session.listParagraphs()[0].text).toBe("Original paragraph.");
  });

  it("records one checkpoint receipt after a successful task equation write", async () => {
    const local = harness();
    const compiled = compiledEquation();
    const writeEquation = vi.fn<NonNullable<DocxSession["writeEquation"]>>((request) => {
      local.edit(request.paragraphRef, "Equation inserted.");
      return { ok: true, changed: true, revision: local.session.revision() };
    });
    const onTaskOperation = vi.fn(async () => {});
    local.session.writeEquation = writeEquation;
    register(local.session, { onTaskOperation });
    mocks.compileDocxEquation.mockResolvedValueOnce(compiled);

    await expect(runTaskDocxOperation({
      projectId: "app-project",
      workbenchProjectId: "paper-project",
      operationId: "equation-op",
    }, "session-1", "write_equation", input)).resolves.toMatchObject({
      operation: "write_equation",
      ok: true,
      document: { sessionRevision: 1 },
      result: { sourceHash: compiled.sourceHash, warnings: [] },
      checkpoint: { status: "recorded" },
    });
    expect(writeEquation).toHaveBeenCalledExactlyOnceWith(input, compiled);
    expect(onTaskOperation).toHaveBeenCalledExactlyOnceWith({
      operationId: "equation-op",
      document: expect.objectContaining({ sessionId: "session-1", sessionRevision: 1 }),
      result: expect.objectContaining({
        operation: "write_equation",
        ok: true,
        result: expect.objectContaining({ sourceHash: compiled.sourceHash }),
      }),
    });
  });
});

describe("task-provided DOCX proposals", () => {
  const scope = { projectId: "app-project", workbenchProjectId: "paper-project" };
  it("measures proposals in UTF-8 bytes and presents only runtime proposals to an available review surface", async () => {
    const local = harness();
    register(local.session);
    const { captureTaskDocxTarget, validateTaskDocxProposal, presentTaskDocxProposal } = await import("./docx-agent-host");
    const { target } = captureTaskDocxTarget(scope, "session-1", "p1");
    const accepted = validateTaskDocxProposal(scope, target.targetId, 0, "😀".repeat(8192));
    expect(accepted.target.original).toBe("Original paragraph.");
    expect(() => validateTaskDocxProposal(scope, target.targetId, 0, `${"😀".repeat(8192)}a`))
      .toThrow("exceeds 32 KiB");
    expect(() => validateTaskDocxProposal(scope, target.targetId, 1, "Candidate"))
      .toThrow("target revision changed");
    const activity: DocxActivity = {
      id: "proposal", document: accepted.document, proposalId: "proposal", createdAt: 1,
      origin: { taskId: "task-1", generation: 1, groupId: null, memberId: null, executionId: null, workIds: [] },
      event: { type: "runtime", event: { kind: "proposed", target: accepted.target, proposed: "Candidate" } },
    };
    expect(() => presentTaskDocxProposal(scope, { ...activity, event: { type: "outcome", outcome: { kind: "withdrawn" } } }))
      .toThrow("Only a retained DOCX proposal");
    expect(() => presentTaskDocxProposal(scope, { ...activity, event: { type: "runtime", event: { kind: "bound" } } }))
      .toThrow("Only a retained DOCX proposal");
    expect(() => presentTaskDocxProposal(scope, activity)).toThrow("review surface is unavailable");
    expect(local.session.applySuggestion).not.toHaveBeenCalled();
    expect(mocks.runInlineCompletion).not.toHaveBeenCalled();
  });

  it("reads an already-serialized atom payload across continuations without changing its JSON", () => {
    const payload = { formula: "中文😀".repeat(4000), source: { complete: true } };
    const payloadJson = JSON.stringify(payload);
    const atom = {
      objectRef: "serialized-math", kind: "math" as const, modelRange: { start: 0, end: 1 },
      displayRange: { start: 0, end: 1 }, displayText: "\uFFFC", readable: true, complete: true, editable: false as const,
      payloadJson, payloadLength: payloadJson.length,
    };
    const local = harness([paragraph("p1", "\uFFFC")], (current, revision) => semantics(current, revision, {
      atoms: [atom],
      editableRanges: [],
    }));
    register(local.session);
    let page = readTaskDocxDocumentPage(scope, "session-1", {});
    let assembled = "";
    for (let index = 0; ; index++) {
      expect(JSON.stringify(docxReadForTool(page)).length).toBeLessThanOrEqual(10_000);
      const atom = page.paragraphs[0].atoms[0];
      expect(atom.objectRef).toBe("serialized-math");
      expect(atom.payloadOffset).toBe(assembled.length);
      assembled += atom.payloadJson;
      if (!page.nextQuery) break;
      expect(index).toBeLessThan(30);
      expect(atom.payloadContinuation).toEqual(page.nextQuery);
      page = readTaskDocxDocumentPage(scope, "session-1", page.nextQuery);
    }
    expect(assembled).toBe(payloadJson);
    expect(JSON.parse(assembled)).toEqual(payload);
    expect(local.session.revision()).toBe(0);
  });

  it("keeps a one-unit text window on a whole surrogate pair and advances to the next paragraph", () => {
    const local = harness([paragraph("p1", "A😀Z"), paragraph("p2", "Next paragraph")]);
    register(local.session);
    const page = readTaskDocxDocumentPage(scope, "session-1", {
      offset: 0, textOffset: 2, textLimit: 1, expectedRevision: 0,
    });
    expect(page.paragraphs[0]).toMatchObject({ modelText: "😀", modelTextOffset: 1, displayText: "😀" });
    expect(page.nextQuery).toMatchObject({ offset: 0, textOffset: 3, textLimit: 2, expectedRevision: 0 });
    const tail = readTaskDocxDocumentPage(scope, "session-1", page.nextQuery!);
    expect(tail.paragraphs[0].modelText).toBe("Z");
    expect(tail.nextQuery).toEqual({ sessionId: "session-1", offset: 1, limit: 20, expectedRevision: 0 });
    expect(readTaskDocxDocumentPage(scope, "session-1", tail.nextQuery!).paragraphs[0].modelText).toBe("Next paragraph");
  });

  it("carries the actual completed operation status in every task envelope", async () => {
    const local = harness();
    const readFormat = vi.fn(async () => readableFormat());
    const save = vi.fn(async ({ expectedRevision }) => ({
      baselineId: "baseline-2", revision: expectedRevision, sourceSha256: "c".repeat(64),
      document: { sessionId: "session-1", baselineId: "baseline-2",
        sessionRevision: expectedRevision, savedRevision: expectedRevision, dirty: false },
    }));
    const check = vi.fn(async ({ template }) => retainedTemplateCheck(
      template,
      { baseline_id: "baseline-2", source_sha256: "c".repeat(64) },
    ));
    register(local.session, {
      readFormat,
      save,
      check,
      ...{
        session: {
          ...local.session,
          formatParagraph: () => ({
            ok: false as const, code: "invalid-format" as const, message: "invalid",
            revision: 0, changed: false as const,
          }),
          applySuggestion: () => ({
            ok: false as const, code: "unsupported-target" as const, message: "unsupported",
            revision: 0, changed: false as const,
          }),
        },
      },
    });

    expect(await runTaskDocxOperation(scope, "session-1", "read_format", {
      query: { paragraphRef: "p1", kind: "objects", limit: 10 },
    })).toMatchObject({ operation: "read_format", ok: true });
    expect(await runTaskDocxOperation(scope, "session-1", "format", {
      paragraphRef: "p1", expectedRevision: 0, format: { font: { bold: true } },
    })).toMatchObject({ operation: "format", ok: false, result: { ok: false } });

    const { captureTaskDocxTarget } = await import("./docx-agent-host");
    const { target } = captureTaskDocxTarget(scope, "session-1", "p1");
    expect(await runTaskDocxOperation(scope, "session-1", "apply", {
      targetId: target.targetId, expectedRevision: 0, text: "Replacement.",
    })).toMatchObject({ operation: "apply", ok: false, result: { ok: false } });
    expect(await runTaskDocxOperation(scope, "session-1", "save", {
      expectedRevision: 0,
    })).toMatchObject({ operation: "save", ok: true });
    expect(await runTaskDocxOperation(scope, "session-1", "check", {
      template: "world-v7",
    })).toMatchObject({ operation: "check", ok: true });
  });

  it("keeps thrown task operation failures as errors", async () => {
    const local = harness();
    register(local.session, {
      readFormat: async () => { throw new Error("format read failed"); },
    });
    await expect(runTaskDocxOperation(scope, "session-1", "read_format", {
      query: { paragraphRef: "p1", kind: "objects", limit: 10 },
    })).rejects.toThrow("format read failed");
  });

  it("validates without generation and presents only retained proposals to the original session", async () => {
    const local = harness();
    const onTaskSuggestion = vi.fn();
    register(local.session, { sourceSha256: "a".repeat(64), onTaskSuggestion });
    const { captureTaskDocxTarget, validateTaskDocxProposal, presentTaskDocxProposal } = await import("./docx-agent-host");
    const captured = captureTaskDocxTarget(scope, "session-1", "p1");
    const verified = validateTaskDocxProposal(scope, captured.target.targetId, 0, "Task text.", "session-1");
    expect(verified.document).toEqual({ sessionId: "session-1", appProjectId: "app-project", workbenchProjectId: "paper-project", baselineId: "baseline-1", sourceSha256: "a".repeat(64), sessionRevision: 0, savedRevision: 0 });
    expect(onTaskSuggestion).not.toHaveBeenCalled();
    const activity: DocxActivity = { id: "proposal-1", document: verified.document, origin: { taskId: "task-1", generation: 3, groupId: null, memberId: null, executionId: null, workIds: [] }, proposalId: null, createdAt: 1, event: { type: "runtime", event: { kind: "proposed", target: verified.target, proposed: "Task text." } } };
    presentTaskDocxProposal(scope, { ...activity, origin: { ...activity.origin, workIds: [] } });
    expect(onTaskSuggestion).toHaveBeenCalledWith(activity, expect.objectContaining({ original: "Original paragraph.", revision: 0 }));
    expect(() => presentTaskDocxProposal(scope, {
      ...activity,
      document: { ...activity.document, baselineId: "another-baseline" },
    })).toThrow("different working copy");
    expect(onTaskSuggestion).toHaveBeenCalledOnce();
    expect(mocks.runInlineCompletion).not.toHaveBeenCalled();
    expect(local.session.applySuggestion).not.toHaveBeenCalled();
  });
  it("refuses busy, stale, foreign and closed target references", async () => {
    const local = harness();
    const canPresentSuggestion = vi.fn(() => false);
    register(local.session, { canPresentSuggestion });
    const { captureTaskDocxTarget, validateTaskDocxProposal } = await import("./docx-agent-host");
    const { target } = captureTaskDocxTarget(scope, "session-1", "p1");
    expect(() => validateTaskDocxProposal(scope, target.targetId, 0, "Candidate")).toThrow("awaiting review");
    canPresentSuggestion.mockReturnValue(true);
    expect(() => validateTaskDocxProposal(scope, target.targetId, 0, "Candidate", "another-session")).toThrow("another session");
    expect(() => validateTaskDocxProposal({ ...scope, workbenchProjectId: "other" }, target.targetId, 0, "Candidate")).toThrow("unavailable");
    local.edit("p1", "User text");
    expect(() => validateTaskDocxProposal(scope, target.targetId, 0, "Candidate")).toThrow("changed");
    unregisterDocxAgentSession("session-1");
    register(local.session);
    expect(() => validateTaskDocxProposal(scope, target.targetId, 0, "Candidate")).toThrow("no longer available");
  });
  it("reads bounded windows using explicit task scope even when a different project is selected", async () => {
    const local = harness(Array.from({ length: 55 }, (_, index) => paragraph(`p${index}`, `Text ${index}`)));
    register(local.session);
    useFilesStore.setState({ projectId: "another-ui-project" });
    const { readTaskDocxDocument, listTaskDocxDocuments } = await import("./docx-agent-host");
    const page = readTaskDocxDocument(scope, "session-1", 20);
    expect(page.offset).toBe(20);
    expect(page.totalParagraphs).toBe(55);
    expect(page.paragraphs).toEqual(expect.arrayContaining([
      expect.objectContaining({ paragraphRef: "p20", text: "Text 20", paraId: "p20" }),
    ]));
    expect(page.nextOffset).toBe(20 + page.paragraphs.length);
    expect(readTaskDocxDocument(scope, "session-1", 50).nextOffset).toBeNull();
    expect(() => readTaskDocxDocument(scope, "session-1", 0, 51)).toThrow("fifty");
    expect(listTaskDocxDocuments(scope, "other")).toEqual([]);
    expect(readTaskDocxDocument({ ...scope, workbenchProjectId: null }, "session-1", 0, 1).document.workbenchProjectId).toBe("paper-project");
  });
  it("rejects a stale read continuation while keeping the stable paragraph reference", async () => {
    const local = harness(Array.from({ length: 3 }, (_, index) => paragraph(`p${index}`, `Text ${index}`)));
    register(local.session);
    const { readTaskDocxDocument } = await import("./docx-agent-host");
    const first = readTaskDocxDocument(scope, "session-1", 0, 1);
    expect(first.paragraphs[0].paragraphRef).toBe("p0");
    local.edit("p2", "Changed");
    expect(() => readTaskDocxDocumentPage(scope, "session-1", first.nextQuery!))
      .toThrow("stale");
  });
  it("routes protected range replacement through task attribution and checkpointing", async () => {
    const local = harness();
    const onTaskOperation = vi.fn(async () => undefined);
    register(local.session, { onTaskOperation });
    const result = await runTaskDocxOperation({
      ...scope, operationId: "range-op",
      origin: { kind: "task", taskId: "task-1", generation: 1 },
    }, "session-1", "replace_range", {
      paragraphRef: "p1", expectedRevision: 0,
      range: { start: 0, end: 8 }, expectedText: "Original", replacement: "Revised",
    });
    expect(result).toMatchObject({
      operation: "replace_range", ok: true,
      result: { ok: true, changed: true, revision: 1 },
      checkpoint: { status: "recorded" },
    });
    expect(local.session.replaceParagraphRange).toHaveBeenCalledWith({
      paragraphRef: "p1", expectedRevision: 0,
      modelRange: { start: 0, end: 8 }, expectedText: "Original", text: "Revised",
    });
    expect(onTaskOperation).toHaveBeenCalledWith(expect.objectContaining({
      operationId: "range-op",
      result: expect.objectContaining({ operation: "replace_range", ok: true }),
    }));
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({
      operation: "replace_range", phase: "succeeded",
      origin: { kind: "task", taskId: "task-1" },
    });
  });
  it.each([
    ["stale-target", "The paragraph changed."],
    ["atomic-overlap", "The range crosses a protected atom."],
    ["format-boundary", "The range crosses a formatting boundary."],
  ] as const)("reports an ordinary rejected range write as failed: %s", async (code, message) => {
    const local = harness();
    local.session.replaceParagraphRange = vi.fn((): DocxApplyResult => ({
      ok: false, code, message, revision: 0, changed: false,
    }));
    register(local.session);
    const result = await createDocxAgentTools().replace_docx_text_range.execute({
      paragraph_ref: "p1", expected_revision: 0,
      range: { start: 0, end: 8 }, expected_text: "Original", replacement: "Revised",
    });
    expect(result).toMatchObject({ ok: false, code, message, changed: false });
    expect(local.session.replaceParagraphRange).toHaveBeenCalledOnce();
    expect(local.session.replaceParagraphRange).toHaveBeenCalledWith({
      paragraphRef: "p1", expectedRevision: 0,
      modelRange: { start: 0, end: 8 }, expectedText: "Original", text: "Revised",
    });
    expect(local.session.applySuggestion).not.toHaveBeenCalled();
    expect(useAgentWorkspaceStore.getState().operations.at(-1)).toMatchObject({
      operation: "replace_range", phase: "failed", error: message,
      result: { ok: false, code, message, changed: false },
    });
  });
  it("continues an oversized paragraph with UTF-16 text windows", async () => {
    const local = harness([paragraph("p1", "字".repeat(8000)), paragraph("p2", "字".repeat(8000))]);
    register(local.session);
    const { readTaskDocxDocument, readTaskDocxDocumentPage } = await import("./docx-agent-host");
    const first = readTaskDocxDocument(scope, "session-1");
    expect(first.paragraphs).toHaveLength(1);
    expect(first.textWindow).toMatchObject({ paragraphRef: "p1", offset: 0 });
    expect(first.nextQuery).toMatchObject({ expectedRevision: 0, textOffset: expect.any(Number) });
    let text = first.paragraphs[0].modelText;
    let query = first.nextQuery!;
    while (query.textOffset !== undefined) {
      const next = readTaskDocxDocumentPage(scope, "session-1", query);
      text += next.paragraphs[0].modelText;
      query = next.nextQuery!;
    }
    expect(text).toBe("字".repeat(8000));
    local.edit("p1", "字".repeat(12000));
    expect(() => readTaskDocxDocumentPage(scope, "session-1", first.nextQuery!))
      .toThrow("stale");
  });
  it("includes zero-width atoms at empty, text-end and paragraph-end boundaries", async () => {
    const emptyAtom: DocxInlineAtom = {
      objectRef: "vml-empty", kind: "drawing", modelRange: { start: 0, end: 0 },
      displayRange: { start: 0, end: 1 }, displayText: "\uFFFC", readable: true,
      complete: true, editable: false, payload: { kind: "vml_picture" },
    };
    const tailAtom: DocxInlineAtom = {
      objectRef: "vml-tail", kind: "drawing", modelRange: { start: 4, end: 4 },
      displayRange: { start: 4, end: 5 }, displayText: "\uFFFC", readable: true,
      complete: true, editable: false, payload: { kind: "vml_picture" },
    };
    const empty = harness([paragraph("p1", "")], (current, revision) =>
      semantics(current, revision, {
        displayText: "\uFFFC", atoms: [emptyAtom], editableRanges: [],
      }));
    register(empty.session);
    const { readTaskDocxDocument, readTaskDocxDocumentPage } = await import("./docx-agent-host");
    const emptyPage = readTaskDocxDocument(scope, "session-1");
    expect(emptyPage.paragraphs[0]).toMatchObject({
      modelText: "", displayText: "\uFFFC",
      atoms: [{ objectRef: "vml-empty", modelRange: { start: 0, end: 0 } }],
      editableRanges: [],
    });

    resetDocxAgentHostForTest();
    const tail = harness([paragraph("p1", "text")], (current, revision) =>
      semantics(current, revision, {
        displayText: "text\uFFFC", atoms: [tailAtom],
      }));
    register(tail.session);
    const full = readTaskDocxDocument(scope, "session-1");
    expect(full.paragraphs[0].atoms.map((atom) => atom.objectRef)).toEqual(["vml-tail"]);
    expect(full.paragraphs[0].displayText).toBe("text\uFFFC");
    expect(full.paragraphs[0].editableRanges).toEqual([{ start: 0, end: 4 }]);
    const first = readTaskDocxDocumentPage(scope, "session-1", {
      offset: 0, limit: 20, expectedRevision: 0, textOffset: 0, textLimit: 4,
    });
    expect(first.paragraphs[0].atoms.map((atom) => atom.objectRef)).toEqual(["vml-tail"]);
    expect(first.paragraphs[0].displayText, JSON.stringify(first)).toBe("text\uFFFC");
    expect(first.paragraphs[0].editableRanges).toEqual([{ start: 0, end: 4 }]);
  });
  it("keeps atom and payload continuations on the final text window", async () => {
    const text = `${"a".repeat(100)}\uFFFC${"b".repeat(100)}\uFFFC${"c".repeat(20)}`;
    const atoms: DocxInlineAtom[] = [
      { objectRef: "first", kind: "math", modelRange: { start: 100, end: 101 },
        displayRange: { start: 100, end: 101 }, displayText: "\uFFFC", readable: true,
        complete: true, editable: false, payload: { formula: "x" } },
      { objectRef: "second", kind: "drawing", modelRange: { start: 101, end: 102 },
        displayRange: { start: 201, end: 202 }, displayText: "\uFFFC", readable: true,
        complete: true, editable: false, payload: { formula: "y".repeat(12000) } },
    ];
    const local = harness([paragraph("p1", text)], (current, revision) =>
      semantics(current, revision, { atoms, editableRanges: [] }));
    register(local.session);
    const { readTaskDocxDocument, readTaskDocxDocumentPage } = await import("./docx-agent-host");
    const first = readTaskDocxDocument(scope, "session-1");
    let page = first;
    while (page.paragraphs[0].atoms.length < 2) {
      page = readTaskDocxDocumentPage(scope, "session-1", page.nextQuery!);
    }
    expect(page.paragraphs[0].atoms.map((atom) => atom.objectRef)).toEqual(["first", "second"]);
    const second = page.paragraphs[0].atoms[1];
    expect(second.payloadContinuation).toMatchObject({
      sessionId: "session-1",
      textOffset: page.paragraphs[0].modelTextOffset ?? 0,
      textLimit: page.paragraphs[0].modelText.length,
      atomOffset: 1,
    });
    let payloadJson = second.payloadJson ?? "";
    let continuation = second.payloadContinuation;
    for (let chunks = 0; continuation && chunks < 20; chunks++) {
      expect(continuation).toMatchObject({
        sessionId: "session-1",
        textOffset: page.paragraphs[0].modelTextOffset ?? 0,
        textLimit: page.paragraphs[0].modelText.length,
        atomOffset: 1,
      });
      page = readTaskDocxDocumentPage(scope, "session-1", continuation);
      expect(page.paragraphs[0].atoms[0].objectRef).toBe("second");
      payloadJson += page.paragraphs[0].atoms[0].payloadJson ?? "";
      continuation = page.paragraphs[0].atoms[0].payloadContinuation;
    }
    expect(continuation).toBeNull();
    expect(JSON.parse(payloadJson)).toEqual({ formula: "y".repeat(12000) });
    expect(JSON.stringify(first).length).toBeLessThanOrEqual(10_000);
  });
  it("continues a large zero-width payload in an otherwise empty paragraph", async () => {
    const payload = { label: "picture".repeat(1800) };
    const atom: DocxInlineAtom = {
      objectRef: "empty-picture", kind: "drawing", modelRange: { start: 0, end: 0 },
      displayRange: { start: 0, end: 1 }, displayText: "\uFFFC", readable: true,
      complete: true, editable: false, payload,
    };
    const local = harness([paragraph("p1", "")], (current, revision) =>
      semantics(current, revision, { displayText: "\uFFFC", atoms: [atom] }));
    register(local.session);
    let page = readTaskDocxDocumentPage(scope, "session-1", {});
    let json = "";
    let chunks = 0;
    while (true) {
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(10_000);
      json += page.paragraphs[0].atoms[0].payloadJson;
      if (!page.nextQuery) break;
      expect(page.nextQuery.textLimit).toBeGreaterThan(0);
      expect(chunks++).toBeLessThan(30);
      page = readTaskDocxDocumentPage(scope, "session-1", page.nextQuery);
    }
    expect(JSON.parse(json)).toEqual(payload);
  });
  it("keeps the established window while continuing an atom payload", async () => {
    const text = `${"a".repeat(8000)}${"b".repeat(10)}`;
    const atoms: DocxInlineAtom[] = [
      {
        objectRef: "first", kind: "math", modelRange: { start: 10, end: 11 },
        displayRange: { start: 10, end: 11 }, displayText: "\uFFFC", readable: true,
        complete: true, editable: false, payload: { formula: "first" },
      },
      {
        objectRef: "payload", kind: "math", modelRange: { start: 20, end: 21 },
        displayRange: { start: 20, end: 21 }, displayText: "\uFFFC", readable: true,
        complete: true, editable: false, payload: { formula: "x".repeat(20000) },
      },
    ];
    const local = harness([paragraph("p1", text)], (current, revision) =>
      semantics(current, revision, { atoms, editableRanges: [] }));
    register(local.session);
    const { readTaskDocxDocumentPage } = await import("./docx-agent-host");
    const page = readTaskDocxDocumentPage(scope, "session-1", {
      offset: 0, limit: 20, expectedRevision: 0,
      textOffset: 0, textLimit: 8000, atomOffset: 1, payloadOffset: 1,
    });
    expect(page.paragraphs[0]).toMatchObject({
      modelText: "", modelTextOffset: 0, modelTextLength: text.length,
      atoms: [{ objectRef: "payload", payloadOffset: 1 }],
    });
    expect(page.nextQuery).toMatchObject({
      textOffset: 0, textLimit: 8000, atomOffset: 1, payloadOffset: expect.any(Number),
    });
  });
  it("budgets the final snake_case tool page including every continuation", async () => {
    const atoms: DocxInlineAtom[] = Array.from({ length: 30 }, (_, index) => ({
      objectRef: `formula-${index}`, kind: "math", modelRange: { start: index, end: index + 1 },
      displayRange: { start: index, end: index + 1 }, displayText: "\uFFFC",
      readable: true, complete: true, editable: false,
      payload: { formula: '"\\中文'.repeat(400) },
    }));
    const local = harness([paragraph("p1", "\uFFFC".repeat(atoms.length))], (current, revision) =>
      semantics(current, revision, { atoms, editableRanges: [] }));
    register(local.session);
    let page = readTaskDocxDocumentPage(scope, "session-1", {});
    const seen = new Set<string>();
    for (let count = 0; ; count++) {
      expect(JSON.stringify(docxReadForTool(page)).length).toBeLessThanOrEqual(10_000);
      for (const atom of page.paragraphs[0].atoms) seen.add(atom.objectRef);
      if (!page.nextQuery) break;
      expect(count).toBeLessThan(500);
      page = readTaskDocxDocumentPage(scope, "session-1", page.nextQuery);
    }
    expect(seen.size).toBe(atoms.length);
  });
  it("keeps near-limit text pages callable through the ordinary tool", async () => {
    let text = "";
    const local = harness([paragraph("p1", "text"), paragraph("p2", "tail")], (current, revision) =>
      semantics(current, revision, { modelText: text, displayText: text }));
    register(local.session);
    for (let length = 2800; length <= 3200; length++) {
      text = "x".repeat(length);
      const page = readTaskDocxDocumentPage(scope, "session-1", { limit: 1 });
      expect(JSON.stringify(docxReadForTool(page)).length, `text length ${length}`)
        .toBeLessThanOrEqual(10_000);
    }
  });
  it("reconstructs display text across dense field and zero-width drawing continuations", async () => {
    let displayText = "";
    const atoms: DocxInlineAtom[] = [];
    const payload = { content: '"\\中文'.repeat(400) };
    for (let index = 0; index < 12; index++) {
      for (const [kind, text, width] of [
        ["drawing", "\uFFFC", 0], ["field", `Result${index}`, 1],
      ] as const) {
        const start = displayText.length;
        displayText += text;
        atoms.push({ objectRef: `${kind}-${index}`, kind,
          modelRange: { start: index, end: index + width },
          displayRange: { start, end: displayText.length }, displayText: text,
          readable: true, complete: true, editable: false, payload });
      }
    }
    const modelText = "\uFFFC".repeat(12);
    const local = harness([paragraph("p1", modelText)], (current, revision) =>
      semantics(current, revision, { modelText, displayText, atoms, editableRanges: [] }));
    register(local.session);
    const collectedModel: string[] = [], collectedDisplay: string[] = [];
    const payloadChunks = new Map<string, string[]>();
    const append = (collected: string[], text: string, offset: number) => {
      for (let index = 0; index < text.length; index++) {
        expect(collected[offset + index] ?? text[index]).toBe(text[index]);
        collected[offset + index] = text[index];
      }
    };
    let page = readTaskDocxDocumentPage(scope, "session-1", {
      offset: 0, textOffset: 0, textLimit: 3,
    });
    for (let count = 0; ; count++) {
      expect(JSON.stringify(docxReadForTool(page)).length).toBeLessThanOrEqual(10_000);
      const view = page.paragraphs[0];
      append(collectedModel, view.modelText, view.modelTextOffset ?? 0);
      append(collectedDisplay, view.displayText, view.displayTextOffset ?? 0);
      for (const atom of view.atoms) {
        const chunks = payloadChunks.get(atom.objectRef) ?? [];
        if (atom.payloadJson !== undefined) append(chunks, atom.payloadJson, atom.payloadOffset ?? 0);
        else if (atom.payload !== undefined) append(chunks, JSON.stringify(atom.payload), 0);
        payloadChunks.set(atom.objectRef, chunks);
      }
      if (!page.nextQuery) break;
      expect(count).toBeLessThan(500);
      page = readTaskDocxDocumentPage(scope, "session-1", page.nextQuery);
    }
    expect(collectedModel.join("")).toBe(modelText);
    expect(collectedDisplay.join("")).toBe(displayText);
    expect(payloadChunks.size).toBe(atoms.length);
    for (const chunks of payloadChunks.values()) expect(JSON.parse(chunks.join(""))).toEqual(payload);
  });
  it("keeps surrogate text windows and atom display windows on valid boundaries", async () => {
    const atoms: DocxInlineAtom[] = [{
      objectRef: "field", kind: "field", modelRange: { start: 199, end: 200 },
      displayRange: { start: 199, end: 206 }, displayText: "Result!",
      readable: true, complete: true, editable: false, payload: { code: "REF Target" },
    }];
    const modelText = `A${"😀".repeat(99)}${"\uFFFC"}${"😀".repeat(2400)}Z`;
    const displayText = `A${"😀".repeat(99)}Result!${"😀".repeat(2400)}Z`;
    const local = harness([paragraph("p1", modelText)], (current, revision) =>
      semantics(current, revision, { modelText, displayText, atoms, editableRanges: [] }));
    register(local.session);
    const { readTaskDocxDocument, readTaskDocxDocumentPage } = await import("./docx-agent-host");
    let page = readTaskDocxDocument(scope, "session-1");
    let assembledModel = page.paragraphs[0].modelText;
    let display = page.paragraphs[0].displayText;
    while (page.nextQuery?.textOffset !== undefined) {
      const start = page.nextQuery.textOffset;
      expect(start).toBeGreaterThanOrEqual(0);
      expect(modelText.charCodeAt(start) < 0xdc00 || modelText.charCodeAt(start) > 0xdfff).toBe(true);
      page = readTaskDocxDocumentPage(scope, "session-1", page.nextQuery);
      assembledModel += page.paragraphs[0].modelText;
      display += page.paragraphs[0].displayText;
    }
    expect(assembledModel).toBe(modelText);
    expect(display).toBe(displayText);
    expect(page.paragraphs[0].atoms).toEqual([]);
  });
});

it("retains a native operation receipt before returning a committed task edit", async () => {
  const local = harness();
  local.session.formatParagraph = vi.fn((): DocxApplyResult => {
    local.edit("p1", "Original paragraph.");
    return { ok: true, changed: true, revision: 1 };
  });
  let finish!: () => void;
  const onTaskOperation = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
  register(local.session, { onTaskOperation });
  let returned = false;
  const work = runTaskDocxOperation({ projectId: "app-project", workbenchProjectId: "paper-project", operationId: "durable-intent" },
    "session-1", "format", { paragraphRef: "p1", expectedRevision: 0, format: { font: { bold: true } } })
    .then((result) => { returned = true; return result; });
  expect(onTaskOperation).toHaveBeenCalledWith(expect.objectContaining({
    operationId: "durable-intent", document: expect.objectContaining({ sessionRevision: 1 }),
    result: expect.objectContaining({ operation: "format", ok: true }),
  }));
  expect(returned).toBe(false);
  finish();
  expect(await work).toMatchObject({ operation: "format", ok: true, checkpoint: { status: "recorded" } });
});

it("refuses a checkpointed task edit when beforeCommit replaces its live session", async () => {
  const original = harness();
  const originalFormat = vi.fn((): DocxApplyResult => ({
    ok: true, changed: true, revision: 1,
  }));
  original.session.formatParagraph = originalFormat;
  register(original.session);
  const replacement = harness([paragraph("p1", "Replacement session.")]);

  await expect(runTaskDocxOperation({
    projectId: "app-project",
    workbenchProjectId: "paper-project",
    operationId: "replaced-session",
    beforeCommit: async () => {
      unregisterDocxAgentSession("session-1");
      register(replacement.session);
    },
  }, "session-1", "format", {
    paragraphRef: "p1", expectedRevision: 0, format: { font: { bold: true } },
  })).rejects.toThrow("closed or changed before the task operation started");
  expect(originalFormat).not.toHaveBeenCalled();
  expect(replacement.session.formatParagraph).toBeUndefined();
});

it("reports a successful task edit without inventing a checkpoint receipt", async () => {
  const local = harness();
  local.session.formatParagraph = vi.fn((): DocxApplyResult => {
    local.edit("p1", "Original paragraph.");
    return { ok: true, changed: true, revision: 1 };
  });
  register(local.session);

  expect(await runTaskDocxOperation({
    projectId: "app-project",
    workbenchProjectId: "paper-project",
    operationId: "unrecorded-intent",
  }, "session-1", "format", {
    paragraphRef: "p1", expectedRevision: 0, format: { font: { bold: true } },
  })).toMatchObject({
    operation: "format",
    ok: true,
    result: { ok: true, changed: true },
    checkpoint: {
      status: "failed",
      error: "The DOCX operation checkpoint is unavailable.",
    },
  });
  expect(local.session.revision()).toBe(1);
});

it("reports a checkpoint failure while preserving the actual committed operation result", async () => {
  const local = harness();
  local.session.formatParagraph = vi.fn((): DocxApplyResult => {
    local.edit("p1", "Original paragraph.");
    return { ok: true, changed: true, revision: 1 };
  });
  register(local.session, { onTaskOperation: async () => { throw new Error("disk full"); } });
  expect(await runTaskDocxOperation({ projectId: "app-project", workbenchProjectId: "paper-project", operationId: "durable-intent" },
    "session-1", "format", { paragraphRef: "p1", expectedRevision: 0, format: { font: { nameEastAsia: "宋体" } } }))
    .toMatchObject({ operation: "format", ok: true, result: { changed: true }, checkpoint: { status: "failed", error: "Error: disk full" } });
  expect(local.session.revision()).toBe(1);
});

it("recovers a committed task edit only through its original project and working copy after checkpoint failure", async () => {
  const local = harness();
  local.session.formatParagraph = vi.fn((): DocxApplyResult => {
    local.edit("p1", "Committed before checkpoint failed.");
    return { ok: true, changed: true, revision: 1 };
  });
  let retainedOperation: string | undefined;
  const onTaskOperation = vi.fn<NonNullable<DocxAgentRegistration["onTaskOperation"]>>(async ({ operationId }) => {
    retainedOperation = operationId;
    throw new Error("checkpoint offline");
  });
  const onTaskOperationRecorded = vi.fn<NonNullable<DocxAgentRegistration["onTaskOperationRecorded"]>>(
    async (operationId) => {
      expect(retainedOperation).toBe(operationId);
      retainedOperation = undefined;
    },
  );
  register(local.session, { onTaskOperation, onTaskOperationRecorded });
  const scope = { projectId: "app-project", workbenchProjectId: "paper-project" };

  await expect(runTaskDocxOperation(
    { ...scope, operationId: "retryable-checkpoint" },
    "session-1",
    "format",
    { paragraphRef: "p1", expectedRevision: 0, format: { font: { bold: true } } },
  )).resolves.toMatchObject({
    operation: "format",
    ok: true,
    result: { ok: true, changed: true, revision: 1 },
    document: {
      appProjectId: "app-project",
      workbenchProjectId: "paper-project",
      sessionRevision: 1,
    },
    checkpoint: { status: "failed", error: "Error: checkpoint offline" },
  });
  expect(retainedOperation).toBe("retryable-checkpoint");

  await expect(settleTaskDocxOperation(
    { ...scope, workbenchProjectId: "another-paper" },
    "retryable-checkpoint",
    "session-1",
  )).rejects.toThrow("unavailable or ambiguous");
  expect(onTaskOperationRecorded).not.toHaveBeenCalled();
  expect(retainedOperation).toBe("retryable-checkpoint");

  await settleTaskDocxOperation(scope, "retryable-checkpoint", "session-1");
  expect(onTaskOperationRecorded).toHaveBeenCalledExactlyOnceWith("retryable-checkpoint");
  expect(retainedOperation).toBeUndefined();
  expect(local.session.listParagraphs()[0].text).toBe("Committed before checkpoint failed.");
  expect(local.session.revision()).toBe(1);
});

it("retains a committed task save receipt after its old session closes", async () => {
  const local = harness();
  local.edit("p1", "Saved revision one.");
  const checkpoint = vi.fn(async () => {});
  const save = vi.fn(async ({ expectedRevision }) => {
    unregisterDocxAgentSession("session-1");
    return {
      baselineId: "baseline-2",
      revision: expectedRevision,
      sourceSha256: "c".repeat(64),
      document: {
        sessionId: "session-1",
        baselineId: "baseline-2",
        sessionRevision: 1,
        savedRevision: expectedRevision,
        dirty: false,
      },
    };
  });
  register(local.session, { save, onTaskOperation: checkpoint });

  await expect(runTaskDocxOperation({
    projectId: "app-project",
    workbenchProjectId: "paper-project",
    operationId: "closed-session-save",
  }, "session-1", "save", { expectedRevision: 1 })).resolves.toMatchObject({
    operation: "save",
    ok: true,
    document: {
      sessionId: "session-1",
      baselineId: "baseline-2",
      sessionRevision: 1,
      savedRevision: 1,
    },
  });
  expect(checkpoint).not.toHaveBeenCalled();
});

it.each(["ordinary", "task"] as const)("returns a bounded %s check receipt with exact retained read parameters", async (route) => {
  const local = harness();
  const onTaskOperation = vi.fn(async () => {});
  const retained = { template: "world-7", check: {
    check_id: "checked", project_id: "paper-project", baseline_id: "baseline-1", world_version_id: "world-7",
    source_sha256: "a".repeat(64), validity: "CURRENT", stale_reasons: [], summary: { observed_difference: 2 },
    world: { rules: Array.from({ length: 100 }, () => ({ evidence: "w".repeat(3000) })) },
    coverage_gaps: [{ code: "unsupported" }], limitations: ["Retained limitation"],
    template_comparison: {
      total: 500, finding_summary: { observed_difference: 2 }, findings_artifact_version_id: "findings-artifact",
      findings: Array.from({ length: 100 }, () => ({ observed: "x".repeat(3000) })),
    },
  } };
  register(local.session, { onTaskOperation, check: async () => retained });
  let result: unknown;
  if (route === "ordinary") {
    const controller = new AbortController();
    const run = beginChatRun(controller, "app-project");
    try {
      result = await createDocxAgentTools({ signal: controller.signal })
        .check_docx_template.execute({ session_id: "session-1", template: "world-7" });
    } finally {
      endChatRun(run);
    }
  } else {
    result = (await runTaskDocxOperation({
      projectId: "app-project", workbenchProjectId: "paper-project", operationId: "check-intent",
    }, "session-1", "check", { template: "world-7" })).result;
  }
  const retainedReads = route === "ordinary" ? {
    objectRead: {
      tool: "read_docx_template_check",
      arguments: { session_id: "session-1", operation: "status", check_id: "checked" },
    },
    findingsRead: {
      tool: "read_docx_template_check",
      arguments: {
        session_id: "session-1", operation: "finding_groups", check_id: "checked", offset: 0, limit: 20,
      },
    },
  } : {
    objectRead: {
      tool: "journal_read",
      arguments: { operation: "object", kind: "check", object_id: "checked", world_version_id: "world-7" },
    },
    findingsRead: {
      tool: "journal_read",
      arguments: { operation: "findings", check_id: "checked", offset: 0, limit: 20 },
    },
  };
  expect(result).toMatchObject({ template: "world-7", check: {
    check_id: "checked", baseline_id: "baseline-1", world_version_id: "world-7", validity: "CURRENT",
    summary: { observed_difference: 2 }, coverage_gap_count: 1, limitation_count: 1,
    template_comparison: { total: 500, findings_artifact_version_id: "findings-artifact", finding_summary: { observed_difference: 2 } },
    ...retainedReads,
    detail: "compact",
    readBoundary: route === "ordinary"
      ? expect.stringContaining("Neither operation runs a new check")
      : expect.stringContaining("before judging omitted content"),
  } });
  const compactCheck = (result as { check: Record<string, unknown> }).check;
  expect(compactCheck).not.toHaveProperty("template_comparison.findings");
  expect(compactCheck).not.toHaveProperty("world");
  expect(JSON.stringify(result).length).toBeLessThan(4000);
  expect(retained.check.template_comparison.findings).toHaveLength(100);
  expect(retained.check.world.rules).toHaveLength(100);
  if (route === "task") {
    expect(onTaskOperation.mock.calls[0]).toEqual([expect.objectContaining({ result: expect.objectContaining({
      result: { template: "world-7", check: { check_id: "checked", project_id: "paper-project", baseline_id: "baseline-1",
        world_version_id: "world-7", source_sha256: "a".repeat(64), validity: "CURRENT", summary: { observed_difference: 2 },
        objectRead: { tool: "journal_read", arguments: { operation: "object", kind: "check", object_id: "checked", world_version_id: "world-7" } },
        findingsRead: { tool: "journal_read", arguments: { operation: "findings", check_id: "checked", offset: 0, limit: 20 } } } },
    }) })]);
  } else expect(onTaskOperation).not.toHaveBeenCalled();
});

it.each([
  ["pending_review", true, 2, 1],
  ["unchanged", true, 0, 0],
  ["conflict", false, 0, 0],
] as const)("returns a pinned %s candidate receipt and follows its exact review", async (
  status, ok, changes, unconfirmedChanges,
) => {
  const local = harness();
  const candidateCheckId = `candidate-${status}`;
  const prepareFormatCandidate = vi.fn(async () => ({
    ...(ok
      ? { ok: true as const, status }
      : { ok: false as const, status, message: "The candidate no longer matches the live Word session." }),
    candidateCheckId,
    changes,
    unconfirmedChanges,
    unresolvedGroups: status === "pending_review" ? 1 : 0,
    template: {
      versionId: "world-7", journal: "IEEE", version: 7,
      status: "ready" as const, analyzerVersion: "analyzer-1",
    },
    refreshed: false,
  }));
  register(local.session, { prepareFormatCandidate });
  const invocation = vi.mocked(invoke).mockResolvedValueOnce({ review_status: status });
  const controller = new AbortController();
  const run = beginChatRun(controller, "app-project");
  try {
    const tools = createDocxAgentTools({ signal: controller.signal });
    const receipt: unknown = await tools.create_docx_format_candidate.execute({
      session_id: "session-1",
    });
    expect(receipt).toMatchObject({
      ok,
      status,
      candidateCheckId,
      changes,
      unconfirmedChanges,
      document: {
        sessionId: "session-1",
        baselineId: "baseline-1",
        sourceSha256: "a".repeat(64),
        sessionRevision: 0,
        savedRevision: 0,
        dirty: false,
      },
      reviewRead: {
        tool: "read_docx_candidate_review",
        arguments: { session_id: "session-1", check_id: candidateCheckId },
      },
      workspaceRead: {
        tool: "read_docx_template_check",
        arguments: { session_id: "session-1", operation: "status" },
      },
      ...(status === "conflict"
        ? { message: "The candidate no longer matches the live Word session." }
        : {}),
    });
    const { reviewRead } = receipt as { reviewRead: { arguments: Record<string, unknown> } };
    await expect(tools.read_docx_candidate_review.execute(reviewRead.arguments))
      .resolves.toEqual({ review_status: status });
    expect(invocation).toHaveBeenCalledExactlyOnceWith("journal_candidate_review_for_agent", {
      projectId: "paper-project",
      sessionId: "session-1",
      query: { check_id: candidateCheckId },
    });
    expect(prepareFormatCandidate).toHaveBeenCalledOnce();
  } finally {
    endChatRun(run);
  }
});

it("returns and reuses candidate refusals without caching unexpected transport failures", async () => {
  const local = harness();
  const prepareFormatCandidate = vi.fn(async ({ worldVersionId }: { worldVersionId?: string }) => {
    if (worldVersionId === "world-conflict") {
      throw new JournalWorkbenchError({
        error: "The saved baseline moved.",
        code: "baseline_conflict",
        action: "refresh_candidate",
      });
    }
    if (worldVersionId === "world-error") throw new Error("candidate transport failed");
    throw new JournalWorkbenchError({
      error: "That template cannot be prepared.",
      code: "template_unavailable",
    });
  });
  register(local.session, { prepareFormatCandidate });
  const controller = new AbortController();
  const run = beginChatRun(controller, "app-project");
  try {
    const { create_docx_format_candidate: createCandidate } =
      createDocxAgentTools({ signal: controller.signal });
    const conflict = await createCandidate.execute({
      session_id: "session-1", world_version_id: "world-conflict",
    }) as Record<string, unknown>;
    expect(conflict).toMatchObject({
      ok: false,
      status: "conflict",
      error: "The saved baseline moved.",
      code: "baseline_conflict",
      action: "refresh_candidate",
      retryable_with_same_params: false,
      workspaceRead: {
        tool: "read_docx_template_check",
        arguments: { session_id: "session-1", operation: "status" },
      },
    });
    expect(conflict).not.toHaveProperty("reviewRead");
    await expect(createCandidate.execute({
      session_id: "session-1", world_version_id: "world-conflict",
    })).resolves.toEqual(conflict);
    expect(prepareFormatCandidate).toHaveBeenCalledOnce();

    const unavailable = await createCandidate.execute({
      session_id: "session-1", world_version_id: "world-unavailable",
    }) as Record<string, unknown>;
    expect(unavailable).toMatchObject({
      ok: false,
      error: "That template cannot be prepared.",
      code: "template_unavailable",
      retryable_with_same_params: false,
      workspaceRead: {
        tool: "read_docx_template_check",
        arguments: { session_id: "session-1", operation: "status" },
      },
    });
    expect(unavailable).not.toHaveProperty("status");
    expect(unavailable).not.toHaveProperty("reviewRead");
    expect(prepareFormatCandidate).toHaveBeenCalledTimes(2);

    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = await createCandidate.execute({
        session_id: "session-1", world_version_id: "world-error",
      }) as Record<string, unknown>;
      expect(failed).toMatchObject({ error: "Error: candidate transport failed" });
      expect(failed).not.toHaveProperty("ok");
      expect(failed).not.toHaveProperty("workspaceRead");
    }
    expect(prepareFormatCandidate).toHaveBeenCalledTimes(4);
  } finally {
    endChatRun(run);
  }
});

it("refuses candidate work after its chat ends or without a live preparation adapter", async () => {
  const prepared = harness();
  const prepareFormatCandidate = vi.fn();
  register(prepared.session, { prepareFormatCandidate });
  const controller = new AbortController();
  const run = beginChatRun(controller, "app-project");
  const { create_docx_format_candidate: createCandidate } =
    createDocxAgentTools({ signal: controller.signal });
  endChatRun(run);

  await expect(createCandidate.execute({ session_id: "session-1" })).resolves.toMatchObject({
    error: expect.stringContaining("available only in ordinary chat"),
  });
  expect(prepareFormatCandidate).not.toHaveBeenCalled();

  unregisterDocxAgentSession("session-1");
  register(harness().session);
  const unsupportedController = new AbortController();
  const unsupportedRun = beginChatRun(unsupportedController, "app-project");
  try {
    await expect(createDocxAgentTools({ signal: unsupportedController.signal })
      .create_docx_format_candidate.execute({ session_id: "session-1" })).resolves.toMatchObject({
      error: expect.stringContaining("unavailable for this working copy"),
    });
  } finally {
    endChatRun(unsupportedRun);
  }
});

it.each([
  ["selected", { versionId: "world-selected", journal: "IEEE", version: 7, status: "ready", analyzerVersion: "analyzer-1" }, null],
  ["bound", null, { versionId: "world-bound", journal: "ACM", version: 3, status: "ready", analyzerVersion: "analyzer-1" }],
] as const)("refuses direct chat formatting when a %s candidate template exists", async (_template, selected, bound) => {
  const local = harness();
  const formatParagraph = vi.fn((): DocxApplyResult => ({ ok: true, changed: true, revision: 1 }));
  local.session.formatParagraph = formatParagraph;
  register(local.session, {
    getFormatCandidateTemplates: () => ({
      selected: selected && {
        versionId: selected.versionId, journal: selected.journal, version: selected.version,
        status: selected.status, analyzerVersion: selected.analyzerVersion,
      },
      bound: bound && {
        versionId: bound.versionId, journal: bound.journal, version: bound.version,
        status: bound.status, analyzerVersion: bound.analyzerVersion,
      },
    }),
  });
  const controller = new AbortController();
  const run = beginChatRun(controller, "app-project");
  try {
    await expect(createDocxAgentTools({ signal: controller.signal }).apply_docx_format.execute({
      paragraph_ref: "p1", expected_revision: 0, font: { bold: true },
    })).resolves.toMatchObject({
      error: expect.stringContaining("Use create_docx_format_candidate"),
    });
    expect(formatParagraph).not.toHaveBeenCalled();
    expect(local.session.revision()).toBe(0);
  } finally {
    endChatRun(run);
  }
});

it("keeps non-status check evidence raw and projects status with an unselected template", async () => {
  register(harness().session, {
    getFormatCandidateTemplates: () => ({ selected: null, bound: null }),
  });
  const invocation = vi.mocked(invoke);
  const controller = new AbortController();
  const run = beginChatRun(controller, "app-project");
  try {
    const { read_docx_template_check: read } = createDocxAgentTools({ signal: controller.signal });
    const evidence = {
      operation: "finding_groups",
      scope: "candidate",
      check_id: "candidate-1",
      items: [{ group_id: "group-1" }],
    };
    invocation.mockResolvedValueOnce(evidence);
    await expect(read.execute({
      session_id: "session-1", operation: "finding_groups", scope: "candidate", check_id: "candidate-1",
    })).resolves.toEqual(evidence);

    invocation.mockResolvedValueOnce({
      operation: "status", scope: "current", project: { project_id: "paper-project" },
      check: { check_id: "check-1" },
    });
    await expect(read.execute({ session_id: "session-1", operation: "status" })).resolves.toMatchObject({
      operation: "status",
      document: { sessionId: "session-1" },
      selectedTemplate: null,
      candidateReviewRead: {
        tool: "read_docx_candidate_review",
        arguments: { session_id: "session-1" },
      },
    });
  } finally {
    endChatRun(run);
  }
});

it("refuses a candidate review whose live basis changes during the journal read", async () => {
  let basis = { check_id: "candidate-1", matches: true };
  register(harness().session, { getFormatCandidateBasis: () => basis });
  vi.mocked(invoke).mockImplementationOnce(async () => {
    basis = { check_id: "candidate-2", matches: false };
    return { review_status: "pending_review" };
  });
  const controller = new AbortController();
  const run = beginChatRun(controller, "app-project");
  try {
    await expect(createDocxAgentTools({ signal: controller.signal })
      .read_docx_candidate_review.execute({ session_id: "session-1" })).resolves.toMatchObject({
      error: expect.stringContaining("changed during the read"),
    });
  } finally {
    endChatRun(run);
  }
});

it("keeps ordinary-chat check evidence readable without inventing a findings route", async () => {
  register(harness().session, {
    check: async () => retainedTemplateCheck("world-7", { template_comparison: null }),
  });
  const controller = new AbortController();
  const run = beginChatRun(controller, "app-project");
  try {
    const result = await createDocxAgentTools({ signal: controller.signal })
      .check_docx_template.execute({ session_id: "session-1", template: "world-7" });
    const check = (result as { check: Record<string, unknown> }).check;
    expect(check).toMatchObject({
      check_id: "check-7",
      objectRead: {
        tool: "read_docx_template_check",
        arguments: { session_id: "session-1", operation: "status", check_id: "check-7" },
      },
      readBoundary: expect.stringContaining("Neither operation runs a new check"),
    });
    expect(check).not.toHaveProperty("findingsRead");
  } finally {
    endChatRun(run);
  }
});

it("refuses to attribute a completed baseline check to a newer live edit", async () => {
  const local = harness();
  const onTaskOperation = vi.fn(async () => {});
  let finish!: (result: { template: string; check: Record<string, unknown> }) => void;
  register(local.session, { onTaskOperation, check: () => new Promise((resolve) => { finish = resolve; }) });
  const checking = runTaskDocxOperation({ projectId: "app-project", workbenchProjectId: "paper-project", operationId: "check-intent" },
    "session-1", "check", { template: "world-7" });
  local.edit("p1", "User edited during the check");
  finish(retainedTemplateCheck("world-7", { check_id: "checked" }));
  await expect(checking).rejects.toThrow("changed while its saved baseline was being checked");
  expect(onTaskOperation).not.toHaveBeenCalled();
});

it("retains a completed task check after its generation is cancelled", async () => {
  const local = harness();
  let generation = 1;
  const beforeCommit = vi.fn(async () => {
    if (generation !== 1) throw new Error("This DOCX task execution is no longer active.");
  });
  const checkpoint = vi.fn(async () => {});
  const check = vi.fn(async ({ template }) => {
    generation = 2;
    return retainedTemplateCheck(template);
  });
  register(local.session, { check, onTaskOperation: checkpoint });

  await expect(runTaskDocxOperation({
    projectId: "app-project",
    workbenchProjectId: "paper-project",
    operationId: "completed-check",
    beforeCommit,
  }, "session-1", "check", { template: "world-v7" })).resolves.toMatchObject({
    operation: "check",
    ok: true,
    document: { baselineId: "baseline-1", sourceSha256: "a".repeat(64) },
    checkpoint: { status: "recorded" },
  });
  expect(generation).toBe(2);
  expect(beforeCommit).toHaveBeenCalledOnce();
  expect(checkpoint).toHaveBeenCalledOnce();
});
