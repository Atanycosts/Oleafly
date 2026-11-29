// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { webcrypto } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64 } from "./base64";
import { compileDocxEquation, DocxEquationConversionError } from "./docx-equation-conversion";
import { convertAdHoc } from "./tauri";

vi.mock("./tauri", () => ({ convertAdHoc: vi.fn() }));

const M = "http://schemas.openxmlformats.org/officeDocument/2006/math";
const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const pandoc = resolve("src-tauri/binaries/pandoc-aarch64-apple-darwin");
const run = (text: string, properties = "") => `<m:r>${properties ? `<m:rPr>${properties}</m:rPr>` : ""}<m:t>${text}</m:t></m:r>`;
const accent = (mark: string, body = run("y")) => `<m:acc><m:accPr><m:chr m:val="${mark}"/></m:accPr><m:e>${body}</m:e></m:acc>`;

function conversion(body: string, report: string[] = []) {
  return {
    kind: "binary" as const, text: null,
    dataBase64: bytesToBase64(zipSync({ "word/document.xml": strToU8(`<w:document xmlns:w="${W}" xmlns:m="${M}"><w:body>${body}</w:body></w:document>`) })),
    fileName: "converted.docx", mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    files: [], report,
  };
}

function equation(content: string) {
  return conversion(`<w:p><m:oMathPara><m:oMath>${content}</m:oMath></m:oMathPara></w:p>`);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("crypto", webcrypto);
});

it("preserves the exact source context and emits one inline Flat OPC equation", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(run("x")));
  const input = { latex: "\\vr{x}", macros: "\\newcommand{\\vr}[1]{\\mathit{#1}}", display: false };
  const result = await compileDocxEquation(input);
  expect(convertAdHoc).toHaveBeenCalledWith({ source: "latex", target: "docx", report: true, text: `${input.macros}\n\\(\n${input.latex}\n\\)` });
  expect(result).toMatchObject({ latex: input.latex, macros: input.macros, warnings: [], shape: { expectedMathObjects: 1, actualMathObjects: 1, display: false } });
  expect(result.sourceHash).toMatch(/^[a-f0-9]{64}$/);
  expect(result.snippet).toContain('pkg:name="/word/document.xml"');
  expect(result.snippet).not.toContain("oMathPara");
  expect(new DOMParser().parseFromString(result.snippet, "application/xml").getElementsByTagNameNS(M, "oMath")).toHaveLength(1);
  const another = await compileDocxEquation({ ...input, macros: "\\newcommand{\\vr}[1]{#1}" });
  expect(another.sourceHash).not.toBe(result.sourceHash);
});

it.each([
  "", "$x$", "\\[x\\]", "x\\(y\\)", "{x", "\\label{eq:1}x", "x\\tag{1}",
  "\\begin{equation}x\\end{equation}", "\\documentclass{article}x",
  "\\begin{algorithm}\\KwIn{$x$}\\end{algorithm}", "\\input{paper.tex}",
  "\\newcommand{\\x}{x}\\x", "\\text{\\label{x}}", "x".repeat(16_385),
])("rejects a document, algorithm, delimiter or numbering command before conversion (%s)", async (latex) => {
  await expect(compileDocxEquation({ latex })).rejects.toBeInstanceOf(DocxEquationConversionError);
  expect(convertAdHoc).not.toHaveBeenCalled();
});

it.each([
  "\\input{macros.tex}", "\\def\\x{x}", "\\newcommand{\\x}{x}unexpected",
  "\\newcommand{\\x}{\\label{eq:1}}", "\\newcommand{\\end}{x}",
  "\\newcommand{\\x}{\\begin{algorithm}x\\end{algorithm}}",
])("limits macro context to explicit math declarations (%s)", async (macros) => {
  await expect(compileDocxEquation({ latex: "x", macros })).rejects.toMatchObject({ code: "invalid-macros" });
  expect(convertAdHoc).not.toHaveBeenCalled();
});

