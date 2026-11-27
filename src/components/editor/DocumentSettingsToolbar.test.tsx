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
const TYPST_ENGINE: DocumentEngineDescriptor = { ...LATEX_ENGINE, id: "typst", source_format: "typst", main_document: "main.typ", source_extensions: ["typ"] };
const MARKDOWN_ENGINE: DocumentEngineDescriptor = { ...LATEX_ENGINE, id: "markdown", source_format: "markdown", source_extensions: ["md"] };
const SETTINGS_CASES = [
  ["LaTeX", "latex", "main.tex", LATEX_ENGINE],
  ["Typst", "typst", "main.typ", TYPST_ENGINE],
  ["Markdown", "markdown", "main.md", MARKDOWN_ENGINE],
] as const;
const settingsButton = () => screen.queryByRole("button", { name: en.typstSettings.title });
const follows = (first: HTMLElement, second: HTMLElement) =>
  Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);

afterEach(() => {
  useFilesStore.setState({ engine: initial.engine, engineLoaded: initial.engineLoaded, projectKind: initial.projectKind, activePath: initial.activePath, mainDoc: initial.mainDoc });
  useTypstDocumentPanelStore.getState().closePanel();
});

describe("Document settings toolbar buttons", () => {
  it.each(SETTINGS_CASES)(
    "open the settings panel from the %s toolbar",
    (_name, profile, path, engine) => {
      useFilesStore.setState({ engine, engineLoaded: true, projectKind: "document", activePath: path, mainDoc: path });
      render(<EditorToolbar profile={profile} mode="code" />);
      fireEvent.click(settingsButton() as HTMLElement);
      expect(useTypstDocumentPanelStore.getState().panel).toBe("settings");
    },
  );

  it("sit after Packages and Insights on the LaTeX toolbar", () => {
    useFilesStore.setState({ engine: LATEX_ENGINE, engineLoaded: true, projectKind: "document", activePath: "main.tex", mainDoc: "main.tex" });
    render(<EditorToolbar profile="latex" mode="code" />);
    const packages = screen.getByRole("button", { name: en.toolbar.latexPackages });
    const insights = screen.getByRole("button", { name: en.typstInsights.title });
    const settings = settingsButton() as HTMLElement;
    expect(follows(packages, insights)).toBe(true);
    expect(follows(insights, settings)).toBe(true);
  });
});
