import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DocxRender } from "./docx-render";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), request: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@/lib/journal-workbench", () => ({
  journalRequest: mocks.request,
  journalQuery: (path: string, query: Record<string, string>) => `${path}?${new URLSearchParams(query)}`,
}));
import { ensureDocxRender, loadDocxPdf, loadDocxRenders, renderDocxTrial } from "./docx-render";

const render: DocxRender = {
  bundle_id: "render-exact", baseline_id: "baseline-saved", registered_at: "2026-11-11T00:00:00Z",
  manifest: {
    source_sha256: "source", pdf_sha256: "pdf", page_count: 3,
    render_profile_id: "recipe",
    render_record: {
      report_version: "libreoffice-headless-1.3.0",
      renderer_engine: "LibreOffice",
      renderer_version: "26.8",
      renderer_path: "/opt/soffice",
      font_cache_sha256: "cache-current",
    },
  },
};
beforeEach(() => {
  vi.resetAllMocks();
});
describe("DOCX saved-version PDF", () => {
  it("asks Workbench to resolve the current recipe for the exact saved version", async () => {
    mocks.invoke.mockResolvedValue(render);
    expect(await ensureDocxRender("paper", "baseline-saved", "/opt/soffice")).toBe(render);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("journal_docx_render", {
      projectId: "paper", baselineId: "baseline-saved", executable: "/opt/soffice", force: false,
    });
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("forwards an explicit refresh to Workbench", async () => {
    mocks.invoke.mockResolvedValue(render);
    expect(await ensureDocxRender("paper", "baseline-saved", "/opt/soffice", true)).toBe(render);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("journal_docx_render", {
      projectId: "paper", baselineId: "baseline-saved", executable: "/opt/soffice", force: true,
    });
  });
  it("renders only the selected baseline and does not silently switch engines", async () => {
    mocks.invoke.mockRejectedValueOnce(new Error("LibreOffice conversion failed"));
    await expect(ensureDocxRender("paper", "baseline-saved", "/opt/soffice")).rejects.toThrow("conversion failed");
    expect(mocks.invoke).toHaveBeenCalledOnce();
  });
  it("refuses a completion for a different baseline", async () => {
    mocks.invoke.mockResolvedValue({ ...render, baseline_id: "unrelated" });
    await expect(ensureDocxRender("paper", "baseline-saved", "/opt/soffice")).rejects.toThrow("selected saved DOCX version");
  });
  it("lists retained renders for one baseline", async () => {
    mocks.request.mockResolvedValue({ derived_renders: [render] });
    expect(await loadDocxRenders("paper", "baseline-saved")).toEqual([render]);
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith("/api/derived-renders?project_id=paper&baseline_id=baseline-saved");
  });
  it("reads the exact retained bundle as binary data", async () => {
    mocks.invoke.mockResolvedValue(Uint8Array.from([37, 80, 68, 70]).buffer);
    expect(await loadDocxPdf("paper", render)).toEqual(Uint8Array.from([37, 80, 68, 70]));
    expect(mocks.invoke).toHaveBeenCalledWith("journal_docx_pdf", { projectId: "paper", baselineId: "baseline-saved", bundleId: "render-exact" });
  });
  it("submits exact candidate bytes to the trial and returns its manifest", async () => {
    const trial = { baseline_id: "baseline-saved", manifest: render.manifest };
    mocks.invoke.mockResolvedValue(trial);
    expect(await renderDocxTrial("paper", "baseline-saved", "/opt/soffice", Uint8Array.of(0, 1, 255))).toBe(trial);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith("journal_docx_render_trial", {
      projectId: "paper", baselineId: "baseline-saved", executable: "/opt/soffice", contentBase64: "AAH/",
    });
  });
});
