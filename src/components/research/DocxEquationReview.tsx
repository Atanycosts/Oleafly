import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DocxEquationPreviewSource, DocxEquationReviewOriginal, DocxEquationReview as EquationReview } from "@oleafly/ai-tools";
import { DocxEquationPreview, renderEquationSourcePreview } from "./DocxEquationPreview";

function EquationSource({ source }: { source: DocxEquationPreviewSource }) {
  const { t } = useTranslation("researchTools");
  const { latex, macros = "", display } = source;
  const [preview, setPreview] = useState<{ source: DocxEquationPreviewSource; svg: string } | null>(null);
  useEffect(() => {
    let active = true;
    void renderEquationSourcePreview(latex, macros, display).then((svg) => {
      if (active) setPreview({ source, svg });
    }, () => {});
    return () => { active = false; };
  }, [display, latex, macros, source]);

  const rendered = preview?.source === source && preview.svg;
  const code = <pre className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">{macros ? `${macros}\n${latex}` : latex}</pre>;
  return <div className="space-y-1">
    {rendered ? <>
      <div className="overflow-x-auto py-1"><DocxEquationPreview svg={rendered} /></div>
      <details className="text-[0.6875rem] text-muted-foreground">
        <summary className="cursor-pointer">{t(($) => $.researchTools.docx.equationTools.source)}</summary>
        {code}
      </details>
    </> : code}
  </div>;
}

export function DocxEquationBefore({ original }: { original: DocxEquationReviewOriginal | null }) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.equationTools, { returnObjects: true });
  return <figure className="space-y-1 p-2.5" data-testid="docx-equation-before">
    <figcaption className="text-[0.6875rem] font-medium text-muted-foreground">{text.reviewBefore}</figcaption>
    {original?.kind === "source" ? <EquationSource source={original.source} />
      : <p className="select-text whitespace-pre-wrap [overflow-wrap:anywhere]">
        {original ? original.text || text.reviewUnavailable : text.noEquation}
      </p>}
  </figure>;
}

export function DocxEquationReview({ review }: { review: EquationReview }) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.equationTools, { returnObjects: true });
  return <div className="divide-y rounded-md border text-xs" data-testid="docx-equation-review">
    <DocxEquationBefore original={review.before} />
    <figure className="space-y-1 p-2.5" data-testid="docx-equation-after">
      <figcaption className="text-[0.6875rem] font-medium text-muted-foreground">{text.reviewProposed}</figcaption>
      <EquationSource source={review.after} />
      {review.adoptSource && <p className="text-[0.6875rem] text-muted-foreground">{text.reviewAdoptSource}</p>}
    </figure>
  </div>;
}
