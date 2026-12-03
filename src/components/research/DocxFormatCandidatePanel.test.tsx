// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import en from "@/i18n/locales/en/researchTools.json";
import common from "@/i18n/locales/en/common.json";
import type { CandidateReviewItem } from "@/lib/docx-format-candidate-flow";
import type { DocxFormatTemplateFinding } from "@/lib/docx-format-candidate-plan";
import type { DocxFindingDetail, DocxFindingGroup } from "@/lib/docx-finding-review";
import type { DocxCandidateReviewView } from "@/lib/docx-format-candidate-review";
import type { FormatCandidateState } from "./DocxFormatCandidatePanel";

const api = vi.hoisted(() => ({
  groups: vi.fn(),
  locations: vi.fn(),
  details: vi.fn(),
}));
vi.mock("@/lib/docx-finding-review", () => ({
  fetchDocxFindingGroups: api.groups,
  fetchDocxFindingLocations: api.locations,
  fetchDocxFindingDetails: api.details,
}));
vi.mock("react-i18next", () => ({ useTranslation: () => ({
  t: (
    key: (value: { researchTools: typeof en; common: typeof common }) => unknown,
    options?: Record<string, unknown>,
  ) => {
    const value = key({ researchTools: en, common });
    return typeof value === "string"
      ? value.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ""))
      : value;
  },
}) }));
import { DocxFormatCandidatePanel } from "./DocxFormatCandidatePanel";

const change = (value: Partial<CandidateReviewItem> & Pick<CandidateReviewItem, "id" | "property" | "group">): CandidateReviewItem => ({
  role: "body",
  paraId: "paragraph-one",
  location: "Opening paragraph",
  before: "before",
  expected: "after",
  ...value,
});
const findingGroup: DocxFindingGroup = {
  id: "table-cell",
  category: "table",
  action: "cell.vAlign",
  object_number: 2,
  table_area: "header",
  counts: { observed_match: 0, observed_difference: 1, cannot_determine: 1 },
  location_count: 1,
};
const tableLocation = {
  id: "table-location",
  para_id: "table-paragraph",
  label: "Header cell",
  object_number: 2,
  row: 1,
  column: 2,
  counts: { observed_match: 0, observed_difference: 1, cannot_determine: 0 },
};
const tableFinding: DocxFormatTemplateFinding = {
  case_id: "table-case",
  object_id: "/word/document.xml#0.table",
  kind: "table_cell",
  role: "table",
  part: "/word/document.xml",
  path: [0, 1],
  property_path: "cell.vAlign",
  observed: "top",
  expected: "center",
  expected_value_count: 1,
  template_object_ids: ["/word/document.xml#0.template"],
  verdict: "observed_difference",
};

function review(overrides: Partial<DocxCandidateReviewView> = {}): DocxCandidateReviewView {
  return {
    filename: "candidate.docx",
    bytes: new Uint8Array(),
    world: {
      journal_name: "Test Journal",
      version_ordinal: 2,
    } as DocxCandidateReviewView["world"],
    refreshed: false,
    changes: [],
    unconfirmedChanges: [],
    findingReview: { checkId: "check-one", groups: [] },
    ...overrides,
  };
}

function renderCandidate(state: FormatCandidateState | { phase: "ready"; review: DocxCandidateReviewView }, onJump = vi.fn()) {
  const controls = {
    onAdopt: vi.fn(),
    onStop: vi.fn(),
    onClose: vi.fn(),
    onReformat: vi.fn(),
  };
  render(<DocxFormatCandidatePanel
    state={state.phase === "ready" && !("adoption" in state)
      ? { ...state, adoption: {} as Extract<FormatCandidateState, { phase: "ready" }>["adoption"] }
      : state}
    adopting={false}
    onJump={onJump}
    {...controls}
  />);
  return { onJump, ...controls };
}

afterEach(cleanup);

