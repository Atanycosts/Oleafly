import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { DOCX_AGENT_HOST } from "@/lib/docx-agent-host";
import type { DocxSession } from "@/lib/docx-session";
import type { DocxEquationReviewOriginal } from "@oleafly/ai-tools";
import { DocxEquationPreview, renderEquationSourcePreview } from "./DocxEquationPreview";
import { DocxEquationBefore } from "./DocxEquationReview";

interface SelectedEquation {
  objectRef: string;
  expectedFingerprint: string;
  offset: number;
  status: "bound" | "stale" | "unbound";
  latex: string;
  macros: string;
  sourceHash?: string;
  display: boolean;
  original: DocxEquationReviewOriginal;
}

interface ParagraphEquations {
  key: string;
  paragraphRef: string;
  revision: number;
  modelText: string;
  equations: SelectedEquation[];
}

interface PanelResult {
  ok: boolean;
  changed?: boolean;
  message?: string;
  warnings: readonly string[];
}

interface RefreshTarget {
  objectRef?: string | null;
  offset?: number;
  sourceHash?: string;
}

interface EquationDraft {
  latex: string;
  macros: string;
  display: boolean;
  adoptSource: boolean;
}

const PREVIEW_DELAY_MS = 250;

export function DocxEquationPanel({ active, blocked = false, focusRequest, session, selection, sessionId }: {
  active: boolean;
  blocked?: boolean;
  focusRequest?: number;
  session: DocxSession;
  sessionId: string;
  selection: {
    paraId?: string;
    paragraphRef?: string;
    revision?: string;
    collapsedModelOffset?: number;
  } | null;
}) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.equationTools, { returnObjects: true });
  const [paragraph, setParagraph] = useState<ParagraphEquations | null>(null);
  const [selectedObjectRef, setSelectedObjectRef] = useState<string | null>(null);
  const [latex, setLatex] = useState("");
  const [macros, setMacros] = useState("");
  const [display, setDisplay] = useState(false);
  const [adoptSource, setAdoptSource] = useState(false);
  const [result, setResult] = useState<PanelResult | null>(null);
  const [writing, setWriting] = useState(false);
  const [preview, setPreview] = useState<string | null>(null);
  const [sessionRevision, setSessionRevision] = useState(session.revision());
  const latexRef = useRef<HTMLTextAreaElement>(null);
  const draft = useRef(false);
  const drafts = useRef(new Map<string, EquationDraft>());
  const pendingFocus = useRef(false);
  const lastFocusRequest = useRef(focusRequest);
  const pendingWrite = useRef(false);
  const loadedKey = useRef<string | null>(null);
  const targetRef = useRef<string | null>(null);
  const previewRequest = useRef(0);
  const paraId = selection?.paraId;
  const paragraphRef = selection?.paragraphRef;
  const selectionKey = paraId ? `id:${paraId}` : paragraphRef ? `ref:${paragraphRef}` : null;
  const targetKey = selectionKey ? `${sessionId}\0${selectionKey}` : null;

  const clearPreview = useCallback(() => {
    previewRequest.current += 1;
    setPreview(null);
  }, []);

  const editTarget = useCallback((next: SelectedEquation | null, kept?: EquationDraft) => {
    targetRef.current = next?.objectRef ?? null;
    setSelectedObjectRef(targetRef.current);
    setLatex(kept?.latex ?? next?.latex ?? "");
    setMacros(kept?.macros ?? next?.macros ?? "");
    setDisplay(kept?.display ?? next?.display ?? false);
    setAdoptSource(kept?.adoptSource ?? false);
    draft.current = Boolean(kept);
    clearPreview();
  }, [clearPreview]);

  // Choosing insertion or editing a draft must not reload the paragraph.
  const refresh = useCallback((preferred?: RefreshTarget, keepResult = false) => {
    if (!active || !targetKey) return;
    const handle = paraId
      ? session.paragraphHandleForId?.(paraId)
      : session.listParagraphHandles().find((item) => item.ref === paragraphRef);
    if (!handle) {
      drafts.current.clear();
      draft.current = false;
      loadedKey.current = null;
      targetRef.current = null;
      setSelectedObjectRef(null);
      setParagraph(null);
      return;
    }
    const semantics = session.readParagraph(handle);
    const equations = semantics.atoms.flatMap((atom): SelectedEquation[] => {
      if (atom.kind !== "math") return [];
      const payload = atom.payload as {
        equationFingerprint?: string;
        readableMath?: string;
        source?: { status: SelectedEquation["status"]; latex?: string; macros?: string; sourceHash?: string; display?: boolean };
      } | undefined;
      if (!payload?.equationFingerprint || !payload.source) return [];
      const { status, latex = "", macros = "", sourceHash, display = false } = payload.source;
      return [{ objectRef: atom.objectRef, expectedFingerprint: payload.equationFingerprint,
        offset: atom.modelRange.start, status, latex, macros, sourceHash, display,
        original: status === "bound" ? { kind: "source", source: { latex, macros, display } }
          : { kind: "document", text: payload.readableMath ?? "", display } }];
    });
    for (const key of drafts.current.keys()) {
      if (key && !equations.some((item) => item.objectRef === key)) drafts.current.delete(key);
    }
    let next: SelectedEquation | null;
    if (preferred) {
      next = preferred.objectRef === null ? null
        : equations.find((item) => preferred.objectRef ? item.objectRef === preferred.objectRef
          : item.offset === preferred.offset && item.sourceHash === preferred.sourceHash) ?? null;
    } else if (loadedKey.current === targetKey && targetRef.current === null) {
      next = null;
    } else {
      next = equations.find((item) => item.objectRef === targetRef.current) ?? equations[0] ?? null;
    }
    loadedKey.current = targetKey;
    setParagraph({ key: targetKey, paragraphRef: semantics.paragraphRef,
      revision: semantics.revision, modelText: semantics.modelText, equations });
    setSessionRevision(semantics.revision);
    editTarget(next);
    if (!keepResult) setResult(null);
  }, [active, editTarget, paraId, paragraphRef, session, targetKey]);

  useEffect(() => {
    setSessionRevision(session.revision());
    return session.subscribe(setSessionRevision);
  }, [session]);
  useEffect(() => {
    if (!draft.current && drafts.current.size === 0 && !pendingWrite.current) refresh();
  }, [refresh]);
  useEffect(() => {
    if (paragraph && paragraph.revision !== sessionRevision && !draft.current &&
      drafts.current.size === 0 && !pendingWrite.current) refresh();
  }, [paragraph, refresh, sessionRevision]);
  useEffect(() => {
    if (focusRequest !== undefined && focusRequest !== lastFocusRequest.current) {
      lastFocusRequest.current = focusRequest;
      pendingFocus.current = active;
    }
    if (!active) {
      pendingFocus.current = false;
      return;
    }
    if (!pendingFocus.current || !paragraph || !targetKey || writing) return;
    pendingFocus.current = false;
    latexRef.current?.focus();
  }, [active, focusRequest, paragraph, targetKey, writing]);

  const selected = paragraph?.equations.find((item) => item.objectRef === selectedObjectRef) ?? null;
  const revisionChanged = Boolean(paragraph && paragraph.revision !== sessionRevision);
  const stale = Boolean(paragraph && (paragraph.key !== targetKey || revisionChanged));
  const reloadRequired = stale;
  const reload = () => {
    drafts.current.clear();
    refresh();
  };
  const displayInsertAvailable = paragraph?.modelText.length === 0;
  const canWrite = Boolean(active && !blocked && targetKey && paragraph && !reloadRequired && latex.trim() && !writing &&
    (selected ? selected.status === "bound" || adoptSource : !display || displayInsertAvailable));
  const insertionPoint = useMemo(() => {
    if (!paragraph || selected) return null;
    const caret = selection?.collapsedModelOffset;
    const validCaret = caret !== undefined && Number.isInteger(caret) && caret >= 0 && caret <= paragraph.modelText.length;
    const offset = validCaret ? caret : paragraph.modelText.length;
    return { offset, label: offset === 0 ? text.insertAtStart : validCaret ? text.insertAtCaret : text.insertAtEnd };
  }, [paragraph, selected, selection?.collapsedModelOffset, text.insertAtCaret, text.insertAtEnd, text.insertAtStart]);

  const markDraft = () => {
    draft.current = true;
    clearPreview();
    setResult(null);
  };
  useEffect(() => {
    const request = ++previewRequest.current;
    setPreview(null);
    if (!active || !targetKey || !paragraph || !latex.trim()) return;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const svg = await renderEquationSourcePreview(latex, macros, display);
          if (request === previewRequest.current) setPreview(svg);
        } catch {
          if (request === previewRequest.current) setPreview(null);
        }
      })();
    }, PREVIEW_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      if (previewRequest.current === request) previewRequest.current += 1;
    };
  }, [active, display, latex, macros, paragraph, targetKey]);
  const write = async () => {
    if (!paragraph || !canWrite) return;
    pendingWrite.current = true;
    setWriting(true);
    setResult(null);
    try {
      const response = await DOCX_AGENT_HOST.writeEquation!({
        sessionId, paragraphRef: paragraph.paragraphRef, expectedRevision: paragraph.revision,
        latex, ...(macros.trim() ? { macros } : {}),
        ...(selected ? { objectRef: selected.objectRef, expectedFingerprint: selected.expectedFingerprint,
          ...(adoptSource ? { adoptSource: true } : {}) }
          : { offset: insertionPoint!.offset, display }),
      }, undefined);
      if (response.ok) refresh(selected ? { objectRef: selected.objectRef }
        : { offset: insertionPoint!.offset, sourceHash: response.sourceHash }, true);
      setResult({ ok: response.ok, changed: response.changed, message: response.message, warnings: response.warnings });
    } catch (cause) {
      setResult({ ok: false, message: String(cause), warnings: [] });
    } finally {
      pendingWrite.current = false;
      setWriting(false);
    }
  };

  return <section className="space-y-2 rounded border p-3 text-xs" aria-label={text.title} data-testid="docx-equation-panel" data-docx-history="field">
    <h3 className="text-sm font-semibold">{text.title}</h3>
    {!active || !targetKey || !paragraph ? <p className="text-muted-foreground">{text.noSelection}</p> : <>
      {paragraph.equations.length > 0 ? <div className="space-y-1">
        <label className="block font-medium" htmlFor="docx-equation-target">{text.target}</label>
        <select id="docx-equation-target" className="w-full rounded border p-1"
          value={selectedObjectRef ?? ""} disabled={writing || stale} onChange={(event) => {
            const value = event.target.value;
            const next = paragraph.equations.find((item) => item.objectRef === value) ?? null;
            if (draft.current) {
              drafts.current.set(targetRef.current ?? "", { latex, macros, display, adoptSource });
            }
            const kept = drafts.current.get(value);
            if (kept) drafts.current.delete(value);
            editTarget(next, kept);
            setResult(null);
          }}>
          <option value="">{insertionPoint?.label ?? text.insertAtStart}</option>
          {paragraph.equations.map((item, index) => <option key={item.objectRef} value={item.objectRef}>
            {text.target} {index + 1}{item.status === "bound" ? "" : ` · ${item.status === "stale" ? text.stale : text.unbound}`}
          </option>)}
        </select>
      </div> : <p className="text-muted-foreground" data-testid="docx-equation-position">{insertionPoint?.label}</p>}
      <div className="space-y-1">
        <label className="block font-medium" htmlFor="docx-equation-latex">{text.source}</label>
        <textarea ref={latexRef} id="docx-equation-latex" className="h-24 w-full rounded border p-1 font-mono"
          value={latex} disabled={writing}
          onChange={(event) => { setLatex(event.target.value); markDraft(); }} />
      </div>
      <details className="space-y-1">
        <summary className="cursor-pointer font-medium">{text.macros}</summary>
        <textarea id="docx-equation-macros" aria-label={text.macros} className="mt-1 h-16 w-full rounded border p-1 font-mono"
          value={macros} disabled={writing}
          onChange={(event) => { setMacros(event.target.value); markDraft(); }} />
      </details>
      {!selected && displayInsertAvailable && <div className="flex items-center gap-3">
        <label className="flex items-center gap-1">
          <input type="radio" name="docx-equation-placement" checked={!display} disabled={writing}
            onChange={() => { setDisplay(false); markDraft(); }} />{text.inline}
        </label>
        <label className="flex items-center gap-1">
          <input type="radio" name="docx-equation-placement" checked={display} disabled={writing}
            onChange={() => { setDisplay(true); markDraft(); }} />{text.display}
        </label>
      </div>}
      {selected && selected.status !== "bound" && <>
        <label className="flex items-center gap-1" htmlFor="docx-equation-adopt">
          <input id="docx-equation-adopt" type="checkbox" checked={adoptSource} disabled={writing}
            onChange={(event) => { setAdoptSource(event.target.checked); markDraft(); }} />
          <span>{text.adopt}</span>
        </label>
      </>}
      <Button size="sm" onClick={() => void write()} disabled={!canWrite} data-testid="docx-equation-write">
        {writing ? <Spinner size="sm" className="mr-1" /> : null}{selected ? text.replace : text.insert}
      </Button>
      {reloadRequired && <>
        <p role="status" className="text-amber-700 dark:text-amber-400">
          {revisionChanged ? text.revisionChanged : text.fingerprintMismatch}
        </p>
        <Button size="sm" variant="outline" disabled={writing} onClick={reload}>{text.refresh}</Button>
      </>}
      {result && <div className="space-y-1 rounded border p-2" data-testid="docx-equation-result">
        <p role={result.ok ? "status" : "alert"} className={result.ok ? "text-muted-foreground" : "text-destructive"}>
          {result.ok ? result.changed ? text.results : text.unchanged : result.message ?? text.writeFailed}
        </p>
        {result.warnings.length > 0 && <ul className="list-disc pl-4 text-muted-foreground">
          {result.warnings.map((warning) => <li key={warning}>{warning}</li>)}
        </ul>}
      </div>}
      {preview && !stale && <div className="divide-y rounded border" data-testid="docx-equation-preview">
        {selected && draft.current && <DocxEquationBefore original={selected.original} />}
        <figure className="space-y-1 overflow-x-auto p-2.5" data-testid="docx-equation-after">
          {selected && draft.current && <figcaption className="text-[0.6875rem] font-medium text-muted-foreground">{text.reviewProposed}</figcaption>}
          <DocxEquationPreview svg={preview} />
        </figure>
      </div>}
    </>}
  </section>;
}