it("reports a real undefined macro from the independent math parser", async () => {
  await expect(compileDocxEquation({ latex: "\\UnknownMath{x}+y" })).rejects.toMatchObject({
    code: "math-parse", message: expect.stringContaining("declare custom commands in macros"),
    diagnostics: [expect.stringContaining("UnknownMath")],
  });
  expect(convertAdHoc).not.toHaveBeenCalled();
});

it("keeps actual Pandoc warnings visible instead of claiming a converted equation", async () => {
  const report = ["Could not convert TeX math x, rendering as TeX:"];
  vi.mocked(convertAdHoc).mockResolvedValue(conversion("<w:p><w:r><w:t>$x$</w:t></w:r></w:p>", report));
  await expect(compileDocxEquation({ latex: "x" })).rejects.toMatchObject({
    code: "conversion-loss", message: expect.stringContaining("equivalent LaTeX that preserves the math"), diagnostics: report,
  });
});

it.each([
  "<w:p><w:r><w:t>$x$</w:t></w:r></w:p>",
  `<w:p><m:oMath>${run("x")}</m:oMath><m:oMath>${run("y")}</m:oMath></w:p>`,
  `<w:p><m:oMath>${run("x")}</m:oMath><w:r><w:t>lost prose</w:t></w:r></w:p>`,
  `<w:p><m:oMath>${run("x")}</m:oMath><w:r><w:drawing/></w:r></w:p>`,
  "<w:p><m:oMath/></w:p>",
])("refuses missing math, extra objects and non-math text (%s)", async (body) => {
  vi.mocked(convertAdHoc).mockResolvedValue(conversion(body));
  await expect(compileDocxEquation({ latex: "x" })).rejects.toMatchObject({ code: "conversion-loss" });
});

it("corrects only source-aligned bold tokens and preserves boldsymbol", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(run("x", '<m:sty m:val="bi"/>') + run("+") + run("y", '<m:sty m:val="bi"/>') + run("+") + run("1", '<m:sty m:val="b"/>')));
  const result = await compileDocxEquation({ latex: "\\mathbf{x}+\\boldsymbol{y}+\\mathbf{1}" });
  const root = new DOMParser().parseFromString(result.omml, "application/xml");
  expect(Array.from(root.getElementsByTagNameNS(M, "sty")).map((element) => element.getAttributeNS(M, "val"))).toEqual(["b", "bi", "b"]);
  expect(result.shape.variantCorrections).toEqual([{ sourceTokenIndex: 0, text: "x", expectedVariant: "bold", originalStyle: "bi", correctedStyle: "b" }]);
  expect(result.warnings).toHaveLength(1);
});

it("does not correct bold when the independent source tokens cannot be aligned exactly", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(run("y", '<m:sty m:val="bi"/>')));
  await expect(compileDocxEquation({ latex: "\\mathbf{x}" })).rejects.toMatchObject({ code: "conversion-loss" });
});

it("detects partial mathematical text loss even when one OMML object remains", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(run("x")));
  await expect(compileDocxEquation({ latex: "x+y" })).rejects.toMatchObject({ code: "conversion-loss" });
});

it("accepts an equivalent native OMML accent mark", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(accent("\u0302")));
  await expect(compileDocxEquation({ latex: "\\hat{y}" })).resolves.toMatchObject({ shape: { structures: expect.arrayContaining(["acc"]) } });
  vi.mocked(convertAdHoc).mockResolvedValue(equation(`<m:acc><m:e>${run("y")}</m:e></m:acc>`));
  await expect(compileDocxEquation({ latex: "\\hat{y}" })).resolves.toMatchObject({ shape: { structures: expect.arrayContaining(["acc"]) } });
});

it("refuses an accent whose mark changed between LaTeX and OMML", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(accent("\u0301")));
  await expect(compileDocxEquation({ latex: "\\hat{y}" })).rejects.toMatchObject({
    code: "conversion-loss",
    message: expect.stringMatching(/position 1 changed from circumflex .* to acute accent .*\/m:oMath\/m:acc\[1\]/),
  });
});