it("keeps candidate DOCX and PDF submission findings visible alongside adoption", () => {
  const bytes = zipSync({ "word/document.xml": strToU8(
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    '<w:p><w:r><w:t>Results</w:t></w:r><w:commentRangeStart w:id="4"/></w:p></w:body></w:document>',
  ) });
  renderCandidate({ phase: "ready", review: review({
    bytes,
    layout: { candidate: { findings: [], publication_review: {
      method_version: "docx-pdf-publication-review-1.0.0",
      findings: [{ code: "pdf_review_annotations", pages: [2] }],
    } } },
  }) });

  expect(screen.getByText(en.docx.publication.docx)).toBeVisible();
  expect(screen.getByText(en.docx.publication.pdf)).toBeVisible();
  expect(screen.getByText(en.docx.publication.findings.docx_comments)).toBeInTheDocument();
  expect(screen.getByText("Pages 2")).toBeInTheDocument();
  expect(screen.queryByTestId("docx-format-candidate-layout")).not.toBeInTheDocument();
  expect(screen.getByTestId("docx-adopt-format-candidate")).toBeEnabled();
});

it("shows the affected PDF pages and jumps to a located table", () => {
  const { onJump } = renderCandidate({ phase: "ready", review: review({
    layout: { candidate: { findings: [{
      code: "table_overflow", table: 9, reason: "The table crosses its column boundary.",
      pages: [19, 20], para_id: "table-anchor",
    }] } },
  }) });

  const finding = within(screen.getByTestId("docx-format-candidate-layout")).getByRole("listitem");
  expect(finding).toHaveTextContent(en.docx.formatCandidate.layout.findings.table_overflow);
  expect(finding).toHaveTextContent("Table 9 · Pages 19, 20");
  fireEvent.click(within(finding).getByRole("button", { name: en.docx.findingReview.openLocation }));
  expect(onJump).toHaveBeenCalledWith("table-anchor");
});

it("shows why pagination was not checked when LibreOffice is unavailable", () => {
  renderCandidate({ phase: "ready", review: review({
    layout: { issue: "renderer_unavailable" },
  }) });
  expect(screen.getByTestId("docx-format-candidate-layout")).toHaveTextContent(en.docx.formatCandidate.layout.issues.renderer_unavailable);
});

it("groups confirmed writes by paragraph and action and keeps unconfirmed writes separate", () => {
  const onJump = vi.fn();
  renderCandidate({
    phase: "ready",
    review: review({
      changes: [
        change({
          id: "alignment",
          property: "paragraph.alignment",
          group: { category: "body", action: "paragraph.alignment" },
        }),
        change({
          id: "spacing",
          property: "paragraph.spacing.line",
          group: { category: "body", action: "paragraph.spacing.line" },
        }),
      ],
      unconfirmedChanges: [
        change({
          id: "font",
          property: "run.fontSizePt",
          before: 9,
          actual: 10,
          expected: 12,
          templateLocation: "Template body",
          group: { category: "body", action: "run.fontSizePt" },
        }),
        change({ id: "font-missing", property: "run.bold", before: false, expected: true,
          group: { category: "body", action: "emphasis" } }),
      ],
    }),
  }, onJump);

  const confirmed = screen.getByTestId("docx-format-candidate-changes");
  expect(within(confirmed).getAllByText("Opening paragraph")).toHaveLength(1);
  expect(within(confirmed).getByText("Alignment")).toBeInTheDocument();
  expect(within(confirmed).getByText("Line spacing")).toBeInTheDocument();
  expect(within(confirmed).queryAllByTestId("docx-format-candidate-change")).toHaveLength(0);
  expect(within(confirmed).queryByTestId("docx-format-candidate-unconfirmed")).not.toBeInTheDocument();

  fireEvent.click(within(confirmed).getByText("Alignment").closest("button") as HTMLElement);
  expect(within(confirmed).getAllByTestId("docx-format-candidate-change")).toHaveLength(1);
  fireEvent.click(within(confirmed).getByText("Line spacing").closest("button") as HTMLElement);
  expect(within(confirmed).getAllByTestId("docx-format-candidate-change")).toHaveLength(2);
  fireEvent.click(within(confirmed).getByTestId("docx-format-candidate-change-location"));
  expect(onJump).toHaveBeenCalledWith("paragraph-one");

  const unconfirmed = screen.getByTestId("docx-format-candidate-unconfirmed-section");
  expect(unconfirmed).toHaveTextContent(en.docx.formatCandidate.unconfirmedChanges);
  expect(within(unconfirmed).queryAllByTestId("docx-format-candidate-unconfirmed")).toHaveLength(0);
  expect(screen.getByTestId("docx-format-candidate")).toHaveAttribute("data-confirmed-count", "2");

  fireEvent.click(within(unconfirmed).getByText("Font size (pt)").closest("button") as HTMLElement);
  const observation = within(unconfirmed).getByTestId("docx-format-candidate-unconfirmed");
  expect(within(observation).getByTestId("docx-format-candidate-actual")).toHaveTextContent("10 pt");
  expect(observation).toHaveTextContent(/Template target.*12 pt/);
  expect(observation).toHaveTextContent("Template body");
  fireEvent.click(within(unconfirmed).getByText(en.docx.findingReview.actions.emphasis).closest("button") as HTMLElement);
  expect(within(unconfirmed).getByText(en.docx.formatCandidate.reviewUnavailable))
    .toHaveAttribute("data-testid", "docx-format-candidate-actual");
  expect(within(screen.getByTestId("docx-format-candidate-actions")).getAllByRole("button")).toHaveLength(1);
});

