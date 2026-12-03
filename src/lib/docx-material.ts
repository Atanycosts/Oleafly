import type { Editor, EditorSnapshot } from "@docx-editor.dev/core/contracts/editor";
import type { DocxSnapshot } from "./docx-session";
import { createMaterialDocument, type MaterialAnchor, type MaterialDocument } from "./material-surface";

export const DOCX_MATERIAL_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export interface DocxMaterialMetadata {
  projectId: string;
  documentId: string;
  title: string;
}

export interface DocxMaterialSelection {
  anchor: Extract<MaterialAnchor, { kind: "object" }>;
  quote: string;
}

export class DocxMaterialCaptureError extends Error {
  constructor() {
    super("The DOCX changed while its annotation copy was being prepared.");
    this.name = "DocxMaterialCaptureError";
  }
}

export interface CapturedDocxMaterial {
  document: MaterialDocument;
  sessionRevision: number;
}

export function readDocxMaterialSelection(
  editor: Pick<Editor, "query" | "snapshot">,
  snapshot: EditorSnapshot = editor.snapshot(),
): DocxMaterialSelection | null {
  if (snapshot.selectionCollapsed || !snapshot.selection) return null;
  const from = snapshot.selection.from;
  const to = snapshot.selection.to;
  if (!("paraId" in from) || !("paraId" in to) || from.paraId !== to.paraId) return null;
  const quote = editor.query({ type: "selectedText" });
  return {
    anchor: { kind: "object", id: from.paraId, ...(quote ? { label: quote } : {}) },
    quote,
  };
}

export async function captureWorkingDocxMaterial(input: {
  metadata: DocxMaterialMetadata;
  editor: { captureSnapshot(): DocxSnapshot };
  session: { revision(): number };
}): Promise<CapturedDocxMaterial> {
  const { revision: sessionRevision, bytes: captured } = input.editor.captureSnapshot();
  const bytes = await captured;
  if (input.session.revision() !== sessionRevision) throw new DocxMaterialCaptureError();
  const document = await createMaterialDocument(
    { ...input.metadata, path: null, kind: "docx" },
    { bytes, mediaType: DOCX_MATERIAL_MEDIA_TYPE },
  );
  if (input.session.revision() !== sessionRevision) throw new DocxMaterialCaptureError();
  return { document, sessionRevision };
}

export function captureRetainedDocxMaterial(
  metadata: DocxMaterialMetadata,
  bytes: Uint8Array,
): Promise<MaterialDocument> {
  return createMaterialDocument(
    { ...metadata, path: null, kind: "docx" },
    { bytes, mediaType: DOCX_MATERIAL_MEDIA_TYPE },
  );
}
