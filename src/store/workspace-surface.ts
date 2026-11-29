import { create } from "zustand";
import { useSettingsStore } from "@/store/settings";

export type WorkspaceSurface = "files" | "word" | "journal" | "material";

export interface JournalDocumentTarget {
  appProjectId: string;
  manuscriptId: string;
  versionId: string | null;
  checkId?: string;
}

function revealWorkspace() {
  if (useSettingsStore.getState().workspaceHidden) {
    useSettingsStore.setState({ workspaceHidden: false });
  }
}

/** Navigation only. Document sessions remain owned by their existing stores. */
export const useWorkspaceSurfaceStore = create<{
  active: WorkspaceSurface;
  journalOpen: boolean;
  journalDocument: JournalDocumentTarget | null;
  journalSidebarTarget: HTMLElement | null;
  journalBusy: boolean;
  showFiles(): void;
  showWord(): void;
  showMaterial(): void;
  openJournal(document?: JournalDocumentTarget): void;
  settleJournalDocument(document: JournalDocumentTarget): void;
  closeJournal(): void;
  setJournalSidebarTarget(target: HTMLElement | null): void;
  setJournalBusy(busy: boolean): void;
}>((set) => ({
  active: "files",
  journalOpen: false,
  journalDocument: null,
  journalSidebarTarget: null,
  journalBusy: false,
  showFiles: () => { revealWorkspace(); set({ active: "files" }); },
  showWord: () => { revealWorkspace(); set({ active: "word" }); },
  showMaterial: () => { revealWorkspace(); set({ active: "material" }); },
  openJournal: (document) => {
    revealWorkspace();
    set({ active: "journal", journalOpen: true, ...(document ? { journalDocument: document } : {}) });
  },
  settleJournalDocument: (document) => set((state) => state.journalDocument === document ? { journalDocument: null } : state),
  closeJournal: () => set((state) => ({ journalOpen: false, journalDocument: null, active: state.active === "journal" ? "files" : state.active })),
  setJournalSidebarTarget: (journalSidebarTarget) => set({ journalSidebarTarget }),
  setJournalBusy: (journalBusy) => set({ journalBusy }),
}));
