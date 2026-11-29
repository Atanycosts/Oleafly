// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { StrictMode, type ComponentProps } from "react";
import type { DocxFontAlias, DocxFontAvailability } from "@/lib/docx-fonts";
import type { DocxFontDeclaration } from "@/lib/docx-font-declarations";
import type { ComponentInfo } from "@/lib/tauri";
import type { JournalRule, JournalWorld } from "@/lib/journal-workbench";
import en from "@/i18n/locales/en/researchTools.json" with { type: "json" };

const mocks = vi.hoisted(() => ({
  probe: vi.fn(),
  list: vi.fn(),
  install: vi.fn(),
  remove: vi.fn(),
  progress: vi.fn(),
  log: vi.fn(),
}));

vi.mock("@/lib/docx-fonts", () => ({
  docxFontFamilyKey: (family: string) => family.trim().toLowerCase(),
  probeDocxFontFamilies: mocks.probe,
}));
vi.mock("@/lib/tauri", () => ({
  listFontComponents: mocks.list,
  installFontComponent: mocks.install,
  removeFontComponent: mocks.remove,
  withAssetProgress: mocks.progress,
}));
vi.mock("@/lib/log", () => ({ logError: mocks.log }));

import { hasActiveDocxFontIssue, useDocxFontReport } from "@/hooks/use-docx-font-report";
import { useFontPacksStore } from "@/store/font-packs";
import { DocxFontsPanel } from "./DocxFontsPanel";

const text = en.docx.fonts;
const oneMissing = text.missingCount_one.replace("{{count}}", "1");
const workspace = en.workspace.docxFonts;
const familyScope = { article_type: "research_article", stage: "initial", language: "en" };

const oflLicense = {
  spdx: "OFL-1.1",
  author: "Test Foundry",
  url: "https://example.test/OFL.txt",
};

function world(
  family = "Exact Serif",
  options: {
    basis?: JournalRule["basis_status"];
    ruleScope?: Partial<JournalRule["scope"]>;
    versionId?: string;
  } = {},
): JournalWorld {
  const scope = { ...familyScope };
  return {
    version_id: options.versionId ?? "world-font-1",
    journal_id: "journal-font",
    journal_name: "Example Journal",
    version_ordinal: 1,
    created_at: "2026-11-25T00:00:00Z",
    scope,
    sources: [{ source_id: "guide", kind: "guide_text", name: "Author guide" }],
    rules: [{
      rule_id: "font-rule",
      property: "body_font_family",
      expected: family,
      unit: "font_family",
      basis_status: options.basis ?? "confirmed",
      scope: { ...scope, section_scope: "all", ...options.ruleScope },
      evidence: [{ source_id: "guide", locator: "guide:line:1", quote: `Use ${family}` }],
      limitations: [],
      confirmation_method: "provided_source",
    }],
    coverage_gaps: [],
    limitations: [],
  };
}

function templateWorld(family: string): JournalWorld {
  const target = world();
  target.rules = [];
  target.template = {
    source_id: "original-template",
    normalized_source_id: "normalized-template",
    snapshot_source_id: "template-facts",
    source_sha256: "a".repeat(64),
    original_sha256: "b".repeat(64),
    provenance: null,
    font_requirements: [{ family, roles: ["body", "heading"], scripts: ["latin", "east_asian"] }],
  };
  return target;
}

function catalogPack(
  id: string,
  families: string[],
  overrides: Partial<ComponentInfo> = {},
): ComponentInfo {
  return {
    id,
    label: id,
    description: "",
    approx_bytes: 1024,
    license: { ...oflLicense },
    installed: false,
    kind: "font",
    families,
    ...overrides,
  };
}

function declaration(family: string, active = true, embedded = false): DocxFontDeclaration {
  return { family, active, embedded };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

type PanelProps = Omit<ComponentProps<typeof DocxFontsPanel>, "report">;

function PanelHarness({ checkId, ...props }: PanelProps & { checkId?: string }) {
  const report = useDocxFontReport(props.declarations, props.world, checkId);
  return <DocxFontsPanel {...props} report={report} />;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.probe.mockResolvedValue([]);
  mocks.list.mockResolvedValue([]);
  mocks.install.mockResolvedValue(undefined);
  mocks.remove.mockResolvedValue(undefined);
  mocks.progress.mockImplementation(async (_handlers: unknown, run: () => Promise<unknown>) => run());
  useFontPacksStore.setState({
    packs: [],
    status: "ready",
    installing: null,
    progress: null,
    revision: 0,
    lastError: null,
  });
});

