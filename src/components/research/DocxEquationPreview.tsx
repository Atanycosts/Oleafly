import DOMPurify from "dompurify";

export async function renderEquationSourcePreview(latex: string, macros: string, display: boolean) {
  const { equationToSvgDocument } = await import("@/features/equation-export");
  return DOMPurify.sanitize(await equationToSvgDocument(`{\n${macros}\n${latex}\n}`, display), {
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ["use"],
  });
}

export function DocxEquationPreview({ svg }: { svg: string }) {
  // biome-ignore lint/security/noDangerouslySetInnerHtml: renderEquationSourcePreview sanitizes MathJax output.
  return <div dangerouslySetInnerHTML={{ __html: svg }} />;
}
