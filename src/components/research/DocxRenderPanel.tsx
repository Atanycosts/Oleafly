import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { ensureDocxRender, findDocxRenderer, loadDocxPdf, type DocxRender } from "@/lib/docx-render";

export interface DocxRenderPreview {
  projectId: string;
  render: DocxRender;
  bytes: Uint8Array;
  loading: boolean;
  error: string | null;
}

type CommittedPreview = Pick<DocxRenderPreview, "projectId" | "render" | "bytes">;
type RenderState = "idle" | "unavailable" | "error" | "loading" | "unsaved" | "old" | "current";

export function DocxRenderPanel({ projectId, baselineId, dirty, fontRevision = 0, fontsReady = true, enabled, onPreview }: {
  projectId: string;
  baselineId: string;
  dirty: boolean;
  fontRevision?: number;
  fontsReady?: boolean;
  enabled: boolean;
  onPreview(preview: DocxRenderPreview | null): void;
}) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.render, { returnObjects: true });
  const workspace = t(($) => $.researchTools.workspace, { returnObjects: true });
  const [executable, setExecutable] = useState("");
  const [rendererUnavailable, setRendererUnavailable] = useState(false);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [lastPreview, setLastPreview] = useState<CommittedPreview | null>(null);

  useEffect(() => {
    if (!enabled || executable || rendererUnavailable) return;
    let active = true;
    void findDocxRenderer()
      .then((path) => {
        if (!active) return;
        if (path) setExecutable(path);
        else setRendererUnavailable(true);
      })
      .catch(() => { if (active) setRendererUnavailable(true); });
    return () => { active = false; };
  }, [enabled, executable, rendererUnavailable]);

  const render = useQuery({
    queryKey: ["docx-render", projectId, baselineId, executable, fontRevision, refreshRevision],
    queryFn: () => ensureDocxRender(projectId, baselineId, executable, fontRevision > 0 || refreshRevision > 0),
    enabled: enabled && executable !== "" && fontsReady,
    retry: false,
    staleTime: Infinity,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const candidate = render.data?.baseline_id === baselineId ? render.data : null;
  const pdf = useQuery({
    queryKey: ["docx-render-pdf", projectId, candidate?.bundle_id, refreshRevision],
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
  const failure = render.isError
    ? workspace.docxRender.renderFailed
    : candidate && pdf.isError
      ? workspace.docxRender.loadFailed
      : null;
  const loading = enabled && (
    (!executable && !rendererUnavailable)
    || (!!executable && !fontsReady)
    || (!!executable && fontsReady && (render.isPending || render.isFetching))
    || (candidate !== null && (pdf.isPending || pdf.isFetching))
  );
  const earlierPreview = !!preview && preview.render.baseline_id !== baselineId;
  const state: RenderState = rendererUnavailable
    ? "unavailable"
    : failure
      ? "error"
      : loading
        ? "loading"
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

  return <section className="space-y-2 rounded border p-3 text-xs" aria-label={text.title}>
    <div className="flex items-center justify-between gap-2">
      <strong>{text.title}</strong>
      {earlierPreview && state !== "old" && <Badge variant="warning" size="sm">{text.stale}</Badge>}
      {state === "loading" && <Spinner size="sm" role="status" aria-label={text.rendering} data-testid="docx-render-busy" />}
    </div>
    {message && <div className="flex items-center justify-between gap-2">
      <p role={state === "error" ? "alert" : "status"} data-testid="docx-render-state" data-state={state}
        className={state === "error" ? "break-words text-destructive" : state === "unsaved" || state === "old" ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}>
        {message}
      </p>
      {state === "error" && <Button size="sm" variant="outline" onClick={() => setRefreshRevision((revision) => revision + 1)}>
        <RefreshCw className="mr-1 size-3" />{text.refresh}
      </Button>}
    </div>}
  </section>;
}
