import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Ellipsis, History, MessageSquarePlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/ui/tooltip";

export type DocxMaterialView = "working" | "original" | "compare";

interface Props {
  view: DocxMaterialView;
  onViewChange(view: DocxMaterialView): void;
  onOpenVersions(): void;
  selectionAvailable: boolean;
  disabled?: boolean;
  showAnnotation?: boolean;
  children?: ReactNode;
  onAnnotateWhole(): Promise<void>;
  onAnnotateSelection(): Promise<void>;
}

export function DocxMaterialTools({
  view,
  onViewChange,
  onOpenVersions,
  selectionAvailable,
  disabled = false,
  showAnnotation = true,
  onAnnotateWhole,
  onAnnotateSelection,
  children,
}: Readonly<Props>) {
  const { t } = useTranslation(["editor", "researchTools"]);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function capture(action: () => Promise<void>) {
    setCapturing(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCapturing(false);
    }
  }

  const annotation = selectionAvailable ? t(($) => $.editor.materials.annotateSelection) : t(($) => $.editor.materials.annotateWhole);
  const more = t(($) => $.researchTools.docx.more);
  return <>
    {showAnnotation && <Tooltip label={annotation}>
      <Button type="button" size="icon" className="size-8" variant="ghost" disabled={disabled || capturing}
        aria-label={annotation} onMouseDown={(event) => event.preventDefault()}
        onClick={() => void capture(selectionAvailable ? onAnnotateSelection : onAnnotateWhole)}>
        <MessageSquarePlus />
      </Button>
    </Tooltip>}
    <DropdownMenu>
      <Tooltip label={more}>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="icon" className="size-8" variant="ghost" aria-label={more} data-testid="docx-more">
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end">
        {children}
        {showAnnotation && selectionAvailable && <DropdownMenuItem disabled={disabled || capturing} onSelect={() => void capture(onAnnotateWhole)}>
          <MessageSquarePlus className="size-4" />{t(($) => $.editor.materials.annotateWhole)}
        </DropdownMenuItem>}
        <DropdownMenuItem disabled={disabled} onSelect={onOpenVersions} data-testid="docx-open-versions">
          <History className="size-4" />{t(($) => $.researchTools.docx.versions)}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={view} onValueChange={(value) => onViewChange(value as DocxMaterialView)}>
          <DropdownMenuRadioItem value="working" disabled={disabled}>{t(($) => $.editor.materials.docxWorking)}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="original" disabled={disabled}>{t(($) => $.editor.materials.docxOriginal)}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="compare" disabled={disabled}>{t(($) => $.editor.materials.docxCompare)}</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
    {error && <span role="alert" className="max-w-80 text-xs text-destructive">{error}</span>}
  </>;
}
