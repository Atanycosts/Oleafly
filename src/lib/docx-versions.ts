import { readZip } from "@docx-editor.dev/core/store";
import { journalQuery, journalRequest } from "@/lib/journal-workbench";
import type { DocxSource } from "@/lib/docx-workbench";

export interface DocxVersionRecord {
  project_id: string;
  baseline_id: string;
  source_sha256: string;
  created_at: string;
  source_kind: "initial_import" | "trusted_rebaseline";
  confirmation_reason: string;
}

export interface DocxVersion {
  record: DocxVersionRecord;
  number: number;
}

export interface DocxVersionPreview {
  version: DocxVersion;
  source: DocxSource;
  originalSha256: string | null | undefined;
}

export async function loadDocxVersions(projectId: string): Promise<{ current: string; versions: DocxVersion[] }> {
  const { project, baseline, baselines } = await journalRequest<{
    project: { project_id: string; baseline_id: string };
    baseline: DocxVersionRecord;
    baselines: DocxVersionRecord[];
  }>(journalQuery("/api/manuscript", { project_id: projectId, baseline_id: "current" }));
  if (project.project_id !== projectId || baseline.baseline_id !== project.baseline_id ||
    baselines.at(-1)?.baseline_id !== baseline.baseline_id || baselines.some((entry) => entry.project_id !== projectId)) {
    throw new Error("Workbench returned versions for a different manuscript or current baseline.");
  }
  return { current: baseline.baseline_id, versions: baselines.map((record, index) => ({ record, number: index + 1 })) };
}

export const docxRestoreReason = (id: string) => `Restored retained Oleafly DOCX baseline ${id}.`;

export function docxVersionAction(record: DocxVersionRecord) {
  const reason = record.confirmation_reason.replace(/^Captured from the [^:]+ surface: /, "");
  if (record.source_kind === "initial_import") return { kind: "imported" } as const;
  if (reason.startsWith("User saved the Oleafly DOCX working copy at session revision ")) return { kind: "saved" } as const;
  if (reason.startsWith("Adopted isolated DOCX format candidate ")) return { kind: "adopted" } as const;
  const restored = /^Restored retained Oleafly DOCX baseline (.+)\.$/.exec(reason);
  return restored ? { kind: "restored", baselineId: restored[1] } as const : { kind: "updated" } as const;
}

function partScope(name: string) {
  const part = name.replace(/^\//, "");
  if (part === "word/document.xml") return "document";
  if (/^word\/(header|footer)[^/]*\.xml$/.test(part)) return "headersFooters";
  if (/^word\/(footnotes|endnotes)\.xml$/.test(part)) return "notes";
  if (/^word\/comments[^/]*\.xml$/.test(part)) return "comments";
  if (/^word\/(media|charts|drawings|diagrams|embeddings)\//.test(part)) return "assets";
  if (/^word\/(styles(?:WithEffects)?|numbering|fontTable)\.xml$/.test(part) || part.startsWith("word/theme/")) return "styles";
  return "other";
}

export function compareDocxVersions(current: Uint8Array, selected: Uint8Array) {
  const before = readZip(current);
  const after = readZip(selected);
  if (!before.ok || !after.ok) return null;
  const changed = new Set<ReturnType<typeof partScope>>();
  for (const [name, bytes] of before.entries) {
    const next = after.entries.get(name);
    if (!next || bytes.length !== next.length || bytes.some((byte, index) => byte !== next[index])) changed.add(partScope(name));
  }
  for (const name of after.entries.keys()) {
    if (!before.entries.has(name)) changed.add(partScope(name));
  }
  return [...changed];
}
