import { useTranslation } from "react-i18next";
import { publicationFindingsForMode, type PublicationFinding } from "@/lib/docx-publication-review";

export function DocxPublicationNotice({ findings, format, anonymous, expanded = false }: {
  findings: readonly PublicationFinding[];
  format: "docx" | "pdf";
  anonymous: boolean;
  expanded?: boolean;
}) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.publication, { returnObjects: true });
  const visible = publicationFindingsForMode(findings, anonymous);
  if (!visible.length) return null;
  const details = <ul className="space-y-1">
    {visible.map(({ code, pages, parts }) => {
      const location = pages?.length ? t(($) => $.researchTools.docx.formatCandidate.layout.pages, { pages: pages.join(", ") })
        : parts?.length ? parts.join(", ") : undefined;
      return <li key={code}>
        <p>{text.findings[code]}</p>
        {location && <p className="break-words text-muted-foreground">{location}</p>}
      </li>;
    })}
  </ul>;
  if (expanded) return <div data-testid="docx-publication-review" data-format={format}>
    {details}
  </div>;
  return <details data-testid="docx-publication-review" data-format={format} className="space-y-2 rounded border border-amber-500/40 p-2 text-xs">
    <summary className="cursor-pointer font-medium text-amber-800 dark:text-amber-300">{text[format]}</summary>
    {details}
    <p className="text-muted-foreground">{text[`${format}Help`]}</p>
  </details>;
}
