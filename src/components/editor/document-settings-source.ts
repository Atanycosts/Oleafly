import type { DocumentEngineDescriptor } from "@/lib/tauri";

export const DOCUMENT_SETTINGS_SOURCE = {
  typst: /\.typ$/iu,
  latex: /\.(?:tex|ltx|latex)$/iu,
  markdown: /\.(?:md|markdown)$/iu,
};

export function documentSettingsSource(id: DocumentEngineDescriptor["id"]): RegExp | undefined {
  switch (id) {
    case "latex":
    case "latexmk":
      return DOCUMENT_SETTINGS_SOURCE.latex;
    case "typst":
    case "calepin":
      return DOCUMENT_SETTINGS_SOURCE.typst;
    case "markdown":
      return DOCUMENT_SETTINGS_SOURCE.markdown;
  }
}