it("waits for a click and offers only the exact OFL family", async () => {
  const exact = catalogPack("ofl-exact", ["Exact Serif"], { label: "Exact OFL" });
  const proprietary = catalogPack("proprietary-exact", ["Exact Serif"], {
    label: "Exact proprietary",
    license: { spdx: "MIT", author: "Vendor", url: "https://example.test/mit" },
  });
  const similar = catalogPack("ofl-similar", ["Exact Serif Display"], { label: "Similar OFL" });
  mocks.list.mockResolvedValue([proprietary, similar, exact]);
  mocks.probe.mockResolvedValue([{ family: "Exact Serif", status: "missing" }]);
  useFontPacksStore.setState({ packs: [], status: "idle" });

  render(<PanelHarness world={world()} declarations={null} />);

  const buttons = await screen.findAllByRole("button", { name: /Install Exact/ });
  expect(buttons).toHaveLength(1);
  const [button] = buttons;
  if (!button) throw new Error("Expected one exact font-pack action");
  expect(button).toHaveTextContent("Exact OFL");
  expect(screen.queryByRole("button", { name: /Exact proprietary|Similar OFL/ })).not.toBeInTheDocument();
  expect(mocks.list).toHaveBeenCalledOnce();
  expect(mocks.install).not.toHaveBeenCalled();
  expect(screen.getByTestId("docx-font-details")).not.toHaveAttribute("open");
  expect(screen.getAllByText(text.confirmed)).toHaveLength(1);
  expect(button).toBeVisible();
  expect(within(screen.getByTestId("docx-font-issue")).queryByText(text.confirmed)).not.toBeInTheDocument();
});

it("uses template font requirements without a journal body-font rule", async () => {
  const pack = catalogPack("ofl-template", ["Template Exact"], { label: "OFL Template" });
  useFontPacksStore.setState({ packs: [pack], status: "ready" });
  mocks.probe.mockResolvedValue([{ family: "Template Exact", status: "missing" }]);

  render(<PanelHarness world={templateWorld("Template Exact")} declarations={null} />);

  const template = await screen.findByTestId("docx-template-font");
  expect(template).toHaveTextContent("Template Exact");
  expect(template).toHaveTextContent(text.requiresTemplate);
  const issue = template.closest("li");
  if (!issue) throw new Error("Expected the template font issue");
  expect(await within(issue).findByRole("button", { name: "Install OFL Template" })).toBeEnabled();
  const detail = screen.getByTestId("docx-font-template-detail");
  expect(detail).toHaveTextContent(workspace.roles.body);
  expect(detail).toHaveTextContent(workspace.scripts.eastAsian);
  expect(screen.getByTestId("docx-font-details")).not.toHaveAttribute("open");
  expect(screen.getByTestId("docx-fonts-panel")).toHaveAttribute("data-active-missing", "false");
  expect(mocks.install).not.toHaveBeenCalled();
});

it("keeps a compact panel hidden until a relevant family is unavailable", async () => {
  mocks.probe.mockImplementation(async (families: readonly string[]) =>
    families.map((family) => ({
      family,
      status: family === "Exact Serif" ? "available" as const : "missing" as const,
    })));

  const view = render(<PanelHarness compact world={world()} declarations={null} />);
  await waitFor(() => expect(mocks.probe).toHaveBeenCalledWith(["Exact Serif"]));
  expect(screen.queryByTestId("docx-fonts-panel")).not.toBeInTheDocument();

  view.rerender(<PanelHarness compact world={null} declarations={[declaration("Missing Face")]} />);
  expect(await screen.findByTestId("docx-fonts-panel")).toHaveTextContent("Missing Face");
  expect(screen.getByTestId("docx-font-summary")).toHaveTextContent(oneMissing);
  expect(screen.queryByTestId("docx-font-fix-all")).not.toBeInTheDocument();
});

