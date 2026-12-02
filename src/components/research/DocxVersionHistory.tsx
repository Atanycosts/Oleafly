import { useEffect, useMemo, useState } from "react";
import { RotateCcw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { compareDocxVersions, docxVersionAction, loadDocxVersions, type DocxVersion, type DocxVersionPreview } from "@/lib/docx-versions";
import { formatDateTime } from "@/lib/intl";

interface Props {
  projectId: string;
  baselineId: string;
  observedBaselineId?: string;
  currentBytes: Uint8Array | null;
  currentSha256: string;
  selected: DocxVersion | null;
  preview: DocxVersionPreview | null;
  previewError: string | null;
  restoreBlocked: "dirty" | "busy" | null;
  onSelect(version: DocxVersion): void;
  onRestore(preview: DocxVersionPreview): void;
}

export function DocxVersionHistory({ projectId, baselineId, observedBaselineId, currentBytes, currentSha256, selected, preview,
  previewError, restoreBlocked, onSelect, onRestore }: Readonly<Props>) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.versionHistory, { returnObjects: true });
  const [listing, setListing] = useState<Awaited<ReturnType<typeof loadDocxVersions>> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setListing(null);
    setLoadFailed(false);
    void loadDocxVersions(projectId).then((value) => {
      if (active) setListing(value);
    }).catch(() => { if (active) setLoadFailed(true); });
    return () => { active = false; };
  }, [baselineId, observedBaselineId, projectId, reload]);

  const isCurrent = listing?.current === baselineId;
  const scopes = useMemo(() => {
    if (!isCurrent || !preview || !currentBytes) return null;
    if (preview.source.source_sha256 === currentSha256) return [];
    return compareDocxVersions(currentBytes, preview.source.bytes);
  }, [currentBytes, currentSha256, isCurrent, preview]);

  const versionNumber = (number: number) => t(($) => $.researchTools.docx.versionHistory.number, { number });
  const actionLabel = (record: DocxVersion["record"]) => {
    const action = docxVersionAction(record);
    if (action.kind !== "restored") return text[action.kind];
    const origin = listing?.versions.find(({ record: retained }) => retained.baseline_id === action.baselineId);
    return origin ? t(($) => $.researchTools.docx.versionHistory.restoredFrom, { number: origin.number }) : text.restored;
  };
  const restoreHelp = !isCurrent ? text.newBaseline
    : preview?.originalSha256 === undefined ? text.sourceChanged
    : restoreBlocked === "dirty" ? text.saveFirst
    : restoreBlocked === "busy" ? text.busy : null;

  return <section className="space-y-3" data-testid="docx-version-history">
    {preview && <div className="space-y-2 border-b pb-3 text-xs">
      <p className="font-medium">{text.comparison}</p>
      {scopes && scopes.length > 0
        ? <p data-testid="docx-version-changed-scope" className="text-muted-foreground">{scopes.map((scope) => text.parts[scope]).join(" · ")}</p>
        : <p className="text-muted-foreground">{scopes ? text.partsMatch : text.scopeUnavailable}</p>}
      {listing && preview.source.baseline_id !== listing.current && <>
        <Button size="sm" variant="outline" disabled={!!restoreHelp || !!previewError} data-testid="docx-version-restore" onClick={() => onRestore(preview)}>
          <RotateCcw />{text.restore}
        </Button>
        {restoreHelp && <p className="text-muted-foreground">{restoreHelp}</p>}
      </>}
    </div>}
    {selected && !preview && !previewError && <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner size="xs" />{text.loadingPreview}</p>}
    {previewError && <p role="alert" className="break-words text-xs text-destructive">{previewError}</p>}
    {loadFailed ? <div className="space-y-2">
      <p role="alert" className="text-xs text-destructive">{text.loadFailed}</p>
      <Button size="sm" variant="outline" onClick={() => setReload((value) => value + 1)}>{text.retry}</Button>
    </div> : !listing ? <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner size="xs" />{text.loading}</p>
      : <ol className="space-y-1">
        {[...listing.versions].reverse().map((version) => {
          const { record, number } = version;
          const active = selected?.record.baseline_id === record.baseline_id;
          return <li key={record.baseline_id}>
            <Button type="button" size="sm" variant={active ? "secondary" : "ghost"}
              className="h-auto w-full flex-col items-start gap-1 px-2 py-2 text-left whitespace-normal"
              aria-pressed={active} data-testid="docx-version-row" data-baseline-id={record.baseline_id}
              onClick={() => onSelect(version)}>
              <span className="font-medium">{versionNumber(number)}{record.baseline_id === listing.current ? <span className="ml-2 text-xs text-muted-foreground">{text.current}</span> : null}</span>
              <span className="break-words text-xs text-muted-foreground">{actionLabel(record)}</span>
              <time className="text-xs text-muted-foreground" dateTime={record.created_at}>{formatDateTime(new Date(record.created_at))}</time>
            </Button>
          </li>;
        })}
      </ol>}
  </section>;
}
