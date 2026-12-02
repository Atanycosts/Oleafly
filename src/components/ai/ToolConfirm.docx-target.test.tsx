// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  revealDocxWorkspaceTarget: vi.fn(async () => {}),
  gotoLine: vi.fn(),
  openFile: vi.fn(async () => {}),
}));

vi.mock("@/features/equation-export", () => ({
  equationToSvgDocument: async () => '<svg viewBox="0 0 1 1"><path d="M0 0 L1 1" /></svg>',
}));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => false, invoke: vi.fn() }));
vi.mock("@/lib/docx-agent-host", () => ({
  revealDocxWorkspaceTarget: mocks.revealDocxWorkspaceTarget,
}));
vi.mock("@/components/editor/cm/controller", () => ({ gotoLine: mocks.gotoLine }));
vi.mock("@/components/editor/diff/InlineDiffPreview", () => ({
  InlineDiffPreview: ({
    path,
    oldText,
    newText,
    scrollToLine,
  }: {
    path: string;
    oldText: string;
    newText: string;
    scrollToLine?: number;
  }) => (
    <pre
      data-testid="inline-diff"
      data-path={path}
      data-scroll-line={scrollToLine}
    >{`${oldText} -> ${newText}`}</pre>
  ),
}));

import type { DocxApprovalTarget, ToolApprovalRequest } from "@oleafly/ai-tools";
import enAi from "@/i18n/locales/en/ai.json" with { type: "json" };
import { useFilesStore } from "@/store/files";
import { ToolConfirm } from "./ToolConfirm";

const approval = enAi.approval;
const locateLabel = (name: string) => approval.locateInWordTitled.replace("{{name}}", name);

function docxRequest(
  docxTarget: DocxApprovalTarget,
  diff?: { oldText: string; newText: string },
): ToolApprovalRequest {
  return {
    tool: "replace_docx_text_range",
    summary: "Edit the Word document",
    docxTarget,
    ...(diff ? { diff } : {}),
  };
}

beforeEach(() => {
  mocks.revealDocxWorkspaceTarget.mockClear();
  mocks.gotoLine.mockClear();
  mocks.openFile.mockClear();
  useFilesStore.setState({
    projectId: "app",
    activePath: null,
    openFile: mocks.openFile,
  } as never);
});