it("offers a paragraph jump only when the confirmed location has an editor id", () => {
  renderCandidate({
    phase: "ready",
    review: review({
      changes: [change({
        id: "without-para",
        paraId: undefined,
        location: "Unlinked paragraph",
        property: "paragraph.alignment",
        group: { category: "body", action: "paragraph.alignment" },
      })],
    }),
  });

  expect(screen.queryByTestId("docx-format-candidate-change-location")).not.toBeInTheDocument();
  expect(screen.getByText("Unlinked paragraph")).toBeInTheDocument();
});

it("groups table row audits by table and area and jumps from each expanded row", () => {
  const onJump = vi.fn();
  renderCandidate({
    phase: "ready",
    review: review({
      changes: [
        change({
          id: "table-two-header",
          paraId: "header-row",
          location: "Level | Visible data",
          row: 1,
          before: true,
          expected: true,
          property: "row.isHeader",
          group: { category: "table", action: "page_flow", object_number: 2, table_area: "header" },
        }),
        change({
          id: "table-two-row-three",
          paraId: "row-three",
          location: "L3 | L2 + member-action commitment",
          row: 3,
          before: false,
          expected: true,
          templateLocation: "Template row 2",
          property: "row.cantSplit",
          group: { category: "table", action: "page_flow", object_number: 2, table_area: "body" },
        }),
        change({
          id: "table-two-row-four",
          paraId: "row-four",
          location: "L4 | Active member",
          row: 4,
          before: false,
          expected: true,
          property: "row.cantSplit",
          group: { category: "table", action: "page_flow", object_number: 2, table_area: "body" },
        }),
        change({
          id: "table-two-row-five",
          paraId: undefined,
          location: "L5 | Revision",
          row: 5,
          before: false,
          expected: true,
          property: "row.cantSplit",
          group: { category: "table", action: "page_flow", object_number: 2, table_area: "body" },
        }),
        change({
          id: "table-one-row-two",
          paraId: "table-one-row",
          location: "Table 1 body row",
          row: 2,
          property: "cell.vAlign",
          group: { category: "table", action: "cell.vAlign", object_number: 1, table_area: "body" },
        }),
      ],
    }),
  }, onJump);

  const confirmed = screen.getByTestId("docx-format-candidate-changes");
  const follows = (left: HTMLElement, right: HTMLElement) =>
    Boolean(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
  const tableOne = within(confirmed).getByTestId("docx-format-candidate-table-1");
  const tableTwo = within(confirmed).getByTestId("docx-format-candidate-table-2");
  const header = within(tableTwo).getByTestId("docx-format-candidate-table-2-header");
  const body = within(tableTwo).getByTestId("docx-format-candidate-table-2-body");
  expect(follows(tableOne, tableTwo)).toBe(true);
  expect(follows(header, body)).toBe(true);
  expect(within(confirmed).getAllByText("Table 2")).toHaveLength(1);
  expect(within(body).getAllByText("Body rows")).toHaveLength(1);
  expect(within(body).getByText("Page flow")).toBeInTheDocument();
  expect(within(body).queryByText("Row 3")).not.toBeInTheDocument();

  fireEvent.click(within(body).getByText("Page flow").closest("button") as HTMLElement);
  expect(within(body).getAllByTestId("docx-format-candidate-change")).toHaveLength(3);
  expect(within(body).getByText("Row 3")).toBeInTheDocument();
  expect(within(body).getByText("Row 4")).toBeInTheDocument();
  expect(within(body).getByText("Row 5")).toBeInTheDocument();
  expect(within(body).getByText(/Template row 2/)).toBeInTheDocument();

  const jumps = within(body).getAllByRole("button", { name: en.docx.findingReview.openLocation });
  expect(jumps).toHaveLength(2);
  fireEvent.click(jumps[0]);
  fireEvent.click(jumps[1]);
  expect(onJump).toHaveBeenNthCalledWith(1, "row-three");
  expect(onJump).toHaveBeenNthCalledWith(2, "row-four");
});

it("keeps the language scope visible when no unresolved finding group is rendered", () => {
  renderCandidate({ phase: "ready", review: review() });
  expect(screen.getByTestId("docx-format-candidate-language-scope"))
    .toHaveTextContent(en.docx.findingReview.languageScope);
});

it("shows difference and undetermined evidence in the same lazy browser, never matches", async () => {
  api.locations.mockResolvedValue({
    locations: [tableLocation],
    total: 1,
    next_offset: null,
  });
  api.details.mockResolvedValue({
    findings: [tableFinding],
    total: 1,
    next_offset: null,
  });
  const onJump = vi.fn();
  renderCandidate({
    phase: "ready",
    review: review({ findingReview: { checkId: "check-one", groups: [findingGroup] } }),
  }, onJump);

  const options = within(screen.getByRole("combobox")).getAllByRole("option");
  expect(options.map((option) => option.getAttribute("value"))).toEqual([
    "observed_difference",
    "cannot_determine",
  ]);
  expect(screen.getByText("Table 2")).toBeInTheDocument();
  expect(screen.getByText("Header rows")).toBeInTheDocument();
  expect(api.locations).not.toHaveBeenCalled();

  fireEvent.click(screen.getByTestId("docx-finding-group-table-cell"));
  await waitFor(() => expect(api.locations).toHaveBeenCalledWith(
    "check-one",
    "table-cell",
    "observed_difference",
    0,
  ));
  expect(await screen.findByText("Header cell")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("docx-finding-location-table-location"));
  expect(await screen.findByText("Manuscript: top")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: en.docx.findingReview.openLocation }));
  expect(onJump).toHaveBeenCalledWith("table-paragraph");
});

