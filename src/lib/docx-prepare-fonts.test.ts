import { beforeEach, expect, it, vi } from "vitest";
import type { JournalWorld } from "@/lib/journal-workbench";
import type { ComponentInfo } from "@/lib/tauri";
import { docxPreviewFont, findDocxFontPack, inspectRequiredDocxFonts, requiredDocxFontFamilies } from "./docx-prepare-fonts";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

function world(): JournalWorld {
  const scope = { article_type: "research", stage: "submission", language: "en" };
  const confirmed: JournalWorld["rules"][number] = {
    rule_id: "confirmed", property: "body_font_family", expected: "Exact Serif",
    scope: { ...scope, section_scope: "body" }, unit: "font_family", basis_status: "confirmed",
    evidence: [{ source_id: "guide", locator: "p1", quote: "Use Exact Serif." }],
    limitations: [], confirmation_method: "manual",
  };
  return {
    journal_id: "journal", journal_name: "Journal", version_id: "world-1", version_ordinal: 1,
    created_at: "2026-11-15T00:00:00Z", scope, sources: [], coverage_gaps: [], limitations: [],
    rules: [
      confirmed,
      { ...confirmed, rule_id: "candidate", expected: "Candidate Sans", basis_status: "candidate" },
      { ...confirmed, rule_id: "duplicate", expected: "  EXACT SERIF  " },
      { ...confirmed, rule_id: "wrong-unit", expected: "Wrong Unit", unit: "effective_format" },
      ...(["article_type", "stage", "language"] as const).map((field) => ({
        ...confirmed, rule_id: field, expected: `Outside ${field}`, scope: { ...confirmed.scope, [field]: "different" },
      })),
    ],
    template: {
      source_id: "template", normalized_source_id: "normalized", snapshot_source_id: "snapshot",
      source_sha256: "a".repeat(64), original_sha256: "b".repeat(64), provenance: null,
      font_requirements: [
        { family: "exact serif", roles: ["body"], scripts: ["latin"] },
        { family: "Template Font", roles: ["heading"], scripts: ["latin"] },
        { family: "CJK Font", roles: ["caption"], scripts: ["east_asian"] },
      ],
    },
  };
}

beforeEach(() => { invoke.mockReset(); });

it("collects confirmed in-scope journal and template families once and in source order", () => {
  expect(requiredDocxFontFamilies(world())).toEqual(["Exact Serif", "Template Font", "CJK Font"]);
  expect(requiredDocxFontFamilies(null)).toEqual([]);
});

it("prepares required fonts by probing the local inventory without any download", async () => {
  invoke.mockResolvedValue([
    { family: "Exact Serif", status: "available" },
    { family: "Template Font", status: "missing" },
    { family: "CJK Font", status: "unsupported" },
  ]);
  expect(await inspectRequiredDocxFonts(world())).toEqual({ families: [
    { family: "Exact Serif", state: "available" },
    { family: "Template Font", state: "missing" },
    { family: "CJK Font", state: "unsupported" },
  ] });
  expect(invoke).toHaveBeenCalledExactlyOnceWith("probe_docx_font_families", { families: ["Exact Serif", "Template Font", "CJK Font"] });
});

it("skips an empty inventory request and propagates probe failures", async () => {
  expect(await inspectRequiredDocxFonts(null)).toEqual({ families: [] });
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockRejectedValue(new Error("font probe failed"));
  await expect(inspectRequiredDocxFonts(world())).rejects.toThrow("font probe failed");
});

it("offers only exact, licensed Word catalog matches", () => {
  const exact = { id: "carlito", kind: "font", license: { spdx: "OFL-1.1" }, families: ["Carlito"] } as ComponentInfo;
  const others = [
    { ...exact, id: "bundle", kind: "typst-font" },
    { ...exact, id: "licensed", license: { ...exact.license, spdx: "LicenseRef-Proprietary" } },
    { ...exact, id: "display", families: ["Carlito Display"] },
    { ...exact, license: null }, { ...exact, families: undefined },
  ] as ComponentInfo[];
  expect(findDocxFontPack(others, "Carlito")).toBeUndefined();
  expect(findDocxFontPack([...others, exact], "  CARLITO ")).toBe(exact);
});

it("offers only metric-compatible preview mappings and leaves other fonts alone", () => {
  expect(docxPreviewFont(" Calibri ")).toEqual({ family: "Carlito", metric: true });
  expect(docxPreviewFont("ＭＳ ゴシック")).toBeUndefined();
  expect(docxPreviewFont("Courier New")?.metric).toBe(true);
  expect(docxPreviewFont("Courier")).toBeUndefined();
  expect(docxPreviewFont("Cambria Math")).toBeUndefined();
});