describe("ToolConfirm Word target", () => {
  it("shows one Word target and the actual change, then locates only when asked", async () => {
    const req = docxRequest(
      {
        projectId: "app",
        sessionId: "s1",
        title: "Manuscript A",
        filename: "manuscript.docx",
        paragraphRef: "p1",
        revision: 2,
      },
      { oldText: "Old paragraph", newText: "New paragraph" },
    );
    vi.useFakeTimers();
    try {
      render(
        <ToolConfirm
          req={req}
          onApprove={vi.fn()}
          onReject={vi.fn()}
          onApproveWordTurn={vi.fn()}
        />,
      );
      await act(async () => vi.runOnlyPendingTimersAsync());
    } finally {
      vi.useRealTimers();
    }

    expect(screen.getByTestId("tool-confirm-docx-target")).toHaveTextContent("Manuscript A");
    expect(screen.getByRole("button", { name: locateLabel("Manuscript A") })).toBeInTheDocument();
    const changes = screen.getByTestId("docx-text-review");
    expect(changes.querySelector("del")).toHaveTextContent("Old");
    expect(changes.querySelector("ins")).toHaveTextContent("New");
    expect(changes).toHaveTextContent("paragraph");
    expect(screen.queryByTestId("inline-diff")).not.toBeInTheDocument();
    expect(screen.getByTestId("tool-confirm-docx-paragraph")).toHaveTextContent("p1");
    expect(screen.getByTestId("tool-confirm-docx-paragraph")).not.toBeVisible();
    expect(screen.queryByText(req.summary)).toBeNull();
    expect(screen.queryByText(req.tool)).toBeNull();
    expect(screen.queryByText("manuscript.docx")).toBeNull();
    expect(screen.queryByText(approval.firstChange.replace("{{line}}", "1"))).toBeNull();
    expect(screen.queryByText(approval.line.replace("{{line}}", "1"))).toBeNull();

    expect(mocks.revealDocxWorkspaceTarget).not.toHaveBeenCalled();
    expect(mocks.openFile).not.toHaveBeenCalled();
    expect(mocks.gotoLine).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: locateLabel("Manuscript A") }));
    await waitFor(() => {
      expect(mocks.revealDocxWorkspaceTarget).toHaveBeenCalledWith({
        projectId: "app",
        sessionId: "s1",
        paragraphRef: "p1",
        sessionRevision: 2,
      });
    });
  });

  it("shows original document math and the proposed preview with a single Apply button", async () => {
    const onApprove = vi.fn();
    const req: ToolApprovalRequest = {
      tool: "write_docx_equation", summary: "Edit native math",
      docxTarget: { projectId: "app", sessionId: "s1", filename: "paper.docx", paragraphRef: "p1", revision: 2 },
      equationReview: { before: { kind: "document", text: "(a)/(b)", display: true },
        after: { latex: "\\frac{a}{c}", display: true }, adoptSource: true },
    };
    render(<ToolConfirm req={req} wordPresentation="workspace" onApprove={onApprove} onReject={vi.fn()} />);

    expect(screen.getByTestId("docx-equation-before")).toHaveTextContent("(a)/(b)");
    const after = screen.getByTestId("docx-equation-after");
    expect(after).toHaveTextContent("\\frac{a}{c}");
    await waitFor(() => expect(after.querySelector("svg")).toBeInTheDocument());
    expect(screen.queryByTestId("inline-diff")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: approval.wordTurn.once }));
    expect(onApprove).toHaveBeenCalledOnce();
  });

  it.each([
    {
      missing: "project",
      docxTarget: { sessionId: "s1", filename: "paper.docx", paragraphRef: "p1", revision: 2 },
    },
    {
      missing: "session",
      docxTarget: { projectId: "app", filename: "paper.docx", paragraphRef: "p1", revision: 2 },
    },
    {
      missing: "revision",
      docxTarget: { projectId: "app", sessionId: "s1", filename: "paper.docx", paragraphRef: "p1" },
    },
  ])("keeps the Word target visible when $missing is missing", ({ docxTarget }) => {
    render(
      <ToolConfirm
        req={docxRequest(docxTarget)}
        onApprove={vi.fn()}
        onReject={vi.fn()}
      />,
    );

    expect(screen.getByTestId("tool-confirm-docx-target")).toHaveTextContent("paper.docx");
    expect(screen.getByTestId("tool-confirm-docx-paragraph")).toHaveTextContent("p1");
    expect(screen.queryByRole("button", { name: locateLabel("paper.docx") })).toBeNull();
  });

  it.each([
    {
      tool: "save_docx_document",
      summary: "Save working copy revision 12",
      action: "save",
      revision: 12,
      template: null,
    },
    {
      tool: "check_docx_template",
      summary: "Check the saved Word working copy against template unrelated-summary-value",
      action: "check",
      revision: undefined,
      template: "world-v7",
    },
    {
      tool: "export_docx_document",
      summary: "Export the Word working copy",
      action: "export",
      revision: undefined,
      template: null,
    },
  ] as const)(
    "shows the $action action and draft without exposing internal identifiers",
    ({ tool, summary, action, revision, template }) => {
      const copy = approval.wordActions[action];
      render(
        <ToolConfirm
          req={{
            tool,
            summary,
            docxTarget: {
              projectId: "app",
              sessionId: "s1",
              title: "Manuscript A",
              filename: "manuscript.docx",
              ...(revision === undefined ? {} : { revision }),
              ...(template === null ? {} : { templateVersionId: template }),
            },
          }}
          onApprove={vi.fn()}
          onReject={vi.fn()}
        />,
      );

      const dialog = screen.getByRole("alertdialog", { name: copy.confirm });
      expect(within(dialog).getByText(copy.title)).toBeVisible();
      expect(within(dialog).getByTestId("tool-confirm-docx-target")).toHaveTextContent(
        "Manuscript A",
      );
      expect(within(dialog).getByRole("button", { name: copy.confirm })).toBeVisible();
      expect(within(dialog).getByTestId("tool-confirm-docx-action")).toHaveTextContent(
        copy.detail,
      );
      expect(within(dialog).queryByText(summary)).toBeNull();
      expect(within(dialog).queryByTestId("tool-confirm-approve-word-turn")).toBeNull();
      expect(within(dialog).queryByText(/\b12\b/)).toBeNull();
      if (template) expect(dialog).not.toHaveTextContent(template);
      expect(within(dialog).queryByTestId("tool-confirm-docx-template")).toBeNull();
    },
  );

  it("keeps one primary, one scoped turn choice, decline and locate", async () => {
    const req = docxRequest({
      projectId: "app",
      sessionId: "s1",
      title: "Manuscript A",
      filename: "manuscript.docx",
      paragraphRef: "p1",
      revision: 2,
    });
    const { rerender } = render(
      <ToolConfirm req={req} onApprove={vi.fn()} onReject={vi.fn()} />,
    );

    expect(screen.queryByText(approval.wordTurn.scope)).toBeNull();
    expect(screen.queryByText(approval.wordTurn.scopeShort)).toBeNull();
    expect(screen.getByRole("button", { name: approval.approve })).toBeVisible();
    expect(screen.queryByTestId("tool-confirm-approve-word-turn")).toBeNull();

    rerender(
      <ToolConfirm
        req={req}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onApproveWordTurn={vi.fn()}
      />,
    );

    expect(screen.getByText(approval.wordTurn.scopeShort)).toBeVisible();
    expect(screen.queryByText(approval.wordTurn.scope)).toBeNull();
    expect(screen.getByRole("button", { name: approval.wordTurn.grant })).toBeVisible();
    expect(screen.getByRole("button", { name: approval.wordTurn.once })).toBeVisible();

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getAllByRole("button")).toHaveLength(4);
    expect(within(dialog).getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent?.trim()))
      .toEqual([
        locateLabel("Manuscript A"),
        approval.reject,
        approval.wordTurn.grant,
        approval.wordTurn.once,
      ]);

    fireEvent.mouseEnter(screen.getByTestId("tool-confirm-approve-word-turn").parentElement as HTMLElement);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(approval.wordTurn.scope);
  });
});