it("runs the toolbar action once in StrictMode without opening the font panel", async () => {
  mocks.probe.mockResolvedValue([
    { family: "Arial", status: "missing" },
    { family: "Liberation Sans", status: "available" },
  ]);
  useFontPacksStore.setState({ packs: [], status: "ready" });
  const update = vi.fn();
  const refresh = vi.fn(async () => {});
  const toolbar = { target: document.body, enabled: true, toggle: vi.fn() };
  const declarations = [declaration("Arial")];
  const view = render(<StrictMode><PanelHarness world={null} declarations={declarations} open={false}
    toolbar={toolbar} preview={{ mappings: [], enabled: true, update }} onRefresh={refresh} /></StrictMode>);
  const button = await screen.findByTestId("docx-fix-fonts");
  expect(button).toBeEnabled();
  expect(update).not.toHaveBeenCalled();
  fireEvent.click(button);
  await waitFor(() => expect(button).toBeEnabled());
  view.rerender(<StrictMode><PanelHarness world={null} declarations={declarations} open={false} toolbar={toolbar}
    preview={{ mappings: [{ from: "Arial", to: "Liberation Sans" }], enabled: true, update }} onRefresh={refresh} /></StrictMode>);
  expect(screen.getByTestId("docx-font-summary")).toHaveTextContent(text.updated);
  expect(update).toHaveBeenCalledExactlyOnceWith([{ from: "Arial", to: "Liberation Sans" }]);
  expect(refresh).not.toHaveBeenCalled();
  expect(toolbar.toggle).not.toHaveBeenCalled();
  expect(screen.queryByTestId("docx-fonts-panel")).not.toBeInTheDocument();
});

it("installs every downloadable source pack through one action and refreshes once", async () => {
  const first = catalogPack("ofl-first", ["Exact A"], { label: "Exact A OFL" });
  const second = catalogPack("ofl-second", ["Exact B"], { label: "Exact B OFL" });
  const installed = new Set<string>();
  const available = new Set<string>();
  const byId = new Map([[first.id, "Exact A"], [second.id, "Exact B"]]);
  useFontPacksStore.setState({ packs: [first, second], status: "ready" });
  mocks.list.mockImplementation(async () => [first, second].map((pack) => ({
    ...pack,
    installed: installed.has(pack.id),
  })));
  mocks.install.mockImplementation(async (id: string) => {
    installed.add(id);
    available.add(byId.get(id) ?? "");
  });
  mocks.probe.mockImplementation(async (families: readonly string[]) => families.map((family) => ({
    family,
    status: available.has(family) ? "available" as const : "missing" as const,
  })));
  const update = vi.fn(async () => {});
  const refresh = vi.fn(async () => {});

  render(<PanelHarness world={world("Exact A")} declarations={[declaration("Exact B")]}
    preview={{ mappings: [], enabled: true, update }} onRefresh={refresh} />);

  fireEvent.click(await screen.findByTestId("docx-font-fix-all"));
  expect(await screen.findByText(text.updated)).toBeVisible();
  expect(mocks.install).toHaveBeenCalledWith("ofl-first");
  expect(mocks.install).toHaveBeenCalledWith("ofl-second");
  expect(update).not.toHaveBeenCalled();
  expect(refresh).toHaveBeenCalledOnce();
});

it("keeps an installed but unavailable source unresolved after the probe", async () => {
  const pack = catalogPack("ofl-still-missing", ["Still Missing"], { label: "Still Missing OFL" });
  useFontPacksStore.setState({ packs: [pack], status: "ready" });
  mocks.list.mockResolvedValue([{ ...pack, installed: true }]);
  mocks.probe.mockResolvedValue([{ family: "Still Missing", status: "missing" }]);

  render(<PanelHarness world={world("Still Missing")} declarations={null} />);

  fireEvent.click(await screen.findByTestId("docx-font-fix-all"));
  await waitFor(() => expect(screen.queryByTestId("docx-font-fix-all")).not.toBeInTheDocument());
  expect(screen.getByTestId("docx-font-summary")).toHaveTextContent(oneMissing);
  expect(screen.queryByText(text.updated)).not.toBeInTheDocument();
});

