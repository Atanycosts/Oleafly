// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { LATEX_ENGINE } from "@/lib/document-engine";
import type { DocumentEngineDescriptor } from "@/lib/tauri";
import { useFilesStore } from "@/store/files";

const collectProjectInfoMock = vi.hoisted(() => vi.fn());

vi.mock("@oleafly/preview", () => ({
  registerPdfView: vi.fn(),
  clearPdfView: vi.fn(),
  gotoRect: vi.fn(),
  pageClickToBp: vi.fn(),
  setPdfLogger: vi.fn(),
}));

vi.mock("@/components/editor/project-info-data", () => ({
  collectProjectInfo: collectProjectInfoMock,
}));

import { AuthoringToolbarIconButton } from "./AuthoringToolbar";
import { EditorToolbar } from "./EditorToolbar";

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const SNAPSHOT = {
  root: "book.tex",
  fileCount: 3,
  unreadable: [],
  stats: {
    words: 11960,
    wordsInText: 11455,
    wordsInHeaders: 320,
    wordsOutsideText: 185,
    headers: 42,
    figures: 17,
    mathInline: 903,
    mathDisplayed: 128,
    characters: 81028,
    lines: 669,
  },
  selectionWords: null,
};

const TYPST_ENGINE: DocumentEngineDescriptor = {
  ...LATEX_ENGINE,
  id: "typst",
  source_format: "typst",
  main_document: "main.typ",
  source_extensions: ["typ"],
  capabilities: { ...LATEX_ENGINE.capabilities, formatting_profile: "typst" },
};

const MARKDOWN_ENGINE: DocumentEngineDescriptor = {
  ...LATEX_ENGINE,
  id: "markdown",
  source_format: "markdown",
  main_document: "main.md",
  source_extensions: ["md"],
  capabilities: {
    ...LATEX_ENGINE.capabilities,
    formatting_profile: "markdown",
    supports_synctex: false,
  },
};

const MODE_CASES = [
  ["LaTeX", "latex", "main.tex", LATEX_ENGINE],
  ["Typst", "typst", "main.typ", TYPST_ENGINE],
  ["Markdown", "markdown", "main.md", MARKDOWN_ENGINE],
] as const;