it("shows the inherited line spacing with its own unit in the expanded finding", async () => {
  const group: DocxFindingGroup = { ...findingGroup, id: "body-spacing", category: "body", action: "line_spacing" };
  const location = { ...tableLocation, id: "body-location", label: "Body paragraph", para_id: "body-paragraph" };
  const finding: DocxFindingDetail = {
    ...tableFinding, kind: "paragraph", role: "body", property_path: "paragraph.lineSpacing.value",
    observed: 18, expected: 240, line_spacing_rule: { observed: "exact", expected: "auto" },
    observed_origin: {
      kind: "direct_formatting", inherited: 276, inherited_line_spacing_rule: "auto",
      sources: [{ part: "/word/document.xml", path: [0, 0, 2, 0, 0], element: "w:spacing" }],
    },
  };
  api.locations.mockResolvedValue({ locations: [location], total: 1, next_offset: null });
  api.details.mockResolvedValue({ findings: [finding], total: 1, next_offset: null });
  renderCandidate({ phase: "ready", review: review({ findingReview: { checkId: "check-one", groups: [group] } }) });
  fireEvent.click(screen.getByTestId("docx-finding-group-body-spacing"));
  fireEvent.click(await screen.findByTestId("docx-finding-location-body-location"));
  expect(await screen.findByText("Manuscript: Exactly 18 pt")).toBeInTheDocument();
  expect(screen.getByText("1.15× line spacing without direct formatting (w:spacing)")).toBeInTheDocument();
});

