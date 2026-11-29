// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en/editor.json" with { type: "json" };
import { LATEX_ENGINE } from "@/lib/document-engine";
import type { DocumentEngineDescriptor } from "@/lib/tauri";
import { useFilesStore } from "@/store/files";
import { useTypstDocumentPanelStore } from "@/store/typst-document-panels";

vi.mock("@oleafly/preview", () => ({
  registerPdfView: vi.fn(),
  clearPdfView: vi.fn(),
  gotoRect: vi.fn(),
  pageClickToBp: vi.fn(),
  setPdfLogger: vi.fn(),
}));
vi.mock("@/components/editor/project-info-data", () => ({ collectProjectInfo: vi.fn() }));
vi.mock("@/features/image-to-latex", () => ({
  imageToLatexAvailable: vi.fn(async () => false),
  imageToLatex: vi.fn(async () => {}),
  imageToTypst: vi.fn(async () => {}),
}));

import { EditorToolbar } from "./EditorToolbar";

vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const initial = useFilesStore.getState();
const TYPST_ENGINE: DocumentEngineDescriptor = { ...LATEX_ENGINE, id: "typst", source_format: "typst", source_extensions: ["typ"] };
const MARKDOWN_ENGINE: DocumentEngineDescriptor = { ...LATEX_ENGINE, id: "markdown", source_format: "markdown", source_extensions: ["md"] };
const INSIGHTS_CASES = [
  ["LaTeX", "latex", "main.tex", LATEX_ENGINE],
  ["Typst", "typst", "main.typ", TYPST_ENGINE],
  ["Markdown", "markdown", "main.md", MARKDOWN_ENGINE],
] as const;
const insightsButton = () => screen.queryByRole("button", { name: en.typstInsights.title });

afterEach(() => {
  useFilesStore.setState({ engine: initial.engine, engineLoaded: initial.engineLoaded, projectKind: initial.projectKind, activePath: initial.activePath });
  useTypstDocumentPanelStore.getState().closePanel();
});

describe("Document insights toolbar buttons", () => {
  it.each(INSIGHTS_CASES)(
    "open the insights panel from the %s toolbar",
    (_name, profile, path, engine) => {
      useFilesStore.setState({ engine, engineLoaded: true, projectKind: "document", activePath: path });
      render(<EditorToolbar profile={profile} mode="code" />);
      fireEvent.click(insightsButton() as HTMLElement);
      expect(useTypstDocumentPanelStore.getState().panel).toBe("insights");
    },
  );

  it("are hidden for diagram projects and for files outside the engine", () => {
    useFilesStore.setState({ engine: LATEX_ENGINE, engineLoaded: true, projectKind: "diagram", activePath: "main.tex" });
    const { unmount } = render(<EditorToolbar profile="latex" mode="code" />);
    expect(insightsButton()).not.toBeInTheDocument();
    unmount();
    useFilesStore.setState({ engine: LATEX_ENGINE, engineLoaded: true, projectKind: "document", activePath: "notes.md" });
    const markdown = render(<EditorToolbar profile="markdown" mode="code" />);
    expect(insightsButton()).not.toBeInTheDocument();
    markdown.unmount();
  });
});
