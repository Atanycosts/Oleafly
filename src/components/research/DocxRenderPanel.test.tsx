// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocxRender } from "@/lib/docx-render";
import en from "@/i18n/locales/en/researchTools.json" with { type: "json" };

const mocks = vi.hoisted(() => ({ ensure: vi.fn(), find: vi.fn(), pdf: vi.fn() }));
vi.mock("@/lib/docx-render", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/docx-render")>(),
  ensureDocxRender: mocks.ensure, findDocxRenderer: mocks.find, loadDocxPdf: mocks.pdf,
}));
import { DocxRenderPanel, savedDocxRenderQuery } from "./DocxRenderPanel";

const text = en.docx.render;
const PDF_ONE = Uint8Array.from([37, 80, 68, 70, 49]);
const PDF_TWO = Uint8Array.from([37, 80, 68, 70, 50]);
const PDF_FONT = Uint8Array.from([37, 80, 68, 70, 51]);
const record = (baseline = "baseline-1", bundleId = `render-${baseline}`): DocxRender => ({
  bundle_id: bundleId, baseline_id: baseline, registered_at: "2026-11-11T00:00:00Z",
  manifest: {
    source_sha256: "source", pdf_sha256: "pdf", page_count: 3,
    render_record: {
      report_version: "libreoffice-headless-1.2.0",
      renderer_engine: "LibreOffice",
      renderer_version: "26.8",
      renderer_path: "/opt/soffice",
    },
  },
});

type PanelState = { enabled: boolean; dirty: boolean; fontRevision: number; fontsReady: boolean; baselineId: string };

function mount(initial: Partial<PanelState> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onPreview = vi.fn();
  const props: PanelState = { enabled: true, dirty: false, fontRevision: 0, fontsReady: true, baselineId: "baseline-1", ...initial };
  const view = () => <QueryClientProvider client={client}>
    <DocxRenderPanel projectId="paper" baselineId={props.baselineId} dirty={props.dirty} fontRevision={props.fontRevision}
      fontsReady={props.fontsReady} enabled={props.enabled} onPreview={onPreview} />
  </QueryClientProvider>;
  const rendered = render(view());
  return {
    ...rendered,
    client,
    onPreview,
    update: (next: Partial<PanelState>) => {
      Object.assign(props, next);
      rendered.rerender(view());
    },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.find.mockResolvedValue("/opt/soffice");
  mocks.ensure.mockImplementation(async (_project: string, baseline: string) => record(baseline));
  mocks.pdf.mockImplementation(async (_project: string, render: DocxRender) =>
    render.baseline_id === "baseline-1" ? PDF_ONE : PDF_TWO);
});