it("refuses a missing or multi-character native accent mark", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(run("y")));
  await expect(compileDocxEquation({ latex: "\\hat{y}" })).rejects.toMatchObject({
    code: "conversion-loss",
    message: expect.stringContaining("has 1 accent, but Pandoc emitted 0 OMML accents"),
  });
  vi.mocked(convertAdHoc).mockResolvedValue(equation(accent("^^")));
  await expect(compileDocxEquation({ latex: "\\hat{y}" })).rejects.toMatchObject({
    code: "conversion-loss",
    message: expect.stringContaining("must be one character"),
  });
});

it("refuses lost mathematical alphabets instead of deleting their meaning", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(run("R")));
  await expect(compileDocxEquation({ latex: "\\mathbb{R}" })).rejects.toMatchObject({ code: "style-fidelity" });
});

describe.skipIf(!existsSync(pandoc))("native Pandoc equation conversion", () => {
  beforeEach(() => {
    vi.mocked(convertAdHoc).mockImplementation(async (request) => {
      const bytes = execFileSync(pandoc, ["--from=latex", "--to=docx", "--sandbox"], { input: request.text, maxBuffer: 1024 * 1024 });
      return { kind: "binary", text: null, dataBase64: bytesToBase64(bytes), fileName: "converted.docx", mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", files: [], report: [] };
    });
  });

  it.each([
    ["\\frac{x_i^2+1}{\\sqrt{y}}", "f"],
    ["\\sum_{i=1}^n x_i", "nary"],
    ["\\mathbb{R}^d", "scr"],
    ["U^{\\mathsf{T}}", "scr"],
    ["\\begin{aligned}a&=b+c\\\\d&=e-f\\end{aligned}", "eqArr"],
    ["\\begin{split}a&=b\\\\&=c\\end{split}", "eqArr"],
    ["f(x)=\\begin{cases}x&x>0\\\\0&x<0\\end{cases}", "m"],
    ["\\operatorname{Law}(X)", "r"],
    ["\\mathbf{x}+\\boldsymbol{y}", "sty"],
    ["\\hat{y}", "acc"],
    ["\\vec{x}+\\bar{x}", "acc"],
  ])("converts %s into one OMML equation containing %s", async (latex, structure) => {
    const result = await compileDocxEquation({ latex });
    expect(result.shape.structures).toContain(structure);
    expect(result.shape.actualMathObjects).toBe(1);
  });

  it.each([
    ["\\overbrace{x+y}^{n}", "groupChr", 0],
    ["\\overparen{x}", "groupChr", 0],
    ["\\overline{x}", "bar", 0],
    ["\\overset{!}{=}", "limUpp", 0],
    ["\\overset{\\rightarrow}{x}", "limUpp", 0],
    ["\\underset{\\rightarrow}{x}", "limLow", 0],
    ["\\underbrace{x+y}_{n}", "limLow", 0],
    ["\\overbrace{\\hat{x}}", "groupChr", 1],
    ["\\underleftarrow{x}", "acc", 1],
    ["\\underrightarrow{x}", "acc", 1],
    ["\\dddot{x}", "acc", 1],
    ["\\ddddot{x}", "acc", 1],
    ["\\widehat{x}+\\widetilde{y}+\\dot{a}+\\ddot{b}+\\acute{c}+\\grave{d}+\\breve{e}+\\check{f}+\\mathring{g}", "acc", 9],
    ["\\overleftarrow{x}+\\overrightarrow{y}+\\overleftrightarrow{z}", "acc", 3],
  ])("separates ordinary scripts from native accents for %s", async (latex, structure, accents) => {
    const result = await compileDocxEquation({ latex });
    expect(result.shape.structures).toContain(structure);
    const root = new DOMParser().parseFromString(result.omml, "application/xml");
    expect(root.getElementsByTagNameNS(M, "acc")).toHaveLength(accents);
  });

  it("converts explicit macro context without importing a source document", async () => {
    const result = await compileDocxEquation({ latex: "\\vect{x}+\\Law(X)", macros: "\\newcommand{\\vect}[1]{\\mathbf{#1}}\n\\DeclareMathOperator{\\Law}{Law}" });
    expect(result.omml).toContain('m:val="b"');
    expect(result.shape.variantCorrections[0]).toMatchObject({ text: "x", expectedVariant: "bold" });
  });

  it("retains the exact native accent mark instead of a precomposed letter", async () => {
    const result = await compileDocxEquation({ latex: "\\hat{\\mathbf{z}}" });
    const root = new DOMParser().parseFromString(result.omml, "application/xml");
    const acc = root.getElementsByTagNameNS(M, "acc")[0];
    if (!acc) throw new Error("Expected a native OMML accent");
    expect(acc.getElementsByTagNameNS(M, "chr")[0]?.getAttributeNS(M, "val")).toBe("\u0302");
    expect(Array.from(acc.getElementsByTagNameNS(M, "t")).map((node) => node.textContent).join("")).toBe("z");
    expect(Array.from(acc.getElementsByTagNameNS(M, "sty")).map((node) => node.getAttributeNS(M, "val"))).toEqual(["b"]);
    expect(result.omml).not.toContain("ẑ");
  });
});

it("accepts harmless whitespace and comments around explicit macro declarations", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(run("x")));
  await expect(compileDocxEquation({
    latex: "x",
    macros: " % keep declarations local\n\n\\newcommand{\\identity}[1]{#1}\n",
  })).resolves.toMatchObject({ latex: "x" });
  expect(convertAdHoc).toHaveBeenCalledOnce();
});