it("installs and switches the display font in one step from the family row", async () => {
  const liberation = catalogPack("liberation-sans", ["Liberation Sans"], { label: "Liberation Sans" });
  const installed = new Set<string>();
  const available = new Set<string>();
  useFontPacksStore.setState({ packs: [liberation], status: "ready" });
  mocks.list.mockImplementation(async () => [{ ...liberation, installed: installed.has(liberation.id) }]);
  mocks.install.mockImplementation(async (id: string) => {
    installed.add(id);
    available.add("Liberation Sans");
  });
  mocks.probe.mockImplementation(async (families: readonly string[]) => families.map((family) => ({
    family,
    status: available.has(family) ? "available" as const : "missing" as const,
  })));
  const update = vi.fn(async () => {});
  const refresh = vi.fn(async () => {});

  render(<PanelHarness world={null} declarations={[declaration("Arial")]}
    preview={{ mappings: [], enabled: true, update }} onRefresh={refresh} />);

  const action = await screen.findByRole("button", { name: "Show in Liberation Sans" });
  expect(action).toBeVisible();
  fireEvent.click(action);
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(mocks.install).toHaveBeenCalledExactlyOnceWith("liberation-sans");
  expect(update).toHaveBeenCalledExactlyOnceWith([{ from: "Arial", to: "Liberation Sans" }]);
  expect(refresh).not.toHaveBeenCalled();
});

it("applies every metric-compatible preview in one batch update", async () => {
  mocks.probe.mockResolvedValue([
    { family: "Arial", status: "missing" },
    { family: "Times New Roman", status: "missing" },
    { family: "Liberation Sans", status: "available" },
    { family: "Liberation Serif", status: "available" },
  ]);
  useFontPacksStore.setState({ packs: [], status: "ready" });
  const update = vi.fn(async () => {});

  render(<PanelHarness world={null} declarations={[declaration("Arial"), declaration("Times New Roman")]}
    preview={{ mappings: [], enabled: true, update }} />);

  fireEvent.click(await screen.findByTestId("docx-font-fix-all"));
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(update).toHaveBeenCalledExactlyOnceWith([
    { from: "Arial", to: "Liberation Sans" },
    { from: "Times New Roman", to: "Liberation Serif" },
  ]);
});

