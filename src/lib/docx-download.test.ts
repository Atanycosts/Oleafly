// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ isTauri: vi.fn(), pick: vi.fn(), write: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ isTauri: mocks.isTauri }));
vi.mock("@/lib/native-file-dialog", () => ({ pickSavePath: mocks.pick }));
vi.mock("@/lib/tauri", () => ({ writeBytesFile: mocks.write }));
import { downloadDocxCopy, downloadSavedDocxPdf } from "./docx-download";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isTauri.mockReturnValue(true);
  mocks.pick.mockResolvedValue("/chosen/recovery.docx");
});

it("exports exact recovery bytes through the existing native save grant", async () => {
  await expect(downloadDocxCopy(Uint8Array.from([80, 75, 0, 255]), "recovered.docx"))
    .resolves.toEqual({ status: "saved", path: "/chosen/recovery.docx" });
  expect(mocks.pick).toHaveBeenCalledWith({ defaultPath: "recovered.docx", filters: [{ name: "DOCX", extensions: ["docx"] }] });
  expect(mocks.write).toHaveBeenCalledWith("/chosen/recovery.docx", "UEsA/w==", true);
});

it("exports the saved PDF as a separate file using the same save grant", async () => {
  mocks.pick.mockResolvedValueOnce("/chosen/paper.pdf");
  await expect(downloadSavedDocxPdf(new TextEncoder().encode("%PDF-"), "paper.DOCX"))
    .resolves.toEqual({ status: "saved", path: "/chosen/paper.pdf" });
  expect(mocks.pick).toHaveBeenCalledWith({ defaultPath: "paper.pdf", filters: [{ name: "PDF", extensions: ["pdf"] }] });
  expect(mocks.write).toHaveBeenCalledWith("/chosen/paper.pdf", "JVBERi0=", true);
});

it("leaves recovery bytes untouched when the save dialog is cancelled or writing fails", async () => {
  const bytes = Uint8Array.from([80, 75, 9, 9]);
  mocks.pick.mockResolvedValueOnce(null);
  await expect(downloadDocxCopy(bytes, "recovered.docx")).resolves.toEqual({ status: "cancelled" });
  expect(mocks.write).not.toHaveBeenCalled();
  mocks.write.mockRejectedValueOnce(new Error("disk unavailable"));
  await expect(downloadDocxCopy(bytes, "recovered.docx")).rejects.toThrow("disk unavailable");
  expect([...bytes]).toEqual([80, 75, 9, 9]);
});

it("reports a browser download request without claiming the file was saved", async () => {
  mocks.isTauri.mockReturnValue(false);
  const createUrl = vi.fn(() => "blob:docx-copy");
  const revokeUrl = vi.fn();
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  vi.stubGlobal("URL", { createObjectURL: createUrl, revokeObjectURL: revokeUrl });
  vi.useFakeTimers();
  try {
    await expect(downloadDocxCopy(Uint8Array.from([80, 75]), "working.docx"))
      .resolves.toEqual({ status: "download_requested" });
    expect(click).toHaveBeenCalledOnce();
    expect(mocks.write).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(revokeUrl).toHaveBeenCalledWith("blob:docx-copy");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    click.mockRestore();
  }
});