describe("saved DOCX render panel", () => {
  it("does nothing until the controlled preview is enabled, then emits the rendered PDF", async () => {
    const panel = mount({ enabled: false });
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.pdf).not.toHaveBeenCalled();
    expect(screen.queryByTestId("docx-render-state")).not.toBeInTheDocument();

    panel.update({ enabled: true });
    await waitFor(() => expect(panel.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      projectId: "paper", render: record(), bytes: PDF_ONE, loading: false, error: null,
    })));
    expect(mocks.find).toHaveBeenCalledTimes(1);
    expect(mocks.ensure).toHaveBeenCalledExactlyOnceWith("paper", "baseline-1", "/opt/soffice", false);
    expect(mocks.pdf).toHaveBeenCalledExactlyOnceWith("paper", record());
    const state = screen.getByTestId("docx-render-state");
    expect(state).toHaveAttribute("data-state", "current");
    expect(state).toHaveTextContent(`${text.current} · 3 ${text.pages}`);
    expect(screen.getByRole("button", { name: text.regenerate })).toBeVisible();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByText("/opt/soffice")).not.toBeInTheDocument();
    expect(screen.queryByText(text.help)).not.toBeInTheDocument();
    expect(panel.onPreview.mock.lastCall?.[0]).not.toHaveProperty("stale");
    expect(panel.onPreview.mock.lastCall?.[0]).not.toHaveProperty("close");
  });

  it("shows only located defects from a retained layout", async () => {
    const saved = record();
    saved.manifest.layout = {
      method_version: "docx-render-layout-1.4.0",
      findings: [
        { code: "container_text_missing", reason: "Text missing.", pages: [2], severity: "warning", label: "header" },
        { code: "container_unverified", reason: "Text could not be located.", pages: [1], severity: "unverified" },
        { code: "section_furniture_parity_differs", reason: "Page numbering changed.", pages: [3], severity: "info" },
        { code: "floating_image_outside_page", reason: "Image off page.", pages: [3], severity: "warning" },
      ],
    };
    mocks.ensure.mockResolvedValue(saved);
    mount();

    const layout = await screen.findByTestId("docx-render-layout");
    fireEvent.click(within(layout).getByText(text.layoutFindings));
    expect(within(layout).getByRole("listitem")).toHaveTextContent(
      `Header · Pages 2 · ${en.docx.formatCandidate.layout.findings.container_text_missing}`,
    );
  });

  it("keeps conversion gated until native font bytes are ready", async () => {
    const panel = mount({ fontsReady: false });
    expect(mocks.find).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.pdf).not.toHaveBeenCalled();
    expect(screen.getByTestId("docx-render-busy")).toHaveAccessibleName(text.rendering);
    expect(screen.queryByTestId("docx-render-state")).not.toBeInTheDocument();
    expect(screen.queryByText(text.rendering)).not.toBeInTheDocument();
    expect(screen.queryByText(text.loading)).not.toBeInTheDocument();

    panel.update({ fontsReady: true });
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current"));
    expect(mocks.find).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("docx-render-busy")).not.toBeInTheDocument();
    expect(mocks.ensure).toHaveBeenCalledExactlyOnceWith("paper", "baseline-1", "/opt/soffice", false);
    expect(mocks.pdf).toHaveBeenCalledTimes(1);
  });

  it("labels unsaved edits and an earlier saved version without claiming either is current", async () => {
    const panel = mount();
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current"));

    panel.update({ dirty: true });
    expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "unsaved");
    expect(screen.getByTestId("docx-render-state")).toHaveTextContent(text.unsaved);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();

    panel.update({ dirty: false, enabled: false, baselineId: "baseline-2" });
    expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "old");
    expect(screen.getByTestId("docx-render-state")).toHaveTextContent(`${text.stale} · 3 ${text.pages}`);
    expect(mocks.ensure).toHaveBeenCalledTimes(1);
    expect(mocks.pdf).toHaveBeenCalledTimes(1);
  });

  it.each([
    { stage: "conversion", request: mocks.ensure, message: en.workspace.docxRender.renderFailed, pdfReads: 1 },
    { stage: "PDF read", request: mocks.pdf, message: en.workspace.docxRender.loadFailed, pdfReads: 2 },
  ])("keeps the previous PDF after a $stage failure and replaces it on retry", async ({ request, message, pdfReads }) => {
    const panel = mount();
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current"));

    request.mockRejectedValueOnce(new Error("Unavailable"));
    panel.update({ baselineId: "baseline-2" });
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "error"));
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    expect(screen.getByText(text.stale)).toBeVisible();
    expect(panel.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      render: record(), bytes: PDF_ONE, loading: false, error: message,
    }));
    expect(mocks.pdf).toHaveBeenCalledTimes(pdfReads);

    fireEvent.click(screen.getByRole("button", { name: text.refresh }));
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current"));
    expect(screen.queryByText(text.stale)).not.toBeInTheDocument();
    expect(panel.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      render: record("baseline-2"), bytes: PDF_TWO, loading: false, error: null,
    }));
    expect(mocks.ensure).toHaveBeenLastCalledWith("paper", "baseline-2", "/opt/soffice", false);
  });

  it("rechecks the render identity on a font revision while keeping the previous PDF during loading", async () => {
    const panel = mount();
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current"));

    let finish!: (result: DocxRender) => void;
    mocks.ensure.mockReturnValueOnce(new Promise<DocxRender>((resolve) => { finish = resolve; }));
    mocks.pdf.mockImplementation(async () => PDF_FONT);
    panel.update({ fontRevision: 1 });

    await waitFor(() => expect(mocks.ensure).toHaveBeenCalledWith(
      "paper", "baseline-1", "/opt/soffice", false,
    ));
    expect(screen.getByTestId("docx-render-busy")).toHaveAccessibleName(text.rendering);
    expect(screen.queryByTestId("docx-render-state")).not.toBeInTheDocument();
    expect(panel.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      render: record(), bytes: PDF_ONE, loading: true, error: null,
    }));

    await act(async () => finish(record("baseline-1", "render-after-font-refresh")));
    await waitFor(() => expect(panel.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      render: record("baseline-1", "render-after-font-refresh"), bytes: PDF_FONT, loading: false, error: null,
    })));
    expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current");
  });

  it("revalidates a saved preview on reopen at the same renderer path", async () => {
    const panel = mount();
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current"));
    panel.update({ enabled: false });
    const replacement = record("baseline-1", "render-updated-build");
    mocks.ensure.mockResolvedValueOnce(replacement);
    mocks.pdf.mockResolvedValueOnce(PDF_TWO);
    panel.update({ enabled: true });
    await waitFor(() => expect(panel.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      render: replacement, bytes: PDF_TWO, loading: false,
    })));
    expect(mocks.find).toHaveBeenCalledTimes(2);
    expect(mocks.ensure).toHaveBeenNthCalledWith(2, "paper", "baseline-1", "/opt/soffice", false);
  });

  it("regenerates the exact saved PDF and updates the saved render query", async () => {
    const panel = mount();
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "current"));

    let finish!: (result: DocxRender) => void;
    mocks.ensure.mockReturnValueOnce(new Promise<DocxRender>((resolve) => { finish = resolve; }));
    mocks.pdf.mockResolvedValueOnce(PDF_TWO);
    fireEvent.click(screen.getByRole("button", { name: text.regenerate }));
    await waitFor(() => expect(panel.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({ bytes: PDF_ONE, loading: true })));
    expect(mocks.ensure).toHaveBeenLastCalledWith("paper", "baseline-1", "/opt/soffice", true);

    const replacement = record("baseline-1", "regenerated");
    await act(async () => finish(replacement));
    await waitFor(() => expect(panel.onPreview).toHaveBeenLastCalledWith(expect.objectContaining({
      render: replacement, bytes: PDF_TWO, loading: false,
    })));
    expect(panel.client.getQueryData(savedDocxRenderQuery("paper", "baseline-1", 0).queryKey)).toEqual(replacement);
  });

  it("reports unavailable rendering capability without starting a conversion", async () => {
    mocks.find.mockResolvedValue(null);
    mount();
    await waitFor(() => expect(screen.getByTestId("docx-render-state")).toHaveAttribute("data-state", "unavailable"));
    expect(screen.getByTestId("docx-render-state")).toHaveTextContent(text.unavailable);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.pdf).not.toHaveBeenCalled();
  });
});