describe("EditorToolbar wysiwyg toggle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    collectProjectInfoMock.mockResolvedValue(SNAPSHOT);
    useFilesStore.setState({ engine: LATEX_ENGINE, engineLoaded: true, activePath: "main.tex" });
  });

  it.each(MODE_CASES)(
    "uses the same mode switch for %s when the host offers a visual surface",
    (_name, profile, path, engine) => {
      useFilesStore.setState({ engine, engineLoaded: true, activePath: path, mainDoc: path });
      const onModeChange = vi.fn();
      const { rerender } = render(
        <EditorToolbar profile={profile} mode="code" onModeChange={onModeChange} />,
      );
      const code = screen.getByLabelText("Switch to source view");
      expect(code).toHaveTextContent("Code");
      expect(code).toHaveAttribute("aria-pressed", "true");
      const visualBtn = screen.getByLabelText("Switch to WYSIWYG view");
      expect(visualBtn).toHaveTextContent("Visual");
      expect(visualBtn).toHaveAttribute("aria-pressed", "false");
      expect(screen.queryByRole("button", { name: "Split" })).not.toBeInTheDocument();

      fireEvent.click(code);
      expect(onModeChange).not.toHaveBeenCalled();
      fireEvent.click(visualBtn);
      expect(onModeChange).toHaveBeenCalledExactlyOnceWith("visual");
      rerender(<EditorToolbar profile={profile} mode="visual" onModeChange={onModeChange} />);
      fireEvent.click(screen.getByLabelText("Switch to WYSIWYG view"));
      expect(onModeChange).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByLabelText("Switch to source view"));
      expect(onModeChange).toHaveBeenLastCalledWith("code");
    },
  );

  it.each(MODE_CASES)(
    "omits the mode switch for %s when the host offers no visual surface",
    (_name, profile, path, engine) => {
      useFilesStore.setState({ engine, engineLoaded: true, activePath: path, mainDoc: path });
      render(<EditorToolbar profile={profile} mode="code" />);
      expect(screen.queryByLabelText("Switch to source view")).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Switch to WYSIWYG view")).not.toBeInTheDocument();
    },
  );

  it("places the mode switch ahead of undo, and the info button after the formatting controls", () => {
    render(<EditorToolbar profile="latex" mode="code" onModeChange={vi.fn()} />);
    const order = [
      screen.getByLabelText("Switch to source view"),
      screen.getByLabelText(/^Undo \(/u),
      screen.getByLabelText("Project info"),
    ];

    expect(
      order[0].compareDocumentPosition(order[1]) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      order[1].compareDocumentPosition(order[2]) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("keeps find and SyncTeX available in both modes", () => {
    useFilesStore.setState({
      projectKind: "",
      engineLoaded: true,
      engine: LATEX_ENGINE,
    });
    const { rerender } = render(
      <EditorToolbar profile="latex" mode="code" onModeChange={vi.fn()} />,
    );
    expect(screen.getByLabelText(/^Find \(/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Go to PDF (SyncTeX)")).toBeInTheDocument();

    rerender(<EditorToolbar profile="latex" mode="visual" onModeChange={vi.fn()} />);
    expect(screen.getByLabelText(/^Find \(/u)).toBeInTheDocument();
    expect(screen.getByLabelText("Go to PDF (SyncTeX)")).toBeInTheDocument();
    expect(screen.getByLabelText("Project info")).toBeInTheDocument();
  });

  it("counts the document only when the panel is opened", async () => {
    render(<EditorToolbar profile="latex" mode="code" />);
    expect(collectProjectInfoMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText("Project info"));

    expect(collectProjectInfoMock).toHaveBeenCalledOnce();
    expect(await screen.findByText("81,028")).toBeInTheDocument();
    expect(screen.getByText("book.tex · 3 files")).toBeInTheDocument();
  });

  it("breaks the word total down into text, headers, and outside-text rows", async () => {
    render(<EditorToolbar profile="latex" mode="code" />);
    fireEvent.click(screen.getByLabelText("Project info"));

    expect(await screen.findByText("11,960")).toBeInTheDocument();
    for (const label of ["In text", "In headers", "Outside text", "Figures", "Math displayed"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
  });

  it("adds a Selection row only when the editor has a selection", async () => {
    collectProjectInfoMock.mockResolvedValue({ ...SNAPSHOT, selectionWords: 12 });
    const { unmount } = render(
      <EditorToolbar profile="latex" mode="code" />,
    );
    fireEvent.click(screen.getByLabelText("Project info"));
    expect(await screen.findByText("Selection")).toBeInTheDocument();
    unmount();

    collectProjectInfoMock.mockResolvedValue(SNAPSHOT);
    render(<EditorToolbar profile="latex" mode="code" />);
    fireEvent.click(screen.getByLabelText("Project info"));
    await waitFor(() => expect(screen.getByText("Words")).toBeInTheDocument());
    expect(screen.queryByText("Selection")).not.toBeInTheDocument();
  });

  it("falls back to empty statistics when project counting fails", async () => {
    collectProjectInfoMock.mockRejectedValue(new Error("count failed"));
    render(<EditorToolbar profile="latex" mode="code" />);

    fireEvent.click(screen.getByLabelText("Project info"));

    await waitFor(() => expect(screen.getByText("Words")).toBeInTheDocument());
    expect(screen.getAllByText("0").length).toBeGreaterThan(1);
  });
});

describe("EditorToolbar focus", () => {
  it("keeps the caret where it was when a toolbar button is pressed", () => {
    const onClick = vi.fn();
    const probeTitle = "Undo probe";
    const probeChild = "undo";
    render(
      <AuthoringToolbarIconButton onClick={onClick} label={probeTitle}>
        <span>{probeChild}</span>
      </AuthoringToolbarIconButton>,
    );
    const button = screen.getByLabelText(probeTitle);

    expect(fireEvent.mouseDown(button)).toBe(false);
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("labels the toolbar so focus assertions can scope to it", () => {
    render(<EditorToolbar profile="latex" mode="code" />);
    expect(screen.getByRole("toolbar", { name: "Editing" })).toBeInTheDocument();
  });
});
