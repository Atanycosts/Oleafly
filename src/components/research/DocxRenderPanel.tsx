import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { ensureDocxRender, findDocxRenderer, isConfirmedDocxLayoutFinding, loadDocxPdf, type DocxRender } from "@/lib/docx-render";
import { DocxPublicationNotice } from "./DocxPublicationNotice";

export interface DocxRenderPreview {
  projectId: string;
  render: DocxRender;
  bytes: Uint8Array;
  loading: boolean;
  error: string | null;
}

type CommittedPreview = Pick<DocxRenderPreview, "projectId" | "render" | "bytes">;
type RenderState = "idle" | "unavailable" | "error" | "loading" | "unsaved" | "old" | "current";

export function savedDocxRenderQuery(projectId: string, baselineId: string, fontRevision: number, force = false) {
  return queryOptions({
    queryKey: ["docx-render", projectId, baselineId, fontRevision],
    queryFn: async () => {
      const executable = await findDocxRenderer();
      return executable ? ensureDocxRender(projectId, baselineId, executable, force) : null;
    },
    retry: false,
    staleTime: 0,
  });
}

export function DocxRenderPanel({ projectId, baselineId, dirty, fontRevision = 0, fontsReady = true, enabled, selectedRender, anonymous = false, onPreview }: {
  projectId: string;
  baselineId: string;
  dirty: boolean;
  fontRevision?: number;
  fontsReady?: boolean;
  enabled: boolean;
  selectedRender?: DocxRender;
  anonymous?: boolean;
  onPreview(preview: DocxRenderPreview | null): void;
}) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.render, { returnObjects: true });
  const findings = t(($) => $.researchTools.docx.formatCandidate.layout.findings, { returnObjects: true });
  const workspace = t(($) => $.researchTools.workspace, { returnObjects: true });
  const [lastPreview, setLastPreview] = useState<CommittedPreview | null>(null);
  const queryClient = useQueryClient();

  const selected = selectedRender?.baseline_id === baselineId ? selectedRender : undefined;
  const render = useQuery({
    ...savedDocxRenderQuery(projectId, baselineId, fontRevision),
    enabled: enabled && fontsReady && !selected,
  });
  const candidate = selected ?? render.data ?? null;
  const pdf = useQuery({
    queryKey: ["docx-render-pdf", projectId, candidate?.bundle_id],
    queryFn: () => {
      if (!candidate) throw new Error("DOCX render is not ready.");
      return loadDocxPdf(projectId, candidate);
    },
    enabled: enabled && candidate !== null,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });

  useEffect(() => {
    if (!candidate || !pdf.data) return;
    setLastPreview({ projectId, render: candidate, bytes: pdf.data });
  }, [candidate, pdf.data, projectId]);

  const preview = lastPreview?.projectId === projectId ? lastPreview : null;
  const layoutFindings = preview?.render.manifest.layout?.findings.filter(isConfirmedDocxLayoutFinding);
  const rendererUnavailable = !selected && render.isSuccess && render.data === null;
  const renderFailed = !selected && render.isError;
  const failure = renderFailed
    ? workspace.docxRender.renderFailed
    : candidate && pdf.isError
      ? workspace.docxRender.loadFailed
      : null;
  const loading = enabled && ((!selected && (!fontsReady || render.isPending || render.isFetching))
    || (candidate !== null && (pdf.isPending || pdf.isFetching)));
  const earlierPreview = !!preview && (preview.render.baseline_id !== baselineId || !!failure || rendererUnavailable);
  const state: RenderState = loading
    ? "loading"
    : rendererUnavailable
      ? "unavailable"
      : failure
        ? "error"
        : dirty
          ? "unsaved"
          : earlierPreview
            ? "old"
            : preview
              ? "current"
              : "idle";
  const pageCount = preview ? ` · ${preview.render.manifest.page_count} ${text.pages}` : "";
  const message = state === "unavailable"
    ? text.unavailable
    : state === "error"
      ? failure
      : state === "loading"
        ? null
        : state === "unsaved"
          ? text.unsaved
          : state === "old"
            ? `${text.stale}${pageCount}`
            : state === "current"
              ? `${text.current}${pageCount}`
              : null;

  const emitPreview = useCallback(() => {
    if (!preview) {
      onPreview(null);
      return;
    }
    onPreview({ ...preview, loading: state === "loading", error: failure });
  }, [failure, onPreview, preview, state]);
  useEffect(() => { emitPreview(); }, [emitPreview]);
  useEffect(() => () => onPreview(null), [onPreview]);

  const refresh = () => queryClient.prefetchQuery(savedDocxRenderQuery(projectId, baselineId, fontRevision, true));

  return <section className="space-y-2 rounded border p-3 text-xs" aria-label={text.title}>
    <div className="flex items-center justify-between gap-2">
      <strong>{text.title}</strong>
      {earlierPreview && state !== "old" && <Badge variant="warning" size="sm">{text.stale}</Badge>}
      {state === "loading" && <Spinner size="sm" role="status" aria-label={text.rendering} data-testid="docx-render-busy" />}
      {enabled && state === "current" && !selected && <Tooltip label={text.regenerate}>
        <Button type="button" size="icon" variant="ghost" className="size-6" aria-label={text.regenerate} onClick={() => void refresh()}>
          <RefreshCw className="size-3" />
        </Button>
      </Tooltip>}
    </div>
    {message && <div className="flex items-center justify-between gap-2">
      <p role={state === "error" ? "alert" : "status"} data-testid="docx-render-state" data-state={state}
        className={state === "error" ? "break-words text-destructive" : state === "unsaved" || state === "old" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}>
        {message}
      </p>
      {state === "error" && <Button size="sm" variant="outline" onClick={() => void (renderFailed ? render.refetch() : pdf.refetch())}>
        <RefreshCw className="mr-1 size-3" />{text.refresh}
      </Button>}
    </div>}
    {preview?.render.manifest.publication_review && <DocxPublicationNotice
      findings={preview.render.manifest.publication_review.findings} format="pdf" anonymous={anonymous} />}
    {!!layoutFindings?.length && <details className="text-muted-foreground" data-testid="docx-render-layout">
      <summary className="cursor-pointer text-amber-700 dark:text-amber-400">{text.layoutFindings}</summary>
      <ul className="mt-1 max-h-24 space-y-1 overflow-y-auto">
        {layoutFindings.map(({ code, reason, pages, label, table, row, object_id, bbox }) => {
          const description = findings[code as keyof typeof findings] ?? reason;
          const tableLabel = label === "header" || label === "footer" ? text[label] : label
            ?? (table === undefined ? undefined : t(($) => $.researchTools.docx.findingReview.table, { number: table }));
          const rowLabel = row === undefined ? undefined : t(($) => $.researchTools.docx.findingReview.row, { row });
          const pageList = t(($) => $.researchTools.docx.formatCandidate.layout.pages, { pages: pages.join(", ") });
          return <li key={`${code}:${object_id}:${label}:${pages.join(",")}:${bbox?.join(",")}`} className="break-words">
            {[tableLabel, rowLabel, pageList, description].filter(Boolean).join(" · ")}
          </li>;
        })}
      </ul>
    </details>}
  </section>;
}
