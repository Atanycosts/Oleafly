import { isTauri } from "@tauri-apps/api/core";
import { bytesToBase64 } from "@/lib/base64";
import { pickSavePath } from "@/lib/native-file-dialog";
import { writeBytesFile } from "@/lib/tauri";

/** Use the application's picked-path grant for desktop copies. */
export type DocxDownloadResult =
  | { status: "saved"; path: string }
  | { status: "cancelled" }
  | { status: "download_requested" };

export function downloadDocxCopy(bytes: Uint8Array, filename: string): Promise<DocxDownloadResult> {
  return downloadWordFile(bytes, filename, "DOCX");
}

export function downloadSavedDocxPdf(bytes: Uint8Array, filename: string): Promise<DocxDownloadResult> {
  return downloadWordFile(bytes, `${filename.replace(/\.(docx|doc)$/i, "")}.pdf`, "PDF");
}

async function downloadWordFile(bytes: Uint8Array, filename: string, format: "DOCX" | "PDF"): Promise<DocxDownloadResult> {
  if (isTauri()) {
    const destination = await pickSavePath({ defaultPath: filename, filters: [{ name: format, extensions: [format.toLowerCase()] }] });
    if (!destination) return { status: "cancelled" };
    await writeBytesFile(destination, bytesToBase64(bytes), true);
    return { status: "saved", path: destination };
  }
  const type = format === "PDF" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return { status: "download_requested" };
}
