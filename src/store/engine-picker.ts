import { create } from "zustand";
import type { ImportCompatFinding } from "@oleafly/latex";
import { readString, writeString } from "@/lib/local-storage";

export type EnginePickerSource = "compile-failure" | "manual";

interface EnginePickerRequest {
  readonly projectId: string;
  readonly source: EnginePickerSource;
  readonly findings: ImportCompatFinding[];
}

interface EnginePickerStore {
  request: EnginePickerRequest | null;
  openPicker: (projectId: string, source: EnginePickerSource, findings: ImportCompatFinding[]) => void;
  close: (request?: EnginePickerRequest) => void;
}

export const useEnginePickerStore = create<EnginePickerStore>((set) => ({
  request: null,
  openPicker: (projectId, source, findings) => set({ request: { projectId, source, findings } }),
  close: (request) => set((state) => !request || state.request === request ? { request: null } : state),
}));

const openingCompiles = new Set<string>();

export function expectEngineChoiceOnOpen(projectId: string): void {
  openingCompiles.add(projectId);
}

export function takeEngineChoiceOnOpen(projectId: string): boolean {
  return openingCompiles.delete(projectId);
}

const dismissKey = (projectId: string) => `oleafly.engineHint.${projectId}`;

export function engineHintDismissed(
  projectId: string,
  findings: ImportCompatFinding[],
): boolean {
  const stored = readString(dismissKey(projectId));
  if (stored === null) return false;
  const seen = new Set(stored.split(","));
  return findings.every((finding) => seen.has(finding.id));
}

export function dismissEngineHint(
  projectId: string,
  findings: ImportCompatFinding[],
): void {
  const previous = readString(dismissKey(projectId));
  const merged = new Set(previous ? previous.split(",").filter(Boolean) : []);
  for (const finding of findings) merged.add(finding.id);
  writeString(dismissKey(projectId), [...merged].sort((a, b) => Number(a > b) - Number(a < b)).join(","));
}
