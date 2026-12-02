// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en/researchTools.json" with { type: "json" };
import type { DocxSession } from "@/lib/docx-session";
import type { AutomationHandle } from "@docx-editor.dev/core/automation";

const text = en.docx.equationTools;

const mocks = vi.hoisted(() => ({ writeEquation: vi.fn() }));
const previewMocks = vi.hoisted(() => ({ equationToSvgDocument: vi.fn() }));

vi.mock("@/lib/docx-agent-host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/docx-agent-host")>();
  return { ...actual, DOCX_AGENT_HOST: { ...actual.DOCX_AGENT_HOST, writeEquation: mocks.writeEquation } };
});

vi.mock("@/features/equation-export", () => ({
  equationToSvgDocument: previewMocks.equationToSvgDocument,
}));

import { DocxEquationPanel } from "./DocxEquationPanel";

function paragraphHandle(ref: string): AutomationHandle<"paragraph"> {
  return { kind: "paragraph", ref } as AutomationHandle<"paragraph">;
}

function session(
  initial: { text: string; equations: readonly unknown[] } = { text: "", equations: [] },
  additional: readonly { ref: string; paraId: string; text: string; equations?: readonly unknown[] }[] = [],
) {
  let revision = 0;
  const listeners = new Set<(next: number) => void>();
  const paragraphs = [
    { ref: "first", paraId: "para-first", text: initial.text },
    ...additional.map(({ ref, paraId, text }) => ({ ref, paraId, text })),
  ];
  const equations = new Map<string, readonly unknown[]>([
    ["first", initial.equations],
    ...additional.map(({ ref, equations: values = [] }) => [ref, values] as const),
  ]);
  const handles = paragraphs.map(({ ref }) => paragraphHandle(ref));
  const session: DocxSession = {
    revision: () => revision,
    listParagraphHandles: () => handles,
    paragraphHandleForId: (paraId) => {
      const paragraph = paragraphs.find(({ paraId: candidate }) => candidate === paraId);
      return paragraph ? paragraphHandle(paragraph.ref) : undefined;
    },
    listParagraphs: () => paragraphs.map(({ ref, paraId, text: paragraphText }) => ({
      handle: paragraphHandle(ref), text: paragraphText, paraId,
    })),
    readParagraph: (handle) => {
      const paragraph = paragraphs.find(({ ref }) => ref === handle.ref)!;
      const paragraphEquations = equations.get(paragraph.ref) ?? [];
      return {
        paragraphRef: paragraph.ref,
        revision,
        paraId: paragraph.paraId,
        modelText: paragraph.text,
        displayText: paragraph.text,
        atoms: paragraphEquations.map((equation, index) => ({
          objectRef: `${paragraph.ref}:math-${index}`,
          kind: "math" as const,
          modelRange: { start: 0, end: 1 },
          displayRange: { start: 0, end: 1 },
          displayText: "",
          readable: true,
          complete: true,
          editable: false,
          payload: equation,
        })),
        editableRanges: [{ start: 0, end: paragraph.text.length }],
      };
    },
    captureTarget: (paragraph) => ({
      paragraph, original: paragraphs.find(({ ref }) => ref === paragraph.ref)!.text,
      revision, paraId: paragraphs.find(({ ref }) => ref === paragraph.ref)!.paraId,
    }),
    applySuggestion: () => ({ ok: false, code: "unsupported-target" as const,
      message: "Not supported.", changed: false, revision }),
    replaceParagraphRange: () => ({ ok: false, code: "unsupported-target" as const, message: "Not supported.",
      changed: false, revision }),
    isSuggestionApplied: () => false,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose: () => {},
  };
  return {
    session,
    revision: () => revision,
    bump() { revision += 1; },
    publish() { for (const listener of listeners) listener(revision); },
    setEquations(next: readonly unknown[]) { equations.set("first", next); },
  };
}

function equation(source: Record<string, unknown>) {
  return { equationFingerprint: "fp-1", source };
}

function equationSource(overrides: Record<string, unknown> = {}) {
  return {
    status: "bound", latex: "bound-latex", macros: "bound-macros",
    sourceHash: "bound-hash", display: false, ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  previewMocks.equationToSvgDocument.mockResolvedValue("<svg><g /></svg>");
  mocks.writeEquation.mockResolvedValue({
    ok: true, changed: true, revision: 1, warnings: [], sourceHash: "hash-1",
    document: { sessionId: "session-1", baselineId: "baseline", sessionRevision: 1,
      savedRevision: 0, dirty: true },
  });
});