it("leaves a font truthfully unresolved when no exact source or metric preview exists", async () => {
  useFontPacksStore.setState({ packs: [], status: "ready" });
  mocks.probe.mockResolvedValue([{ family: "MS Gothic", status: "missing" }]);
  const update = vi.fn(async () => {});

  render(<PanelHarness world={null} declarations={[declaration("MS Gothic")]}
    preview={{ mappings: [], enabled: true, update }} />);

  expect(await screen.findByText(oneMissing)).toBeVisible();
  expect(screen.queryByRole("button", { name: text.fixAll })).not.toBeInTheDocument();
  expect(mocks.install).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it("keeps missing fonts visible during the automatic recheck and never claims readiness while probing", async () => {
  const initial = deferred<DocxFontAvailability[]>();
  const recheck = deferred<DocxFontAvailability[]>();
  const missing = [{ family: "Exact Serif", status: "missing" as const }];
  const pack = catalogPack("exact-ofl", ["Exact Serif"]);
  useFontPacksStore.setState({ packs: [pack] });
  mocks.list.mockResolvedValue([{ ...pack, installed: true }]);
  mocks.probe.mockReturnValueOnce(initial.promise).mockReturnValue(recheck.promise);

  render(<PanelHarness world={null} declarations={[declaration("Exact Serif")]} />);
  expect(screen.queryByText(text.noneMissing)).not.toBeInTheDocument();
  await act(async () => initial.resolve(missing));

  const fix = screen.getByRole("button", { name: text.fixAll });
  fireEvent.click(fix);
  await waitFor(() => expect(mocks.probe.mock.calls.length).toBeGreaterThan(1));
  expect(screen.getByTestId("docx-fonts-panel")).toHaveAttribute("data-active-missing", "true");
  expect(screen.getByTestId("docx-font-summary")).toHaveTextContent(oneMissing);
  expect(screen.queryByText(text.updated)).not.toBeInTheDocument();
  await act(async () => recheck.resolve([{ family: "Exact Serif", status: "available" }]));
  expect(await screen.findByText(text.updated)).toBeVisible();
});

it("does not apply a metric preview when only the original or a non-editable view is active", async () => {
  useFontPacksStore.setState({ packs: [], status: "ready" });
  mocks.probe.mockResolvedValue([
    { family: "Arial", status: "missing" },
    { family: "Liberation Sans", status: "available" },
  ]);
  const update = vi.fn(async () => {});

  render(<PanelHarness world={null} declarations={[declaration("Arial")]}
    preview={{ mappings: [], enabled: false, update }} />);

  expect(await screen.findByText(oneMissing)).toBeVisible();
  expect(screen.queryByTestId("docx-font-fix-all")).not.toBeInTheDocument();
  expect(update).not.toHaveBeenCalled();
});

it("keeps a template or journal requirement unresolved after only the draft is previewed", async () => {
  useFontPacksStore.setState({ packs: [], status: "ready" });
  mocks.probe.mockResolvedValue([
    { family: "Arial", status: "missing" },
    { family: "Liberation Sans", status: "available" },
  ]);
  const update = vi.fn(async () => {});

  render(<PanelHarness world={world("Arial")} declarations={[declaration("Arial")]}
    preview={{ mappings: [{ from: "Arial", to: "Liberation Sans" }], enabled: true, documentKey: "draft-one", update }} />);

  const panel = await screen.findByTestId("docx-fonts-panel");
  expect(panel).toHaveTextContent(oneMissing);
  expect(panel).toHaveAttribute("data-active-missing", "false");
  expect(screen.getByTestId("docx-font-issue")).toHaveTextContent("Arial");
  expect(screen.queryByRole("button", { name: text.previewMetric.replace("{{family}}", "Liberation Sans") })).not.toBeInTheDocument();
  expect(screen.queryByTestId("docx-font-fix-all")).not.toBeInTheDocument();
  expect(update).not.toHaveBeenCalled();
});

it("reports a remaining journal requirement after auto-previewing the same document font", async () => {
  useFontPacksStore.setState({ packs: [], status: "ready" });
  mocks.probe.mockResolvedValue([
    { family: "Arial", status: "missing" },
    { family: "Liberation Sans", status: "available" },
  ]);
  const update = vi.fn(async () => {});

  render(<PanelHarness world={world("Arial")} declarations={[declaration("Arial")]}
    preview={{ mappings: [], enabled: true, documentKey: "draft-one", update }} />);

  fireEvent.click(await screen.findByTestId("docx-font-fix-all"));
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
  expect(screen.getByTestId("docx-font-summary")).toHaveTextContent(oneMissing);
  expect(update).toHaveBeenCalledExactlyOnceWith([{ from: "Arial", to: "Liberation Sans" }]);
});

it("does not apply a pending preview after the draft identity changes", async () => {
  const pending = deferred<DocxFontAvailability[]>();
  mocks.probe
    .mockResolvedValueOnce([
      { family: "Arial", status: "missing" },
      { family: "Liberation Sans", status: "available" },
    ])
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue([{ family: "Other Serif", status: "available" }]);
  useFontPacksStore.setState({ packs: [], status: "ready" });
  const update = vi.fn(async () => {});
  const preview = { mappings: [] as DocxFontAlias[], enabled: true, documentKey: "draft-one", update };

  const view = render(<PanelHarness world={null} declarations={[declaration("Arial")]} preview={preview} />);
  fireEvent.click(await screen.findByTestId("docx-font-fix-all"));
  await waitFor(() => expect(mocks.probe).toHaveBeenCalledTimes(2));

  view.rerender(<PanelHarness world={null} declarations={[declaration("Arial")]}
    preview={{ ...preview, documentKey: "draft-two" }} />);
  await act(async () => {
    pending.resolve([
      { family: "Arial", status: "missing" },
      { family: "Liberation Sans", status: "available" },
    ]);
    await Promise.resolve();
  });

  expect(update).not.toHaveBeenCalled();
});

it("shows the missing family without an install action for non-OFL or non-exact packs", async () => {
  const proprietary = catalogPack("proprietary-exact", ["Exact Serif"], {
    label: "Exact proprietary",
    license: { spdx: "MIT", author: "Vendor", url: "https://example.test/mit" },
  });
  const similar = catalogPack("ofl-similar", ["Exact Serif Display"], { label: "Similar OFL" });
  useFontPacksStore.setState({ packs: [proprietary, similar], status: "ready" });
  mocks.probe.mockResolvedValue([{ family: "Exact Serif", status: "missing" }]);

  render(<PanelHarness world={world()} declarations={null} />);

  expect(await screen.findByTestId("docx-font-issue")).toHaveTextContent("Exact Serif");
  expect(screen.queryByRole("button", { name: /Install/ })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: text.fixAll })).not.toBeInTheDocument();
  expect(mocks.install).not.toHaveBeenCalled();
});

