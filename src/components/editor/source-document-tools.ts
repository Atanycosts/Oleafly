import type { DocumentEngineDescriptor } from "@/lib/tauri";
import { documentSettingsSource } from "./document-settings-source";

function isDocumentProject(projectKind: string): boolean {
  return projectKind !== "image" && projectKind !== "diagram";
}

export function documentInsightsAvailable(engine: DocumentEngineDescriptor, projectKind: string): boolean {
  return isDocumentProject(projectKind) && engine.capabilities.features.includes("document_index");
}

export function documentSettingsAvailable(engine: DocumentEngineDescriptor, mainDoc: string, projectKind: string): boolean {
  return isDocumentProject(projectKind) && engine.source_format !== "unknown" &&
    documentSettingsSource(engine.id)?.test(mainDoc) === true;
}