describe("DocxEquationPanel", () => {
  it("inserts an inline equation from an empty selected paragraph", async () => {
    const harness = session();
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByTestId("docx-equation-panel")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "x^2" } });
    fireEvent.click(screen.getByRole("button", { name: text.insert }));
    await waitFor(() => expect(mocks.writeEquation).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1", paragraphRef: "first", expectedRevision: 0,
      latex: "x^2", offset: 0, display: false,
    }, undefined));
    expect(screen.getByTestId("docx-equation-result")).toHaveTextContent(text.results);
  });

  it("inserts at the collapsed caret and explains an end insertion when no offset is available", async () => {
    const harness = session({ text: "abc", equations: [] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0", collapsedModelOffset: 2 }} />);
    expect(await screen.findByTestId("docx-equation-position")).toHaveTextContent(text.insertAtCaret);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: text.display })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: text.insert }));
    await waitFor(() => expect(mocks.writeEquation).toHaveBeenCalledWith(
      expect.objectContaining({ offset: 2, display: false }), undefined,
    ));
  });

  it("reports a no-change write without claiming the equation was updated", async () => {
    const harness = session({ text: "\uFFFC", equations: [equation(equationSource())] });
    mocks.writeEquation.mockResolvedValueOnce({ ok: true, changed: false, revision: 0, warnings: [] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paragraphRef: "first" }} />);

    fireEvent.click(screen.getByRole("button", { name: text.replace }));

    expect(await screen.findByRole("status")).toHaveTextContent(text.unchanged);
  });

  it("keeps the formula draft while a document operation blocks writes", async () => {
    const harness = session();
    const props = { active: true, sessionId: "session-1", session: harness.session,
      selection: { paraId: "para-first", collapsedModelOffset: 0 } };
    const { rerender } = render(<DocxEquationPanel {...props} />);
    const source = await screen.findByLabelText(text.source);
    fireEvent.change(source, { target: { value: "\\hat{x}" } });

    rerender(<DocxEquationPanel {...props} blocked />);
    const insert = screen.getByRole("button", { name: text.insert });
    expect(insert).toBeDisabled();
    fireEvent.click(insert);
    expect(mocks.writeEquation).not.toHaveBeenCalled();

    rerender(<DocxEquationPanel {...props} />);
    expect(source).toHaveValue("\\hat{x}");
    fireEvent.click(insert);
    await waitFor(() => expect(mocks.writeEquation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ latex: "\\hat{x}", offset: 0, expectedRevision: 0 }), undefined,
    ));
  });

  it("protects an edited draft when the document revision changes", async () => {
    const harness = session({ text: "abc", equations: [
      equation(equationSource()),
    ] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex"));
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "draft" } });
    act(() => { harness.bump(); harness.publish(); });
    expect(screen.getByLabelText(text.source)).toHaveValue("draft");
    expect(screen.getByRole("status")).toHaveTextContent(text.revisionChanged);
    expect(screen.getByRole("button", { name: text.replace })).toBeDisabled();
  });

  it("syncs all source fields when switching between equations without a draft", async () => {
    const harness = session({ text: "abc", equations: [
      equation(equationSource({ macros: "first-macros", display: false })),
      equation(equationSource({ latex: "second-latex", macros: "", sourceHash: "second-hash", display: true })),
    ] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex"));
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent(`${text.target} 1`);
    expect(screen.getByRole("option", { selected: true })).not.toHaveTextContent(text.bound);
    expect((screen.getByText(text.macros, { selector: "summary" }).closest("details") as HTMLDetailsElement).open)
      .toBe(false);
    expect(screen.getByLabelText(text.macros)).toHaveValue("first-macros");
    fireEvent.change(screen.getByLabelText(text.target), { target: { value: "first:math-1" } });
    expect(screen.getByLabelText(text.source)).toHaveValue("second-latex");
    expect(screen.getByLabelText(text.macros)).toHaveValue("");
    expect(screen.queryByRole("radio", { name: text.display })).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: text.adopt })).not.toBeInTheDocument();
  });

  it("switches equation targets directly and restores a pending draft", async () => {
    const harness = session({ text: "abc", equations: [
      equation(equationSource({ macros: "first-macros", display: false })),
      equation(equationSource({ latex: "second-latex", macros: "", sourceHash: "second-hash", display: true })),
    ] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex"));
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "unfinished-draft" } });
    fireEvent.change(screen.getByLabelText(text.macros), { target: { value: "unfinished-macros" } });

    fireEvent.change(screen.getByLabelText(text.target), { target: { value: "first:math-1" } });
    expect(screen.getByLabelText(text.target)).toHaveValue("first:math-1");
    expect(screen.getByLabelText(text.source)).toHaveValue("second-latex");
    expect(screen.getByLabelText(text.macros)).toHaveValue("");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: text.display })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: text.replace })).toBeEnabled();
    expect(mocks.writeEquation).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(text.target), { target: { value: "first:math-0" } });
    expect(screen.getByLabelText(text.source)).toHaveValue("unfinished-draft");
    expect(screen.getByLabelText(text.macros)).toHaveValue("unfinished-macros");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: text.replace })).toBeEnabled();
    expect(mocks.writeEquation).not.toHaveBeenCalled();
  });

  it("previews source automatically and shows result without internal hashes", async () => {
    const harness = session();
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toBeInTheDocument());
    expect(previewMocks.equationToSvgDocument).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "x" } });
    await waitFor(() => expect(previewMocks.equationToSvgDocument).toHaveBeenCalledWith(
      "{\n\nx\n}", false,
    ));
    expect(screen.getByTestId("docx-equation-preview")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: text.preview })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: text.insert }));
    await waitFor(() => expect(screen.getByTestId("docx-equation-result")).toBeInTheDocument());
    expect(screen.getByTestId("docx-equation-result")).not.toHaveTextContent("hash-1");
  });

  it("writes immediately while preview conversion is still pending", async () => {
    const harness = session();
    previewMocks.equationToSvgDocument.mockImplementationOnce(() => new Promise(() => {}));
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: text.insert }));
    await waitFor(() => expect(mocks.writeEquation).toHaveBeenCalledOnce());
    expect(screen.getByTestId("docx-equation-result")).toHaveTextContent(text.results);
  });

  it("requires adoptSource before replacing stale imported math", async () => {
    const harness = session({ text: "E", equations: [
      { ...equation({ status: "stale", latex: "old", macros: "", sourceHash: "old-hash", display: false }), readableMath: "x + 1" },
    ] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(document.getElementById("docx-equation-adopt")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "new" } });
    expect(await screen.findByTestId("docx-equation-before")).toHaveTextContent("x + 1");
    expect(screen.getByTestId("docx-equation-after").querySelector("svg")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: text.replace })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: text.adopt }));
    expect(screen.getByRole("button", { name: text.replace })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: text.replace }));
    await waitFor(() => expect(mocks.writeEquation).toHaveBeenCalledWith({
      sessionId: "session-1", paragraphRef: "first", expectedRevision: 0,
      latex: "new", objectRef: "first:math-0", expectedFingerprint: "fp-1", adoptSource: true,
    }, undefined));
    expect(screen.getByTestId("docx-equation-result")).toHaveTextContent(text.results);
  });

  it("shows conversion and write warnings without treating them as success-only", async () => {
    const harness = session();
    mocks.writeEquation.mockResolvedValueOnce({
      ok: false, changed: false, revision: 0, code: "conversion-failed",
      message: "bad latex", warnings: ["missing brace"],
      document: { sessionId: "session-1", baselineId: "baseline", sessionRevision: 0,
        savedRevision: 0, dirty: true },
    });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByTestId("docx-equation-panel")).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: text.insert }));
    await waitFor(() => expect(screen.getByTestId("docx-equation-result")).toBeInTheDocument());
    expect(screen.getByTestId("docx-equation-result")).toHaveTextContent("missing brace");
  });

  it("refreshes when the session revision changes", async () => {
    const harness = session({ text: "E", equations: [
      equation({ status: "bound", latex: "old", macros: "", sourceHash: "hash", display: true }),
    ] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("old"));
    expect(screen.queryByRole("radio", { name: text.display })).not.toBeInTheDocument();
    act(() => harness.bump());
    await waitFor(() => expect(screen.getByLabelText(text.target)).toBeInTheDocument());
    expect(screen.getByLabelText(text.source)).toHaveValue("old");

  });

  it("follows a changed paragraph selection automatically when there is no draft", async () => {
    const harness = session({ text: "First paragraph", equations: [
      equation(equationSource()),
    ] }, [{ ref: "second", paraId: "para-second", text: "Second paragraph", equations: [
      equation(equationSource({ latex: "second-latex", macros: "", sourceHash: "second-hash" })),
    ] }]);
    const view = render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex"));

    view.rerender(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-second", revision: "0" }} />);

    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("second-latex"));
    expect(screen.getByLabelText(text.target)).toHaveValue("second:math-0");
  });

  it("keeps a draft when its paragraph target changes and only discards it on refresh", async () => {
    const harness = session({ text: "First paragraph", equations: [
      equation(equationSource({ status: "stale", latex: "first-latex", sourceHash: "first-hash" })),
    ] }, [{ ref: "second", paraId: "para-second", text: "Second paragraph", equations: [
      equation(equationSource({ latex: "second-latex", macros: "", sourceHash: "second-hash" })),
    ] }]);
    const view = render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("first-latex"));
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "unfinished-draft" } });
    fireEvent.click(screen.getByRole("checkbox", { name: text.adopt }));

    view.rerender(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-second", revision: "0" }} />);

    expect(screen.getByLabelText(text.source)).toHaveValue("unfinished-draft");
    expect(screen.getByRole("checkbox", { name: text.adopt })).toBeChecked();
    expect(screen.getByRole("status")).toHaveTextContent(text.fingerprintMismatch);
    expect(screen.getByRole("button", { name: text.replace })).toBeDisabled();
    expect(mocks.writeEquation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: text.refresh }));
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("second-latex"));
    expect(screen.queryByRole("checkbox", { name: text.adopt })).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: text.replace })).toBeEnabled();
  });

  it("does not follow another paragraph while an equation write is pending", async () => {
    const harness = session({ text: "First paragraph", equations: [
      equation(equationSource()),
    ] }, [{ ref: "second", paraId: "para-second", text: "Second paragraph", equations: [
      equation(equationSource({ latex: "second-latex", macros: "", sourceHash: "second-hash" })),
    ] }]);
    let finishWrite: (() => void) | undefined;
    mocks.writeEquation.mockImplementationOnce(() => new Promise((resolve) => {
      finishWrite = () => resolve({
        ok: true, changed: true, revision: 1, warnings: [], sourceHash: "hash-1",
        document: { sessionId: "session-1", baselineId: "baseline", sessionRevision: 1,
          savedRevision: 0, dirty: true },
      });
    }));
    const view = render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex"));
    fireEvent.click(screen.getByRole("button", { name: text.replace }));
    expect(mocks.writeEquation).toHaveBeenCalledTimes(1);

    view.rerender(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-second", revision: "0" }} />);

    expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex");
    expect(screen.getByLabelText(text.target)).toHaveValue("first:math-0");
    await act(async () => {
      finishWrite?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByTestId("docx-equation-result")).toHaveTextContent(text.results);
  });

  it("focuses LaTeX only for a new explicit focus request", async () => {
    const harness = session({ text: "First paragraph", equations: [
      equation(equationSource()),
    ] }, [{ ref: "second", paraId: "para-second", text: "Second paragraph", equations: [
      equation(equationSource({ latex: "second-latex", sourceHash: "second-hash" })),
    ] }]);
    const view = render(<DocxEquationPanel active focusRequest={1} sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    const source = await screen.findByLabelText(text.source);
    expect(source).not.toHaveFocus();

    view.rerender(<DocxEquationPanel active focusRequest={2} sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(source).toHaveFocus());

    source.blur();
    view.rerender(<DocxEquationPanel active focusRequest={2} sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-second", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("second-latex"));
    expect(screen.getByLabelText(text.source)).not.toHaveFocus();
  });

  it("does not treat a replacement session at the same revision as the loaded target", async () => {
    const first = session({ text: "First session", equations: [
      equation(equationSource()),
    ] });
    const replacement = session({ text: "Replacement session", equations: [
      equation(equationSource({ latex: "replacement-latex", macros: "", sourceHash: "replacement-hash" })),
    ] });
    const view = render(<DocxEquationPanel active sessionId="session-1" session={first.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex"));
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "unfinished-draft" } });

    view.rerender(<DocxEquationPanel active sessionId="session-2" session={replacement.session}
      selection={{ paraId: "para-first", revision: "0" }} />);

    expect(screen.getByLabelText(text.source)).toHaveValue("unfinished-draft");
    expect(screen.getByRole("status")).toHaveTextContent(text.fingerprintMismatch);
    expect(screen.getByRole("button", { name: text.replace })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: text.refresh }));
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("replacement-latex"));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps an explicit insertion target when a paragraph already has equations", async () => {
    const harness = session({ text: "abc", equations: [
      equation(equationSource({ sourceHash: "hash-first" })),
    ] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0", collapsedModelOffset: 2 }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText(text.target), { target: { value: "" } });
    expect(screen.getByLabelText(text.source)).toHaveValue("");
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "y" } });
    expect(screen.getByRole("button", { name: text.insert })).toBeEnabled();
    act(() => { harness.bump(); harness.publish(); });
    expect(screen.getByRole("option", { name: text.insertAtCaret })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(text.revisionChanged);
    expect(screen.getByRole("button", { name: text.insert })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: text.refresh }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByLabelText(text.source)).toHaveValue("");
    expect(screen.getByRole("button", { name: text.insert })).toBeDisabled();
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "y" } });
    expect(screen.getByRole("button", { name: text.insert })).toBeEnabled();
  });

  it("protects a macros-only draft and refreshes only on explicit request", async () => {
    const harness = session({ text: "abc", equations: [
      equation(equationSource({ sourceHash: "hash-first" })),
    ] });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex"));
    fireEvent.change(screen.getByLabelText(text.macros), { target: { value: "\\foo{x}" } });
    act(() => { harness.bump(); harness.publish(); });
    expect(screen.getByLabelText(text.source)).toHaveValue("bound-latex");
    expect(screen.getByLabelText(text.macros)).toHaveValue("\\foo{x}");
    expect(screen.getByRole("status")).toHaveTextContent(text.revisionChanged);
    expect(screen.getByRole("button", { name: text.replace })).toBeDisabled();
    expect(screen.getByRole("button", { name: text.refresh })).toBeEnabled();
  });

  it("hides a failed live preview while keeping write validation visible", async () => {
    const harness = session();
    previewMocks.equationToSvgDocument.mockRejectedValueOnce(new Error("MathJax adapter failed"));
    mocks.writeEquation.mockResolvedValueOnce({
      ok: false, changed: false, revision: 0, code: "conversion-failed",
      message: "bad latex", warnings: ["missing brace"],
      document: { sessionId: "session-1", baselineId: "baseline", sessionRevision: 0,
        savedRevision: 0, dirty: true },
    });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "\\bad{y}" } });
    await waitFor(() => expect(previewMocks.equationToSvgDocument).toHaveBeenCalled());
    expect(screen.queryByTestId("docx-equation-preview")).not.toBeInTheDocument();
    expect(screen.queryByText("MathJax adapter failed")).not.toBeInTheDocument();
    expect(screen.getByLabelText(text.source)).toHaveValue("\\bad{y}");
    fireEvent.click(screen.getByRole("button", { name: text.insert }));
    await waitFor(() => expect(screen.getByTestId("docx-equation-result")).toHaveTextContent("bad latex"));
    expect(screen.getByTestId("docx-equation-result")).toHaveTextContent("missing brace");
  });

  it.each(["finishes", "fails"] as const)("keeps the new draft's preview when the old preview %s late", async (outcome) => {
    const harness = session();
    let resolveOld!: (svg: string) => void;
    let rejectOld!: (cause: Error) => void;
    previewMocks.equationToSvgDocument
      .mockImplementationOnce(() => new Promise<string>((resolve, reject) => { resolveOld = resolve; rejectOld = reject; }))
      .mockResolvedValueOnce("<svg><title>New formula</title></svg>");
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paragraphRef: "first" }} />);
    const source = screen.getByLabelText(text.source);

    fireEvent.change(source, { target: { value: "a^2" } });
    await waitFor(() => expect(previewMocks.equationToSvgDocument).toHaveBeenCalledTimes(1));
    fireEvent.change(source, { target: { value: "b^2" } });
    await waitFor(() => expect(previewMocks.equationToSvgDocument).toHaveBeenCalledTimes(2));
    const rendered = await screen.findByTestId("docx-equation-preview");
    expect(rendered).toHaveTextContent("New formula");

    await act(async () => {
      if (outcome === "finishes") resolveOld("<svg><title>Old formula</title></svg>");
      else rejectOld(new Error("Old formula failed"));
    });
    expect(rendered).toHaveTextContent("New formula");
    expect(rendered).not.toHaveTextContent("Old formula");
    expect(source).toHaveValue("b^2");
  });

  it("retains a LaTeX draft after a rejected write and retries at the same captured equation", async () => {
    const harness = session({ text: "\uFFFC", equations: [equation({ status: "unbound" })] });
    mocks.writeEquation.mockRejectedValueOnce(new Error("Editor did not accept the write"));
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paragraphRef: "first" }} />);
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent(text.unbound);
    const source = screen.getByLabelText(text.source);
    const macros = screen.getByLabelText(text.macros);
    fireEvent.change(source, { target: { value: "\\sq{x}" } });
    fireEvent.change(macros, { target: { value: "\\newcommand{\\sq}[1]{#1^2}" } });
    const replace = screen.getByRole("button", { name: text.replace });
    expect(replace).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: text.adopt }));
    fireEvent.click(replace);

    const result = await screen.findByTestId("docx-equation-result");
    expect(result).toHaveTextContent("Editor did not accept the write");
    expect(source).toHaveValue("\\sq{x}");
    expect(macros).toHaveValue("\\newcommand{\\sq}[1]{#1^2}");
    expect(screen.getByRole("checkbox", { name: text.adopt })).toBeChecked();

    fireEvent.click(replace);
    await waitFor(() => expect(screen.getByTestId("docx-equation-result")).toHaveTextContent(text.results));
    const write = { sessionId: "session-1", paragraphRef: "first", expectedRevision: 0, objectRef: "first:math-0",
      expectedFingerprint: "fp-1", latex: "\\sq{x}", macros: "\\newcommand{\\sq}[1]{#1^2}", adoptSource: true };
    expect(mocks.writeEquation.mock.calls).toEqual([[write, undefined], [write, undefined]]);
  });

  it("offers a display equation only in an empty paragraph and clears the target when its paragraph disappears", async () => {
    const empty = session();
    const filled = session({ text: "Keep this sentence", equations: [{}] });
    const selected = { paragraphRef: "first", collapsedModelOffset: 100 };
    const view = render(<DocxEquationPanel active sessionId="session-1" session={empty.session} selection={selected} />);
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "x^2" } });
    fireEvent.click(screen.getByRole("radio", { name: text.display }));
    fireEvent.click(screen.getByRole("radio", { name: text.inline }));
    expect(screen.getByRole("radio", { name: text.inline })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: text.display }));
    fireEvent.click(screen.getByRole("button", { name: text.insert }));
    await waitFor(() => expect(screen.getByTestId("docx-equation-result")).toHaveTextContent(text.results));
    expect(mocks.writeEquation).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-1", paragraphRef: "first", expectedRevision: 0, latex: "x^2", offset: 0, display: true,
    }, undefined);

    view.rerender(<DocxEquationPanel active sessionId="session-2" session={filled.session} selection={selected} />);
    expect(screen.queryByRole("radio", { name: text.display })).not.toBeInTheDocument();
    expect(screen.getByTestId("docx-equation-position")).toHaveTextContent(text.insertAtEnd);
    expect(screen.queryByRole("button", { name: text.replace })).not.toBeInTheDocument();
    view.rerender(<DocxEquationPanel active sessionId="session-2" session={filled.session} selection={{ paragraphRef: "removed" }} />);
    expect(screen.getByText(text.noSelection)).toBeVisible();
    expect(screen.queryByRole("button", { name: text.insert })).not.toBeInTheDocument();
  });

  it("reloads the newly bound target after a successful insert and preserves the result", async () => {
    const harness = session({ text: "abc", equations: [] });
    mocks.writeEquation.mockImplementationOnce(async (request) => {
      harness.setEquations([equation({ status: "bound", latex: "new", macros: "",
        sourceHash: request.latex === "new" ? "new-hash" : "stale-hash", display: false })]);
      harness.bump();
      harness.publish();
      return {
        ok: true, changed: true, revision: harness.revision(), warnings: [], sourceHash: "new-hash",
        document: { sessionId: "session-1", baselineId: "baseline", sessionRevision: harness.revision(),
          savedRevision: 0, dirty: true },
      };
    });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0", collapsedModelOffset: 0 }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "new" } });
    fireEvent.click(screen.getByRole("button", { name: text.insert }));
    await waitFor(() => expect(screen.getByRole("option", { selected: true })).toHaveAttribute("value", "first:math-0"));
    expect(screen.getByLabelText(text.source)).toHaveValue("new");
    expect(mocks.writeEquation).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "session-1", paragraphRef: "first", expectedRevision: 0,
      latex: "new", offset: 0, display: false,
    }), undefined);
    expect(screen.getByTestId("docx-equation-result")).toBeInTheDocument();
  });

  it("restores a cached draft after another edit with the refreshed revision check", async () => {
    const harness = session({ text: "abc", equations: [
      equation(equationSource({ latex: "first-latex", sourceHash: "first-hash" })),
      equation(equationSource({ latex: "second-latex", sourceHash: "second-hash" })),
    ] });
    mocks.writeEquation.mockImplementationOnce(async () => {
      harness.setEquations([
        equation(equationSource({ latex: "first-latex", sourceHash: "first-hash" })),
        equation(equationSource({ latex: "new-second", sourceHash: "new-second-hash" })),
      ]);
      harness.bump();
      harness.publish();
      return {
        ok: true, changed: true, revision: harness.revision(), warnings: [], sourceHash: "new-second-hash",
        document: { sessionId: "session-1", baselineId: "baseline", sessionRevision: harness.revision(),
          savedRevision: 0, dirty: true },
      };
    });
    render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("first-latex"));
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "draft-first" } });
    fireEvent.change(screen.getByLabelText(text.target), { target: { value: "first:math-1" } });
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "new-second" } });
    fireEvent.click(screen.getByRole("button", { name: text.replace }));

    await waitFor(() => expect(screen.getByTestId("docx-equation-result")).toHaveTextContent(text.results));
    expect(screen.getByLabelText(text.target)).toHaveValue("first:math-1");
    fireEvent.change(screen.getByLabelText(text.target), { target: { value: "first:math-0" } });
    expect(screen.getByLabelText(text.source)).toHaveValue("draft-first");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: text.replace }));

    await waitFor(() => expect(mocks.writeEquation).toHaveBeenCalledTimes(2));
    expect(mocks.writeEquation.mock.calls[1]?.[0]).toMatchObject({
      expectedRevision: 1,
      objectRef: "first:math-0",
      expectedFingerprint: "fp-1",
      latex: "draft-first",
    });
  });

  it("clears cached drafts when a successful edit cannot find its paragraph again", async () => {
    const harness = session({ text: "abc", equations: [
      equation(equationSource({ latex: "first-latex", sourceHash: "first-hash" })),
      equation(equationSource({ latex: "second-latex", sourceHash: "second-hash" })),
    ] });
    const handleForId = harness.session.paragraphHandleForId;
    const view = render(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("first-latex"));
    fireEvent.change(screen.getByLabelText(text.source), { target: { value: "draft-first" } });
    fireEvent.change(screen.getByLabelText(text.target), { target: { value: "first:math-1" } });
    harness.session.paragraphHandleForId = () => undefined;
    fireEvent.click(screen.getByRole("button", { name: text.replace }));
    await waitFor(() => expect(screen.getByText(text.noSelection)).toBeVisible());

    harness.session.paragraphHandleForId = handleForId;
    view.rerender(<DocxEquationPanel active={false} sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    view.rerender(<DocxEquationPanel active sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    await waitFor(() => expect(screen.getByLabelText(text.source)).toHaveValue("first-latex"));
  });

  it("hides equation controls when the panel is inactive", () => {
    const harness = session({ text: "abc", equations: [
      equation(equationSource()),
    ] });
    render(<DocxEquationPanel active={false} sessionId="session-1" session={harness.session}
      selection={{ paraId: "para-first", revision: "0" }} />);
    expect(screen.getByTestId("docx-equation-panel")).toBeInTheDocument();
    expect(screen.queryByLabelText(text.target)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(text.source)).not.toBeInTheDocument();
  });
});
