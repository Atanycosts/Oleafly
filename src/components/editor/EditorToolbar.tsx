import { useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight, ChevronDown, ImagePlus, Package, Redo2, ScanSearch, Search, SeparatorHorizontal, SeparatorVertical, SlidersHorizontal, Undo2 } from "lucide-react";
import { AuthoringToolbar, AuthoringToolbarControls, AuthoringToolbarDivider, AuthoringToolbarIconButton } from "./AuthoringToolbar";
import { ProjectInfoButton } from "./ProjectInfo";
import { editorFind, editorRedo, editorUndo } from "./cm/controller";
import { useEditorHistory } from "./history-signal";
import { actionControl, codeIntelligence, sourceToolbarControls } from "./source-toolbar-controls";
import { documentSettingsAvailable, documentInsightsAvailable } from "./source-document-tools";
import { openLatexPackages } from "@/components/packages/open";
import { openTypstPackages } from "@/components/typst-packages/open";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { imageToLatex, imageToTypst } from "@/features/image-to-latex";
import { goToSyncTex } from "@/features/synctex";
import { useToolsImageReady } from "@/hooks/use-tools-image-ready";
import { engineSyncsPath, pathUsesEngineSource, type SourceLanguage } from "@/lib/document-engine";
import { isQuartoSourcePath } from "@/lib/notebook-engines";
import { useActiveFileReadOnly } from "@/lib/read-only-files";
import { cn, shortcut } from "@/lib/utils";
import type { MarkdownSplitLayout } from "@/lib/wysiwyg-mode";
import { useFilesStore } from "@/store/files";
import { useTypstDocumentPanelStore } from "@/store/typst-document-panels";

export type EditorMode = "code" | "visual" | "both";

interface EditorToolbarProps {
  profile: SourceLanguage;
  mode: EditorMode;
  onModeChange?: (mode: EditorMode) => void;
  splitLayout?: MarkdownSplitLayout;
  onSplitLayoutChange?: (layout: MarkdownSplitLayout) => void;
  canvas?: boolean;
}

