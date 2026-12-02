import { diff } from "@codemirror/merge";
import { Fragment, useMemo } from "react";
import { MERGE_DIFF_CONFIG } from "@/components/editor/diff/diff-config";

export function DocxTextReview({ before, after }: { before: string; after: string }) {
  const changes = useMemo(() => diff(before, after, MERGE_DIFF_CONFIG), [before, after]);
  let end = 0;
  return <div data-testid="docx-text-review" className="select-text whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed">
    {changes.map(({ fromA, toA, fromB, toB }) => {
      const unchanged = before.slice(end, fromA);
      end = toA;
      return <Fragment key={`${fromA}:${fromB}`}>
        {unchanged}
        {fromA < toA && <del className="rounded-sm bg-red-500/15 text-red-800 line-through dark:text-red-200">{before.slice(fromA, toA)}</del>}
        {fromB < toB && <ins className="rounded-sm bg-emerald-500/15 text-emerald-900 underline dark:text-emerald-200">{after.slice(fromB, toB)}</ins>}
      </Fragment>;
    })}
    {before.slice(end)}
  </div>;
}
