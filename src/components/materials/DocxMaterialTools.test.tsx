// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import editor from "@/i18n/locales/en/editor.json";
import researchTools from "@/i18n/locales/en/researchTools.json";
import { DocxMaterialTools } from "./DocxMaterialTools";

const editorFocusLabel = "Editor";

function callbacks() {
  return { onViewChange: vi.fn(), onOpenVersions: vi.fn(), onAnnotateWhole: vi.fn(async () => {}), onAnnotateSelection: vi.fn(async () => {}) };
}

async function openMore() {
  fireEvent.pointerDown(screen.getByTestId("docx-more"), { button: 0, ctrlKey: false });
  return screen.findByRole("menu");
}

async function closeMore() {
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
}

it("uses one annotation button that follows the selection without taking focus from the editor", async () => {
  const actions = callbacks();
  const view = (selectionAvailable: boolean) => <>
    <button type="button" data-testid="editor">{editorFocusLabel}</button>
    <DocxMaterialTools view="working" selectionAvailable={selectionAvailable} {...actions} />
  </>;
  const rendered = render(view(false));
  const editorButton = screen.getByTestId("editor");
  editorButton.focus();

  const whole = screen.getByRole("button", { name: editor.materials.annotateWhole });
  expect(screen.getAllByRole("button", { name: editor.materials.annotateWhole })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: editor.materials.annotateSelection })).not.toBeInTheDocument();
  expect(fireEvent.mouseDown(whole)).toBe(false);
  expect(document.activeElement).toBe(editorButton);
  await act(async () => fireEvent.click(whole));
  expect(actions.onAnnotateWhole).toHaveBeenCalledOnce();
  expect(actions.onAnnotateSelection).not.toHaveBeenCalled();

  rendered.rerender(view(true));
  const selected = screen.getByRole("button", { name: editor.materials.annotateSelection });
  expect(screen.getAllByRole("button", { name: editor.materials.annotateSelection })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: editor.materials.annotateWhole })).not.toBeInTheDocument();
  expect(fireEvent.mouseDown(selected)).toBe(false);
  expect(document.activeElement).toBe(editorButton);
  await act(async () => fireEvent.click(selected));
  expect(actions.onAnnotateSelection).toHaveBeenCalledOnce();
});

it("offers whole-draft annotation in More only while a selection exists", async () => {
  const actions = callbacks();
  const view = (selectionAvailable: boolean) => (
    <DocxMaterialTools view="working" selectionAvailable={selectionAvailable} {...actions} />
  );
  const rendered = render(view(false));
  const menu = await openMore();
  expect(within(menu).queryByRole("menuitem", { name: editor.materials.annotateWhole })).not.toBeInTheDocument();
  expect(screen.getByTestId("docx-more")).toHaveAccessibleName(researchTools.docx.more);

  rendered.rerender(view(true));
  const whole = await screen.findByRole("menuitem", { name: editor.materials.annotateWhole });
  await act(async () => fireEvent.click(whole));
  expect(actions.onAnnotateWhole).toHaveBeenCalledOnce();
  expect(actions.onAnnotateSelection).not.toHaveBeenCalled();
});

it("blocks duplicate captures across both annotation actions and retries after a visible failure", async () => {
  let rejectCapture: (error: Error) => void = () => {};
  const actions = callbacks();
  actions.onAnnotateSelection.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectCapture = reject; }));
  render(<DocxMaterialTools view="working" selectionAvailable {...actions} />);
  const selected = screen.getByRole("button", { name: editor.materials.annotateSelection });
  fireEvent.click(selected);
  expect(selected).toBeDisabled();
  fireEvent.click(selected);
  expect(actions.onAnnotateSelection).toHaveBeenCalledOnce();

  const menu = await openMore();
  const whole = within(menu).getByRole("menuitem", { name: editor.materials.annotateWhole });
  expect(whole).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(whole);
  expect(actions.onAnnotateWhole).not.toHaveBeenCalled();
  await closeMore();

  await act(async () => rejectCapture(new Error("The document changed during capture")));
  expect(screen.getByRole("alert")).toHaveTextContent("The document changed during capture");
  expect(selected).toBeEnabled();
  const retryMenu = await openMore();
  expect(within(retryMenu).getByRole("menuitem", { name: editor.materials.annotateWhole })).not.toHaveAttribute("aria-disabled", "true");
  await closeMore();

  await act(async () => fireEvent.click(selected));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(actions.onAnnotateSelection).toHaveBeenCalledTimes(2);
});

it("reports a rejected non-Error value without leaving capture controls disabled", async () => {
  const actions = callbacks();
  actions.onAnnotateSelection.mockRejectedValueOnce("Source is no longer available");
  render(<DocxMaterialTools view="original" selectionAvailable {...actions} />);
  const selected = screen.getByRole("button", { name: editor.materials.annotateSelection });
  await act(async () => fireEvent.click(selected));
  expect(screen.getByRole("alert")).toHaveTextContent("Source is no longer available");
  expect(selected).toBeEnabled();
});

it("changes the retained version through menuitemradio choices without starting an annotation", async () => {
  const actions = callbacks();
  const view = (current: "working" | "original" | "compare") => (
    <DocxMaterialTools view={current} selectionAvailable {...actions} />
  );
  const rendered = render(view("working"));
  let menu = await openMore();
  const options = within(menu).getAllByRole("menuitemradio");
  expect(options).toHaveLength(3);
  expect(within(menu).getByRole("menuitemradio", { name: editor.materials.docxWorking })).toHaveAttribute("aria-checked", "true");
  await act(async () => fireEvent.click(within(menu).getByRole("menuitemradio", { name: editor.materials.docxOriginal })));
  expect(actions.onViewChange).toHaveBeenLastCalledWith("original");
  expect(actions.onAnnotateWhole).not.toHaveBeenCalled();
  expect(actions.onAnnotateSelection).not.toHaveBeenCalled();

  rendered.rerender(view("original"));
  menu = await openMore();
  expect(within(menu).getByRole("menuitemradio", { name: editor.materials.docxOriginal })).toHaveAttribute("aria-checked", "true");
  await act(async () => fireEvent.click(within(menu).getByRole("menuitemradio", { name: editor.materials.docxCompare })));
  expect(actions.onViewChange).toHaveBeenLastCalledWith("compare");
});