it.each([
  ["\\begin{align}x&=y\\end{align}"],
  ["\\begin{minipage}x\\end{minipage}"],
])("rejects a non-math environment before conversion (%s)", async (latex) => {
  await expect(compileDocxEquation({ latex })).rejects.toMatchObject({
    code: "invalid-source",
    message: expect.stringContaining("use aligned or gathered without outer delimiters or numbering"),
  });
  expect(convertAdHoc).not.toHaveBeenCalled();
});

it.each([
  "\\DeclareMathOperator{Missing}{x}",
  "\\newcommand{\\nested}{\\begin{align}x\\end{align}}",
  "\\renewcommand{\\x}",
])("rejects malformed or non-math macro declarations (%s)", async (macros) => {
  await expect(compileDocxEquation({ latex: "x", macros })).rejects.toMatchObject({
    code: "invalid-macros",
  });
  expect(convertAdHoc).not.toHaveBeenCalled();
});

it("reports a DOCX package that does not contain word/document.xml", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue({
    ...conversion(""),
    dataBase64: bytesToBase64(zipSync({
      "word/other.xml": strToU8("<document/>"),
    })),
  });
  await expect(compileDocxEquation({ latex: "x" })).rejects.toMatchObject({
    code: "conversion-loss",
    message: expect.stringContaining("Could not read the equation DOCX"),
  });
});

it("reports malformed XML inside the converted DOCX", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue({
    ...conversion(""),
    dataBase64: bytesToBase64(zipSync({
      "word/document.xml": strToU8(`<w:document xmlns:w="${W}"><w:body>`),
    })),
  });
  await expect(compileDocxEquation({ latex: "x" })).rejects.toMatchObject({
    code: "conversion-loss",
    message: expect.stringContaining("invalid XML"),
  });
});

it("rejects a converter response that is not a DOCX binary", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue({
    kind: "text",
    text: "<pkg:package/>",
    dataBase64: null,
    fileName: "equation.xml",
    mediaType: "application/xml",
    files: [],
    report: [],
  } as never);
  await expect(compileDocxEquation({ latex: "x" })).rejects.toMatchObject({
    code: "conversion",
    message: "Pandoc did not return a DOCX equation.",
  });
});

it("accepts an explicit normal-text style", async () => {
  vi.mocked(convertAdHoc).mockResolvedValue(equation(
    `<m:r><m:rPr><m:nor/></m:rPr><m:t>x</m:t></m:r>` +
    `${run("y")}`,
  ));
  await expect(compileDocxEquation({ latex: "\\mathrm{x}+y" })).resolves.toMatchObject({
    warnings: [],
    shape: { mathVariants: ["normal"] },
  });
});
