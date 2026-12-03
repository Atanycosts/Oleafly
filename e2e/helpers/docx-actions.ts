import { readFileSync } from "node:fs";

const enResearchTools = JSON.parse(
  readFileSync(new URL("../../src/i18n/locales/en/researchTools.json", import.meta.url), "utf8"),
) as { docx: {
  save: string;
  saved: string;
  check: string;
  checkSaveFirst: string;
  download: string;
  render: { current: string };
  formatCandidate: { download: string; templateLocation: string };
  findingReview: { languageScope: string; limitations: { noProfile: string; coverage: string } };
}; journal: {
  runCheck: string;
  stale: string;
  staleDocument: string;
  verdicts: { cannot_determine: string };
} };

export const DOCX_TEXT = enResearchTools.docx;
export const JOURNAL_TEXT = enResearchTools.journal;

export async function openDocxMenu(page: { press(selector: string, key: string): Promise<void> }) {
  await page.press('[data-testid="docx-more"]', "Enter");
}

export async function chooseDocxAction(
  page: Parameters<typeof openDocxMenu>[0] & { getByTestId(id: string): { click(): Promise<void> } },
  testId: "docx-download" | "docx-download-candidate" | "docx-export-pdf" | "docx-open-pdf" | "docx-open-fonts" | "docx-open-activity",
) {
  if (["docx-download", "docx-download-candidate", "docx-export-pdf"].includes(testId)) {
    await page.press('[data-testid="docx-export"]', "Enter");
  } else {
    await openDocxMenu(page);
  }
  await page.getByTestId(testId).click();
}