function ModeSwitch({ mode, onModeChange, splitLayout, onSplitLayoutChange, canvas }: Readonly<{
  mode: EditorMode;
  onModeChange: NonNullable<EditorToolbarProps["onModeChange"]>;
  splitLayout: EditorToolbarProps["splitLayout"];
  onSplitLayoutChange: EditorToolbarProps["onSplitLayoutChange"];
  canvas: boolean;
}>) {
  const { t } = useTranslation(["editor"]);
  const modeButtonStyle = (active: boolean) => cn(
    "rounded-full px-2.5 py-1 transition-colors",
    active ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
  );
  return (
    <div data-tour="wysiwyg-toggle" className="flex h-7 shrink-0 items-center rounded-full bg-muted p-0.5 text-xs font-medium">
      <button
        type="button"
        onClick={() => mode !== "code" && onModeChange("code")}
        aria-label={t(($) => $.editor.toolbar.switchToSource)}
        aria-pressed={mode === "code"}
        className={modeButtonStyle(mode === "code")}
      >
        {t(($) => $.editor.toolbar.code)}
      </button>
      <button
        type="button"
        onClick={() => mode !== "visual" && onModeChange("visual")}
        aria-label={t(($) => $.editor.toolbar.switchToVisual)}
        aria-pressed={mode === "visual"}
        className={modeButtonStyle(mode === "visual")}
      >
        {canvas ? t(($) => $.editor.toolbar.canvas) : t(($) => $.editor.toolbar.visual)}
      </button>
      {onSplitLayoutChange && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-pressed={mode === "both"} className={cn("flex items-center gap-1", modeButtonStyle(mode === "both"))}>
              {t(($) => $.editor.toolbar.both)}
              <ChevronDown aria-hidden className="size-3" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={mode === "both" ? splitLayout : ""}>
              <DropdownMenuRadioItem value="stacked" className="gap-2" onSelect={() => onSplitLayoutChange("stacked")}>
                <SeparatorHorizontal aria-hidden className="size-4" />
                {t(($) => $.editor.toolbar.stacked)}
              </DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="split" className="gap-2" onSelect={() => onSplitLayoutChange("split")}>
                <SeparatorVertical aria-hidden className="size-4" />
                {t(($) => $.editor.toolbar.split)}
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

function SourceTranscription({ profile, children }: Readonly<{
  profile: "latex" | "typst";
  children: (control: ReturnType<typeof actionControl> | null) => ReactNode;
}>) {
  const { t } = useTranslation(["editor"]);
  const ready = useToolsImageReady();
  const input = useRef<HTMLInputElement>(null);
  const latex = profile === "latex";
  const id = latex ? "image-to-latex" : "image-to-typst";
  const transcribe = latex ? imageToLatex : imageToTypst;
  const control = ready ? actionControl(id, ImagePlus,
    latex ? t(($) => $.editor.toolbar.imageToLatex) : t(($) => $.editor.toolbar.imageToTypst),
    () => input.current?.click(),
    latex ? t(($) => $.editor.toolbar.imageToLatexTooltip) : t(($) => $.editor.toolbar.imageToTypstTooltip),
    id,
  ) : null;
  return <>
    {ready && <input
      key={profile}
      ref={input}
      data-testid={`${id}-input`}
      type="file"
      accept="image/*"
      className="hidden"
      onChange={(event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) void transcribe(file);
      }}
    />}
    {children(control)}
  </>;
}

export function EditorToolbar({ profile, mode, onModeChange, splitLayout, onSplitLayoutChange, canvas = false }: Readonly<EditorToolbarProps>) {
  const { t } = useTranslation(["editor"]);
  const engine = useFilesStore((state) => state.engine);
  const engineLoaded = useFilesStore((state) => state.engineLoaded);
  const activePath = useFilesStore((state) => state.activePath);
  const mainDoc = useFilesStore((state) => state.mainDoc);
  const projectKind = useFilesStore((state) => state.projectKind);
  const readOnly = useActiveFileReadOnly();
  const canvasActive = canvas && mode === "visual";
  const markdownVisual = profile === "markdown" && mode === "visual";
  const nativeSource = engineLoaded && engine.source_format === profile && pathUsesEngineSource(engine, activePath);
  const canEdit = !canvasActive && !readOnly;
  const diagram = !canvas && !isQuartoSourcePath(activePath);
  const citations = nativeSource && profile !== "markdown" && engine.capabilities.features.includes("citations");
  const navigation = nativeSource && profile !== "markdown" && engine.capabilities.features.includes("document_index")
    ? readOnly ? ["definition", "references"] as const : ["definition", "references", "rename"] as const
    : [];
  const insights = nativeSource && documentInsightsAvailable(engine, projectKind);
  const settings = nativeSource && canEdit && documentSettingsAvailable(engine, mainDoc, projectKind);
  const pdfSync = nativeSource && projectKind !== "image" && projectKind !== "diagram" && engineSyncsPath(engine, activePath);
  const history = useEditorHistory(markdownVisual);
  const controls = (transcription: ReturnType<typeof actionControl> | null) => (
    <AuthoringToolbarControls
      moreLabel={t(($) => $.editor.toolbar.moreOptions)}
      controls={canEdit
        ? sourceToolbarControls(t, { profile, markdownVisual, diagram, citations, navigation, transcription })
        : navigation.length > 0 ? [codeIntelligence(t, navigation)] : []}
    />
  );
  return (
    <AuthoringToolbar label={t(($) => $.editor.toolbar.authoring)} data-testid="editor-toolbar">
      {onModeChange && (
        <ModeSwitch mode={mode} onModeChange={onModeChange} splitLayout={splitLayout} onSplitLayoutChange={onSplitLayoutChange} canvas={canvas} />
      )}
      {!canvasActive && <>
        {onModeChange && <AuthoringToolbarDivider />}
        <div className="flex shrink-0 items-center gap-0.5">
          <AuthoringToolbarIconButton onClick={editorUndo} disabled={readOnly || !history.canUndo} label={t(($) => $.editor.toolbar.undo, { shortcut: shortcut("⌘Z") })}>
            <Undo2 aria-hidden />
          </AuthoringToolbarIconButton>
          <AuthoringToolbarIconButton onClick={editorRedo} disabled={readOnly || !history.canRedo} label={t(($) => $.editor.toolbar.redo, { shortcut: shortcut("⌘⇧Z") })}>
            <Redo2 aria-hidden />
          </AuthoringToolbarIconButton>
        </div>
        <AuthoringToolbarDivider />
        {canEdit && profile !== "markdown" ? <SourceTranscription profile={profile}>{controls}</SourceTranscription> : controls(null)}
      </>}
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {nativeSource && canEdit && profile === "latex" && (
          <AuthoringToolbarIconButton onClick={openLatexPackages} label={t(($) => $.editor.toolbar.latexPackages)}><Package aria-hidden /></AuthoringToolbarIconButton>
        )}
        {nativeSource && canEdit && profile === "typst" && (
          <AuthoringToolbarIconButton onClick={openTypstPackages} label={t(($) => $.editor.toolbar.typstPackages)}><Package aria-hidden /></AuthoringToolbarIconButton>
        )}
        {insights && (
          <AuthoringToolbarIconButton onClick={() => useTypstDocumentPanelStore.getState().openPanel("insights")} label={t(($) => $.editor.typstInsights.title)} data-testid="document-insights-button">
            <ScanSearch aria-hidden />
          </AuthoringToolbarIconButton>
        )}
        {settings && (
          <AuthoringToolbarIconButton onClick={() => useTypstDocumentPanelStore.getState().openPanel("settings")} label={t(($) => $.editor.typstSettings.title)} data-testid="document-settings-button">
            <SlidersHorizontal aria-hidden />
          </AuthoringToolbarIconButton>
        )}
        {nativeSource && !canvasActive && <ProjectInfoButton surface={markdownVisual ? "visual" : "source"} />}
        {!canvasActive && !markdownVisual && (
          <AuthoringToolbarIconButton onClick={editorFind} label={t(($) => $.editor.toolbar.find, { shortcut: shortcut("⌘F") })}><Search aria-hidden /></AuthoringToolbarIconButton>
        )}
        {pdfSync && <>
          <AuthoringToolbarDivider />
          <AuthoringToolbarIconButton onClick={goToSyncTex} label={profile === "typst" ? t(($) => $.editor.toolbar.goToPdfTypst) : t(($) => $.editor.toolbar.goToPdf)}>
            <ArrowRight aria-hidden />
          </AuthoringToolbarIconButton>
        </>}
      </div>
    </AuthoringToolbar>
  );
}
