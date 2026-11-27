import { i18n } from "@/i18n";
import { decodeAppError, describeError } from "@/lib/app-error";
import { logError } from "@/lib/log";
import { toast } from "@/lib/toast";
import { setTypstProjectOptions, type TypstOptionsUpdate } from "@/lib/typst-options";
import { typstLivePreviewWanted, useCompileStore } from "@/store/compile";
import { engineSwitchToastKey, useFilesStore } from "@/store/files";
import { useTypstVariantStore } from "@/store/typst-variant";

function compileUnlessWatched(): void {
  if (!typstLivePreviewWanted()) void useCompileStore.getState().recompile();
}

export async function applyTypstCompileOptions(update: TypstOptionsUpdate): Promise<void> {
  const files = useFilesStore.getState();
  const { projectId } = files;
  if (!projectId || files.engine.id !== "typst") return;
  const current = () => {
    const active = useFilesStore.getState();
    return active.projectId === projectId && active.engine.id === "typst";
  };
  try {
    await setTypstProjectOptions(projectId, update);
    if (!current()) return;
    await files.refreshEngine();
    if (current()) compileUnlessWatched();
  } catch (error) {
    void logError("save Typst compile options", error);
    if (!current()) return;
    const fallback =
      update.reproducible === undefined
        ? i18n.t(($) => $.shell.compile.typstFonts.saveFailed)
        : i18n.t(($) => $.shell.compile.typstBuild.saveFailed);
    toast.errorUnique(engineSwitchToastKey(projectId), decodeAppError(error) ? describeError(error) : fallback);
  }
}

export function chooseTypstVariant(variant: string | null): void {
  const projectId = useFilesStore.getState().projectId;
  if (!projectId) return;
  useTypstVariantStore.getState().select(projectId, variant);
  compileUnlessWatched();
}
