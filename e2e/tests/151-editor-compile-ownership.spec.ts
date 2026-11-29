import { createHash } from "node:crypto";
import type { CompileSuccessCheckpoint } from "../../src/lib/compile-checkpoint";
import { expect, test } from "../fixtures";
import {
  compileAndProbe,
  createBlankProject,
  createProjectFromTemplate,
  getCompiledPdfProbe,
  openProject,
  openRailTab,
  readCompiledPdfBase64,
  readProjectText,
  setEditorCaretAfter,
  type Page,
} from "../helpers";

function compileState(page: Page) {
  return page.evaluate<{
    projectId: string;
    mainDocument: string;
    engine: string;
    status: string;
    checkpoint: CompileSuccessCheckpoint | null;
    current: boolean;
    previewSha256: string | null;
  }>(`Promise.all([import("/src/store/files.ts"), import("/src/store/compile.ts")]).then(async ([files, compile]) => {
    const { projectId, mainDoc, engine } = files.useFilesStore.getState();
    const { lastCompileCheckpoint: checkpoint, pdfBytes, status } = compile.useCompileStore.getState();
    const previewSha256 = pdfBytes ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", pdfBytes)),
      byte => byte.toString(16).padStart(2, "0")).join("") : null;
    return { projectId, mainDocument: mainDoc, engine: engine.id, status, checkpoint,
      current: compile.isCompileCheckpointCurrent(checkpoint), previewSha256 };
  })`);
}

async function compiledDiskSha256(page: Page) {
  const disk = Buffer.from(await readCompiledPdfBase64(page), "base64");
  expect(disk.subarray(0, 5).toString()).toBe("%PDF-");
  return createHash("sha256").update(disk).digest("hex");
}

function preflightPages(page: Page) {
  return page.evaluate<string>(`import("/src/store/preflight.ts").then(m => m.usePreflightStore.getState().pageText.join("\\n"))`);
}

test("LaTeX and Typst previews and preflight use only the current project's real PDF", async ({ tauriPage: page }) => {
  test.setTimeout(420_000);
  const build = async (mainDocument: string, engine: string, marker: string) => {
    await setEditorCaretAfter(page, "here.");
    await page.keyboard.insertText(` ${marker}`);
    await expect(page.locator(".cm-content")).toContainText(marker);
    expect((await compileAndProbe(page)).text).toContain(marker);
    expect(await readProjectText(page, mainDocument)).toContain(marker);

    const state = await compileState(page);
    expect(state).toMatchObject({ mainDocument, engine, current: true });
    expect(state.checkpoint).toMatchObject({
      projectId: state.projectId, mainDocument, outputRevision: expect.any(Number), outputId: expect.any(String),
    });
    expect(state.previewSha256).toBe(await compiledDiskSha256(page));
    return state;
  };
  const check = async (marker: string, otherMarker: string) => {
    await openRailTab(page, "Preflight Checks");
    const panel = page.getByTestId("preflight-panel");
    await expect(panel).toBeVisible();
    expect(await preflightPages(page)).toBe("");
    await panel.locator('button[aria-label$="Run Accessibility" i]').click();
    await expect(panel).toHaveAttribute("data-report", "true", { timeout: 60_000 });
    const text = await preflightPages(page);
    expect(text).toContain(marker);
    expect(text).not.toContain(otherMarker);
  };

  const suffix = Date.now().toString(36);
  const latexProject = `Compile ownership TeX ${suffix}`;
  await createBlankProject(page, latexProject);
  await page.evaluate(`import("/src/store/compile.ts").then(m => m.useCompileStore.getState().setAutoCompile(false))`);
  const latex = await build("main.tex", "latex", "LATEXOWNER");
  await check("LATEXOWNER", "TYPSTOWNER");

  await page.click('[title="Back to library"]');
  await createProjectFromTemplate(page, "blank-typst", `Compile ownership Typst ${suffix}`);
  const typst = await build("main.typ", "typst", "TYPSTOWNER");
  expect(typst.projectId).not.toBe(latex.projectId);
  expect(typst.previewSha256).not.toBe(latex.previewSha256);
  await check("TYPSTOWNER", "LATEXOWNER");

  await page.click('[title="Back to library"]');
  await openProject(page, latexProject);
  await expect(page.locator(".cm-content")).toContainText("LATEXOWNER");
  await expect.poll(async () => {
    const state = await compileState(page);
    return {
      projectId: state.projectId,
      mainDocument: state.mainDocument,
      engine: state.engine,
      status: state.status,
      current: state.current,
      checkpoint: state.checkpoint && {
        projectId: state.checkpoint.projectId,
        mainDocument: state.checkpoint.mainDocument,
        outputRevision: state.checkpoint.outputRevision,
        outputId: state.checkpoint.outputId,
      },
    };
  }, { timeout: 120_000 }).toMatchObject({
    projectId: latex.projectId,
    mainDocument: "main.tex",
    engine: "latex",
    status: "success",
    current: true,
    checkpoint: {
      projectId: latex.projectId,
      mainDocument: "main.tex",
      outputRevision: expect.any(Number),
      outputId: expect.any(String),
    },
  });
  const reopened = await compileState(page);
  expect(reopened.previewSha256).toBe(await compiledDiskSha256(page));
  expect(reopened.previewSha256).not.toBe(typst.previewSha256);
  const probe = await getCompiledPdfProbe(page);
  expect(probe.text).toContain("LATEXOWNER");
  expect(probe.text).not.toContain("TYPSTOWNER");
  await check("LATEXOWNER", "TYPSTOWNER");
});