it("keeps only the decision for this candidate beside the review", () => {
  const ready = renderCandidate({ phase: "ready", review: review() });
  const readyActions = screen.getByTestId("docx-format-candidate-actions");
  expect(readyActions.querySelectorAll('[data-primary="true"]')).toHaveLength(1);
  expect(screen.getByTestId("docx-adopt-format-candidate")).toHaveAttribute("data-primary", "true");
  fireEvent.click(screen.getByTestId("docx-adopt-format-candidate"));
  expect(ready.onAdopt).toHaveBeenCalledOnce();
  expect(within(readyActions).getAllByRole("button")).toHaveLength(1);

  cleanup();
  const conflict = renderCandidate({ phase: "conflict", review: review() });
  expect(screen.getByTestId("docx-format-candidate-actions").querySelectorAll('[data-primary="true"]')).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: en.docx.formatCandidate.reformat }));
  expect(conflict.onReformat).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert")).toHaveTextContent(en.docx.formatCandidate.conflict);

  cleanup();
  renderCandidate({ phase: "adopted", review: review() });
  expect(screen.queryByTestId("docx-format-candidate-actions")).not.toBeInTheDocument();
  expect(screen.getByTestId("docx-format-candidate-adopted")).toBeVisible();

  cleanup();
  const running = renderCandidate({ phase: "running" });
  fireEvent.click(screen.getByRole("button", { name: en.docx.formatCandidate.stop }));
  expect(running.onStop).toHaveBeenCalledOnce();

  cleanup();
  const idle = renderCandidate({ phase: "ready", review: review() });
  fireEvent.click(screen.getByRole("button", { name: en.docx.formatCandidate.close }));
  expect(idle.onClose).toHaveBeenCalledOnce();
});

it("keeps unnamed table areas, heading context, and compound values understandable", () => {
  renderCandidate({
    phase: "ready",
    review: review({
      changes: [
        change({
          id: "unspecified-table",
          paraId: undefined,
          location: undefined,
          row: undefined,
          before: { alignment: "left", count: 2 },
          expected: { alignment: "center", count: 3 },
          property: "row.isHeader",
          group: { category: "table", action: "page_flow", table_area: "exception" },
        }),
        change({
          id: "custom-heading",
          role: "custom_role",
          paraId: undefined,
          location: undefined,
          before: null,
          expected: "ready",
          property: "custom.property",
          group: { category: "body", action: "custom.action", heading_level: 2 },
        }),
      ],
    }),
  });

  expect(screen.getByText(en.docx.findingReview.tableUnspecified)).toBeInTheDocument();
  expect(screen.getByTestId("docx-format-candidate-table-unspecified-exception")).toBeInTheDocument();
  expect(screen.getByText(en.docx.findingReview.tableException)).toBeInTheDocument();
  expect(screen.getByText("custom role")).toBeInTheDocument();
  expect(screen.getByText("Heading 2")).toBeInTheDocument();

  const pageFlow = screen.getByText(en.docx.findingReview.actions.page_flow).closest("button") as HTMLElement;
  expect(pageFlow).toHaveTextContent(en.docx.formatCandidate.changeCount.replace("{{count}}", "1"));
  expect(screen.queryByText(/alignment|count/)).not.toBeInTheDocument();
  fireEvent.click(pageFlow);
  expect(screen.getByText("Alignment Left aligned · Count 2")).toBeInTheDocument();
  expect(screen.getByText("Alignment Centered · Count 3")).toBeInTheDocument();
  fireEvent.click(pageFlow);
  expect(screen.queryByText("Alignment Left aligned · Count 2")).not.toBeInTheDocument();

  const custom = screen.getByText("Custom action").closest("button") as HTMLElement;
  fireEvent.click(custom);
  expect(screen.getByText("Custom property")).toBeInTheDocument();
  expect(screen.getByText(en.docx.formatCandidate.reviewUnavailable)).toBeInTheDocument();
  expect(screen.getByText("ready")).toBeInTheDocument();
});