it("keeps the install action in place while busy, then retries a failure and rechecks", async () => {
  const pack = catalogPack("exact-ofl", ["Exact Serif"], { label: "OFL Exact" });
  useFontPacksStore.setState({ packs: [pack], status: "ready" });
  mocks.list.mockResolvedValue([{ ...pack, installed: true }]);
  let available = false;
  mocks.probe.mockImplementation(async () => [{
    family: "Exact Serif",
    status: available ? "available" : "missing",
  }]);

  const firstInstall = deferred<void>();
  const secondInstall = deferred<void>();
  mocks.install
    .mockReturnValueOnce(firstInstall.promise)
    .mockReturnValueOnce(secondInstall.promise);
  render(<PanelHarness world={null} declarations={[declaration("Exact Serif")]} />);
  const install = await screen.findByRole("button", { name: "Install OFL Exact" });
  fireEvent.click(install);
  expect(install).toBeDisabled();
  expect(install).toHaveTextContent("Install OFL Exact");
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  expect(screen.getByTestId("docx-font-summary")).toHaveTextContent(oneMissing);

  await act(async () => {
    firstInstall.reject(new Error("offline"));
    await Promise.resolve();
  });
  expect(await screen.findByRole("alert")).toHaveTextContent(text.failed);
  expect(mocks.probe).toHaveBeenCalledTimes(1);

  fireEvent.click(install);
  expect(install).toBeDisabled();
  available = true;
  await act(async () => {
    secondInstall.resolve();
    await Promise.resolve();
  });

  expect(await screen.findByText(text.updated)).toBeVisible();
  expect(mocks.install).toHaveBeenCalledTimes(2);
  expect(mocks.probe.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(useFontPacksStore.getState().revision).toBe(1);
});

it("separates active, dormant, unsupported and embedded declarations", async () => {
  mocks.probe.mockResolvedValue([
    { family: "Active Missing", status: "missing" },
    { family: "Dormant Missing", status: "missing" },
    { family: "Unsupported Face", status: "unsupported" },
  ]);
  useFontPacksStore.setState({ packs: [], status: "ready" });

  render(<PanelHarness world={null} declarations={[
    declaration("Active Missing"),
    declaration("Dormant Missing", false),
    declaration("Unsupported Face"),
    declaration("Embedded Face", true, true),
  ]} />);

  expect(await screen.findByText(text.missingCount_other.replace("{{count}}", "2"))).toHaveClass("text-amber-700");
  expect(screen.getByTestId("docx-fonts-panel")).toHaveAttribute("data-active-missing", "true");
  const activeItem = screen.getByText("Active Missing").closest("li");
  if (!activeItem) throw new Error("Expected the active font entry");
  expect(activeItem).toHaveAttribute("data-state", "missing");

  expect(screen.getByText(text.unused_one.replace("{{count}}", "1"))).toBeInTheDocument();
  const dormantItem = screen.getByText("Dormant Missing").closest("li");
  if (!dormantItem) throw new Error("Expected the dormant font entry");
  expect(dormantItem).not.toHaveAttribute("data-testid", "docx-font-issue");

  const unsupportedItem = screen.getByText("Unsupported Face").closest("li");
  if (!unsupportedItem) throw new Error("Expected the unsupported font entry");
  expect(unsupportedItem).toHaveAttribute("data-state", "unsupported");

  expect(screen.getByTestId("docx-font-missing-families")).not.toHaveTextContent("Embedded Face");
  expect(screen.queryByText("Embedded Face")).not.toBeInTheDocument();
  expect(mocks.probe.mock.calls[0]?.[0]).not.toContain("Embedded Face");
});

it("distinguishes unresolved active fonts for the panel entry", () => {
  const report = {
    availability: [
      { family: "Active Missing", status: "missing" as const },
      { family: "Dormant Missing", status: "missing" as const },
      { family: "Available Face", status: "available" as const },
    ],
    checking: false,
    failed: false,
    refresh: vi.fn(),
  };

  expect(hasActiveDocxFontIssue([declaration("Active Missing")], report)).toBe(true);
  expect(hasActiveDocxFontIssue([declaration("Dormant Missing", false)], report)).toBe(false);
  expect(hasActiveDocxFontIssue([declaration("Available Face")], report)).toBe(false);
  expect(hasActiveDocxFontIssue([declaration("Embedded Face", true, true)], report)).toBe(false);
  expect(hasActiveDocxFontIssue([declaration("Active Missing")], report, [{ from: "Active Missing", to: "Fallback" }])).toBe(false);
  expect(hasActiveDocxFontIssue([declaration("Active Missing")], { ...report, availability: null })).toBe(false);
});

it.each(["candidate", "conflict"] as const)("keeps a %s rule informational", async (basis) => {
  render(<PanelHarness world={world("Exact Serif", { basis })} declarations={null} />);

  expect(screen.getByText(text.unconfirmed)).toBeInTheDocument();
  expect(screen.queryByTestId("docx-font-issue")).not.toBeInTheDocument();
  expect(mocks.probe).not.toHaveBeenCalled();
  expect(mocks.install).not.toHaveBeenCalled();
});

it.each(["article_type", "stage", "language"] as const)(
  "keeps a confirmed rule outside the %s scope informational",
  async (field) => {
    const target = world("Exact Serif", { ruleScope: { [field]: "other" } });
    render(<PanelHarness world={target} declarations={null} />);

    expect(screen.getByText(text.outsideScope)).toBeInTheDocument();
    expect(screen.queryByTestId("docx-font-issue")).not.toBeInTheDocument();
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(mocks.install).not.toHaveBeenCalled();
  },
);

it("ignores a late probe result after the selected journal version changes", async () => {
  const oldResponse = deferred<DocxFontAvailability[]>();
  const newResponse = deferred<DocxFontAvailability[]>();
  mocks.probe.mockImplementation((families: readonly string[]) => {
    if (families.includes("Old Serif")) return oldResponse.promise;
    if (families.includes("New Serif")) return newResponse.promise;
    return Promise.resolve([]);
  });

  const view = render(<PanelHarness world={world("Old Serif", { versionId: "world-old" })} declarations={null} />);
  await waitFor(() => expect(mocks.probe).toHaveBeenCalledWith(["Old Serif"]));

  view.rerender(<PanelHarness world={world("New Serif", { versionId: "world-new" })} declarations={null} />);
  await waitFor(() => expect(mocks.probe).toHaveBeenCalledWith(["New Serif"]));

  await act(async () => {
    newResponse.resolve([{ family: "New Serif", status: "available" }]);
    await Promise.resolve();
  });
  await waitFor(() => expect(screen.queryByTestId("docx-font-issue")).not.toBeInTheDocument());
  expect(screen.getByText(text.noneMissing)).toBeInTheDocument();

  await act(async () => {
    oldResponse.resolve([{ family: "Old Serif", status: "missing" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(screen.getByText(text.noneMissing)).toBeInTheDocument();
  expect(screen.queryByTestId("docx-font-issue")).not.toBeInTheDocument();
  expect(screen.queryByText("Old Serif")).not.toBeInTheDocument();
});

it("previews a fallback, undoes it, and hides preview actions without an editor", async () => {
  const update = vi.fn(async () => {});
  const mappings: DocxFontAlias[] = [];
  const preview = { mappings, enabled: true, update };
  mocks.probe.mockResolvedValue([
    { family: "Arial", status: "missing" },
    { family: "Liberation Sans", status: "available" },
  ]);

  const view = render(<PanelHarness world={null} declarations={[declaration("Arial")]} preview={preview} />);
  const previewLabel = text.previewMetric.replace("{{family}}", "Liberation Sans");
  const choice = await screen.findByTestId("docx-font-preview-choice");
  expect(choice).toBeVisible();
  fireEvent.click(await screen.findByRole("button", { name: previewLabel }));
  await waitFor(() => expect(update).toHaveBeenCalledWith([{ from: "Arial", to: "Liberation Sans" }]));

  const mapping: DocxFontAlias[] = [{ from: "Arial", to: "Liberation Sans" }];
  view.rerender(<PanelHarness world={null} declarations={[declaration("Arial")]} preview={{ ...preview, mappings: mapping }} />);
  expect(screen.getByTestId("docx-font-preview-mapping")).toHaveTextContent(
    text.previewMapping.replace("{{from}}", "Arial").replace("{{to}}", "Liberation Sans"),
  );
  expect(screen.getByTestId("docx-fonts-panel")).toHaveAttribute("data-active-missing", "false");
  const undo = text.removePreview.replace("{{family}}", "Arial");
  fireEvent.click(screen.getByRole("button", { name: undo }));
  await waitFor(() => expect(update).toHaveBeenLastCalledWith([{ from: "Arial", to: null }]));

  view.rerender(<PanelHarness world={null} declarations={[declaration("Arial")]}
    preview={{ ...preview, mappings: mapping, enabled: false }} />);
  expect(screen.getByRole("button", { name: undo })).toBeDisabled();

  view.rerender(<PanelHarness world={null} declarations={[declaration("Arial")]}
    preview={{ ...preview, mappings: [], enabled: false }} />);
  expect(screen.queryByRole("button", { name: previewLabel })).not.toBeInTheDocument();

  const probeCalls = mocks.probe.mock.calls.length;
  const refresh = screen.getByTestId("docx-font-refresh");
  expect(screen.getByTestId("docx-font-details")).not.toHaveAttribute("open");
  fireEvent.click(screen.getByText(text.details));
  expect(screen.getByTestId("docx-font-details")).toHaveAttribute("open");
  fireEvent.click(refresh);
  await waitFor(() => expect(mocks.probe.mock.calls.length).toBeGreaterThan(probeCalls));
});

it("reports a failed probe without offering a guessed download", async () => {
  const pack = catalogPack("ofl-exact", ["Exact Serif"], { label: "Exact OFL" });
  useFontPacksStore.setState({ packs: [pack], status: "ready" });
  mocks.probe.mockRejectedValue(new Error("probe unavailable"));

  render(<PanelHarness world={world()} declarations={null} />);

  expect(await screen.findByRole("alert")).toHaveTextContent(text.probeFailed);
  expect(screen.queryByRole("button", { name: /Install/ })).not.toBeInTheDocument();
  expect(mocks.install).not.toHaveBeenCalled();
});

it("keeps a font load failure actionable without displaying the native error", async () => {
  mocks.probe.mockResolvedValue([{ family: "Exact Serif", status: "missing" }]);

  render(<PanelHarness world={world()} declarations={null} loadFailed />);

  expect(await screen.findByRole("alert")).toHaveTextContent(text.editorFontFailed);
  expect(screen.getByTestId("docx-font-error")).toHaveAttribute("data-kind", "load");
  expect(screen.queryByText(text.noneMissing)).not.toBeInTheDocument();
  expect(screen.queryByTestId("docx-font-load-diagnostics")).not.toBeInTheDocument();

  const calls = mocks.probe.mock.calls.length;
  fireEvent.click(screen.getByTestId("docx-font-retry"));
  await waitFor(() => expect(mocks.probe.mock.calls.length).toBeGreaterThan(calls));
});

it("shows catalog failure without claiming the family is unavailable", async () => {
  useFontPacksStore.setState({ packs: [], status: "idle" });
  mocks.list.mockRejectedValue(new Error("catalog offline"));
  mocks.probe.mockResolvedValue([{ family: "Exact Serif", status: "missing" }]);

  render(<PanelHarness world={world()} declarations={null} />);

  expect(await screen.findByRole("alert")).toHaveTextContent(text.catalogFailed);
  expect(useFontPacksStore.getState().status).toBe("error");
  expect(mocks.list).toHaveBeenCalledOnce();
  expect(mocks.log).toHaveBeenCalledOnce();
  expect(mocks.install).not.toHaveBeenCalled();
});

it("does not expose a refresh callback result when the editor is unavailable", async () => {
  mocks.probe.mockResolvedValue([{ family: "Exact Serif", status: "missing" }]);

  render(<PanelHarness world={world()} declarations={null} />);

  expect(await screen.findByTestId("docx-font-issue")).toHaveAttribute("data-state", "missing");
  fireEvent.click(screen.getByText(text.details));
  fireEvent.click(screen.getByTestId("docx-font-refresh"));

  await waitFor(() => expect(mocks.probe.mock.calls.length).toBeGreaterThan(1));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
