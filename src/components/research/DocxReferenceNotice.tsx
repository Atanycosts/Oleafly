import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ArrowUpRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { inspectDocxReferences } from "@/lib/docx-format-review";

export function DocxReferenceNotice({ projectId, baselineId, bytes, onJump }: {
  projectId: string;
  baselineId: string;
  bytes: Uint8Array;
  onJump(paraId: string): void;
}) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.referenceReview, { returnObjects: true });
  const references = useQuery({
    queryKey: ["docx-check-references", projectId, baselineId],
    queryFn: () => inspectDocxReferences(bytes),
    retry: false,
    staleTime: Infinity,
  });
  if (references.isPending) return <Spinner size="xs" role="status" aria-label={text.loading} />;
  if (references.isError) return <p role="status" className="px-2 text-muted-foreground">{text.failed}</p>;
  if (!references.data.length) return null;

  return <details className="space-y-2 rounded border border-amber-500/40 p-2 text-xs">
    <summary className="cursor-pointer font-medium text-amber-800 dark:text-amber-300">{text.title} ({references.data.length})</summary>
    <ul className="divide-y">
      {references.data.map(({ paraId, ...finding }) => <li key={finding.id} className="space-y-1 py-2 first:pt-0">
        <p className="whitespace-pre-wrap break-words">{"expected" in finding
          ? t(($) => $.researchTools.docx.referenceReview[finding.kind], { saved: finding.saved, expected: finding.expected })
          : t(($) => $.researchTools.docx.referenceReview[finding.kind], { name: finding.name })}</p>
        {!("expected" in finding) && finding.saved && <p className="break-words text-muted-foreground">
          {t(($) => $.researchTools.docx.referenceReview.saved, { value: finding.saved })}
        </p>}
        {finding.excerpt && <p className="line-clamp-2 break-words text-muted-foreground">{finding.excerpt}</p>}
        {paraId && <Button variant="ghost" size="sm" className="h-7 px-1 text-xs" onClick={() => onJump(paraId)}>
          {t(($) => $.researchTools.docx.findingReview.openLocation)}<ArrowUpRight aria-hidden="true" />
        </Button>}
      </li>)}
    </ul>
  </details>;
}
