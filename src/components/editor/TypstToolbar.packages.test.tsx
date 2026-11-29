// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en/editor.json" with { type: "json" };
import { LATEX_ENGINE } from "@/lib/document-engine";
import { useFilesStore } from "@/store/files";

const opener = vi.hoisted(() => ({ openTypstPackages: vi.fn() }));

vi.mock("@/components/typst-packages/open", () => opener);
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
  imageToTypst: vi.fn(async () => {}),
  imageToLatex: vi.fn(async () => {}),
}));

import { EditorToolbar } from "./EditorToolbar";

describe("TypstToolbar packages button", () => {
  it("opens the Typst packages browser", () => {
    useFilesStore.setState({ engineLoaded: true, activePath: "main.typ", engine: { ...LATEX_ENGINE, id: "typst", source_format: "typst", source_extensions: ["typ"] } });
    render(<EditorToolbar profile="typst" mode="code" />);
    fireEvent.click(screen.getByRole("button", { name: en.toolbar.typstPackages }));
    expect(opener.openTypstPackages).toHaveBeenCalledOnce();
  });
});
