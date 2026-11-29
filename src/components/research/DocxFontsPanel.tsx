import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ArrowDownToLine, RefreshCw, Type, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { hasActiveDocxFontIssue, type useDocxFontReport } from "@/hooks/use-docx-font-report";
import type { DocxFontDeclaration } from "@/lib/docx-font-declarations";
import {
  docxFontFamilyKey,
  probeDocxFontFamilies,
  type DocxFontAlias,
  type DocxFontAvailability,
  type DocxFontStatus,
} from "@/lib/docx-fonts";
import { docxPreviewFont, findDocxFontPack, requiredDocxFontFamilies } from "@/lib/docx-prepare-fonts";
import { formatBytes } from "@/lib/format-bytes";
import type { JournalWorld } from "@/lib/journal-workbench";
import type { ComponentInfo } from "@/lib/tauri";
import { useFontPacksStore } from "@/store/font-packs";

const roleKeys = { body: "body", heading: "heading", document_title: "documentTitle", caption: "caption", header: "header", footer: "footer" } as const;
const scriptKeys = { latin: "latin", east_asian: "eastAsian", complex: "complex" } as const;

type FontRule = NonNullable<JournalWorld["rules"]>[number];
type FontIssue = {
  family: string;
  document: boolean;
  journal: boolean;
  template: boolean;
};
type FontAction = { pack: ComponentInfo; substitute?: never } | { pack?: ComponentInfo; substitute: DocxFontAlias };
export type DocxFontPreviewEdit = {
  from: string;
  to: string | null;
};

const uniqueFamilies = (families: Iterable<string>) => [...new Map(
  [...families].map((family) => [docxFontFamilyKey(family), family] as const),
).values()];

export function DocxFontsPanel({ world, declarations, report, compact, open = true, toolbar, status, loadFailed, onRefresh, preview, onFixStart }: {
  world: JournalWorld | null;
  declarations: readonly DocxFontDeclaration[] | null;
  report: ReturnType<typeof useDocxFontReport>;
  compact?: boolean;
  open?: boolean;
  toolbar?: { target: HTMLElement; enabled: boolean; toggle(): void };
  status?: DocxFontStatus;
  loadFailed?: boolean;
  onRefresh?(): Promise<unknown>;
  onFixStart?(): () => void;
  preview?: {
    mappings: readonly DocxFontAlias[];
    enabled: boolean;
    documentKey?: string;
    update(edits: readonly DocxFontPreviewEdit[]): Promise<unknown>;
  };
}) {
  const { t } = useTranslation("researchTools");
  const text = t(($) => $.researchTools.docx.fonts, { returnObjects: true });
  const workspace = t(($) => $.researchTools.workspace.docxFonts, { returnObjects: true });
  const packs = useFontPacksStore((state) => state.packs);
  const catalogStatus = useFontPacksStore((state) => state.status);
  const installing = useFontPacksStore((state) => state.installing);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<"refresh" | "preview" | "install" | null>(null);
  const [updated, setUpdated] = useState(false);

  const availability = new Map(report.availability?.map(({ family, status }) => [docxFontFamilyKey(family), status]));
  const lookup = (family: string) => availability.get(docxFontFamilyKey(family));
  const unavailable = (family: string) => lookup(family) === "missing" || lookup(family) === "unsupported";
  const rules = world?.rules.filter((rule) => rule.property === "body_font_family" && typeof rule.expected === "string") ?? [];
  const templateFonts = world?.template?.font_requirements ?? [];
  const requiredFamilies = requiredDocxFontFamilies(world);
  const inScope = (rule: FontRule) => !!world
    && rule.scope.article_type === world.scope.article_type
    && rule.scope.stage === world.scope.stage
    && rule.scope.language === world.scope.language;
  const actionableRules = rules.filter((rule) => rule.unit === "font_family"
    && rule.basis_status === "confirmed"
    && typeof rule.expected === "string"
    && inScope(rule));
  const journalFamilies = new Set(actionableRules.map((rule) => docxFontFamilyKey(String(rule.expected))));
  const templateFamilies = new Set(templateFonts.map(({ family }) => docxFontFamilyKey(family)));

  const missing = declarations?.filter(({ family, embedded }) => !embedded && unavailable(family)) ?? [];
  const activeMissing = missing.filter((font) => font.active);
  const dormant = missing.filter((font) => !font.active);
  const missingFamilies = uniqueFamilies([
    ...activeMissing.map(({ family }) => family),
    ...(status?.missing ?? []).map(({ family }) => family),
  ]);
  const issues = new Map<string, FontIssue>();
  const addIssue = (family: string, source: "document" | "journal" | "template") => {
    const key = docxFontFamilyKey(family);
    const issue = issues.get(key) ?? { family: family.trim(), document: false, journal: false, template: false };
    issue[source] = true;
    issues.set(key, issue);
  };
  for (const font of activeMissing) addIssue(font.family, "document");
  for (const family of requiredFamilies) {
    if (!unavailable(family)) continue;
    const key = docxFontFamilyKey(family);
    if (journalFamilies.has(key)) addIssue(family, "journal");
    if (templateFamilies.has(key)) addIssue(family, "template");
  }
  const mappings = preview?.mappings ?? [];
  const displayedMappings = mappings.filter(({ from, to }) => unavailable(from) && lookup(to) === "available");
  const mapped = new Set(displayedMappings.map(({ from }) => docxFontFamilyKey(from)));
  const unresolved = [...issues.values()].filter((issue) => {
    const previewed = mapped.has(docxFontFamilyKey(issue.family));
    return !previewed || issue.journal || issue.template;
  });
  const needsCatalog = issues.size > 0;

  const contextKey = JSON.stringify([
    world?.version_id ?? null,
    declarations?.map(({ family, active, embedded }) => [docxFontFamilyKey(family), active, embedded]) ?? null,
    preview?.documentKey ?? null,
  ]);
  const contextRef = useRef(contextKey);
  contextRef.current = contextKey;
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  const aliveRef = useRef(true);
  const runRef = useRef(0);

  useEffect(() => {
    runRef.current += 1;
    setBusy(false);
    setActionError(null);
    setUpdated(false);
  }, [contextKey]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      runRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (needsCatalog) void useFontPacksStore.getState().load();
  }, [needsCatalog]);

  const versions = (family: string) => [...new Set(status?.loaded?.filter((face) => docxFontFamilyKey(face.family) === docxFontFamilyKey(family)).map((face) => face.version))]
    .map((version) => version ? t(($) => $.researchTools.workspace.docxFonts.installedVersion, { version }) : workspace.installed);

  async function run(operation: (current: () => boolean) => Promise<void>) {
    const token = ++runRef.current;
    const context = contextRef.current;
    const current = () => aliveRef.current && runRef.current === token && contextRef.current === context;
    setBusy(true);
    setUpdated(false);
    setActionError(null);
    try { await operation(current); }
    finally { if (current()) setBusy(false); }
  }

  function refresh() {
    return run(async (current) => {
      report.refresh();
      if (catalogStatus === "error") void useFontPacksStore.getState().load();
      try { await refreshRef.current?.(); }
      catch { if (current()) setActionError("refresh"); }
    });
  }

  function undoSubstitution(family: string) {
    return run(async (current) => {
      try { await previewRef.current?.update([{ from: family, to: null }]); }
      catch { if (current()) setActionError("preview"); }
    });
  }

  function actionFor(issue: FontIssue): FontAction | undefined {
    const exact = findDocxFontPack(packs, issue.family);
    if (exact && !exact.installed) return { pack: exact };
    if (!issue.document || !preview?.enabled || mapped.has(docxFontFamilyKey(issue.family))) return;
    const replacement = docxPreviewFont(issue.family);
    if (!replacement) return;
    const substitute = { from: issue.family, to: replacement.family };
    if (lookup(replacement.family) === "available") return { substitute };
    const pack = findDocxFontPack(packs, replacement.family);
    if (pack && !pack.installed) return { pack, substitute };
  }

  function issueSource(issue: FontIssue) {
    return [
      issue.document && (issue.journal || issue.template) ? text.usedInDocument : null,
      issue.journal ? text.requiresJournal : null,
      issue.template ? text.requiresTemplate : null,
    ].filter(Boolean).join(" · ");
  }

  const actions = new Map(unresolved.flatMap((issue) => {
    const action = actionFor(issue);
    return action ? [[docxFontFamilyKey(issue.family), action] as const] : [];
  }));
  const canRunFix = catalogStatus === "ready" && !busy && installing === null
    && !report.checking && !report.failed;
  function fix(selected: Iterable<FontAction>) {
    if (!canRunFix) return;
    const requested = [...selected];
    const installs = new Set(requested.flatMap(({ pack }) => pack ? [pack.id] : []));
    const substitutions = requested.flatMap(({ substitute }) => substitute ? [substitute] : []);
    return run(async (current) => {
      const finish = onFixStart?.();
      let error: typeof actionError = null;
      let installed = false;
      let substituted = false;
      try {
        for (const packId of installs) {
          const success = await useFontPacksStore.getState().install(packId);
          if (!current()) return;
          if (success) installed = true;
          else error = "install";
        }
        if (substitutions.length && previewRef.current?.enabled) {
          let available: DocxFontAvailability[] = [];
          try { available = await probeDocxFontFamilies(uniqueFamilies(substitutions.map(({ to }) => to))); }
          catch { error = "refresh"; }
          if (!current()) return;
          const families = new Set(available.filter(({ status }) => status === "available").map(({ family }) => docxFontFamilyKey(family)));
          const applicable = substitutions.filter(({ to }) => families.has(docxFontFamilyKey(to)));
          if (applicable.length && previewRef.current?.enabled) {
            try { await previewRef.current.update(applicable); substituted = true; }
            catch { error = "preview"; }
            if (!current()) return;
          }
        }
        try { if (installed && !substituted) await refreshRef.current?.(); }
        catch { error = "refresh"; }
        if (!current()) return;
        if (installed || substitutions.length) report.refresh();
        setUpdated(installed || substituted);
        setActionError(error);
      } finally { finish?.(); }
    });
  }

  const sourceNames = new Map(world?.sources.map((source) => [source.source_id, source.name]));
  const detailFamilies = new Set([...requiredFamilies, ...(declarations ?? []).filter(({ embedded }) => !embedded).map(({ family }) => family)]);
  const fontPacks = [...new Map([...detailFamilies].flatMap((family) => {
    const pack = findDocxFontPack(packs, family);
    return pack ? [[pack.id, pack] as const] : [];
  })).values()];
  const errorKind = loadFailed ? "load"
    : report.failed || actionError === "refresh" ? "check"
      : actionError ?? (needsCatalog && catalogStatus === "error" ? "catalog" : null);
  const error = errorKind === "load" ? text.editorFontFailed
    : errorKind === "check" ? text.probeFailed
    : errorKind === "preview" ? text.previewFailed
      : errorKind === "install" ? text.failed
        : errorKind === "catalog" ? text.catalogFailed : null;
  const missingStyles = status?.missing.some((face) => lookup(face.family) === "available");
  const activeDocumentMissing = hasActiveDocxFontIssue(declarations, report, displayedMappings);
  const missingLabel = unresolved.length ? t(($) => $.researchTools.docx.fonts.missingCount, { count: unresolved.length }) : null;
  const summary = updated && !report.checking && !error ? missingLabel ?? text.updated : missingLabel;
  const errorMessage = error && <div className="flex items-center gap-1" data-testid="docx-font-error" data-kind={errorKind}>
    <span role="alert" className="text-destructive">{error}</span>
    {errorKind !== "install" && errorKind !== "preview" && <Button size="xs" variant="ghost"
      disabled={busy || installing !== null || report.checking} onClick={() => void refresh()} data-testid="docx-font-retry">{text.retry}</Button>}
  </div>;
  const actionsBusy = busy || installing !== null;
  const canRefresh = !error && !compact;
  const fixButton = (inToolbar = false) => (actions.size > 0 || busy) && <Button type="button" size="sm"
    variant={inToolbar ? "secondary" : "default"} className="h-7 px-2" disabled={!canRunFix}
    aria-busy={busy} onMouseDown={inToolbar ? (event) => event.preventDefault() : undefined}
    onClick={() => void fix(actions.values())} data-testid={inToolbar ? "docx-fix-fonts" : "docx-font-fix-all"}>
    {busy ? <Spinner size="xs" /> : <Type className="size-3.5" />}{text.fixAll}
  </Button>;
  const panel = open && (!compact || !!summary || !!error || mappings.length > 0 || busy) &&
    <section className="space-y-2 rounded-md border p-2 text-xs" aria-label={text.title} data-testid="docx-fonts-panel"
    data-active-missing={activeDocumentMissing ? "true" : "false"}>
    <div className="flex items-start justify-between gap-2">
      <p className={missingLabel ? "font-medium text-amber-700 dark:text-amber-400" : "font-medium"}
        role="status" data-testid="docx-font-summary">{summary ?? (!error && !missingStyles && !report.checking && (declarations || report.availability?.length) ? text.noneMissing : text.title)}</p>
      {!toolbar && fixButton()}
    </div>
    {errorMessage}
    {missingFamilies.length > 0 && <p className="sr-only" data-testid="docx-font-missing-families">{missingFamilies.join(", ")}</p>}
    {unresolved.length > 0 && <ul className="space-y-2">
      {unresolved.map((issue) => {
        const key = docxFontFamilyKey(issue.family);
        const action = actions.get(key);
        const basis = issueSource(issue);
        const state = lookup(issue.family);
        return <li key={key} className="space-y-1.5 border-t pt-2 first:border-t-0 first:pt-0" data-testid="docx-font-issue" data-state={state}>
          <div className="space-y-0.5" data-testid={issue.template ? "docx-template-font" : issue.journal ? "docx-journal-font" : undefined}>
            <p className="break-words font-medium">{issue.family}</p>
            {basis && <p className="text-muted-foreground">{basis}</p>}
          </div>
          {state === "unsupported" && <span className="text-muted-foreground">{text.unsupported}</span>}
          {action && <Button size="sm" variant="outline" className="h-auto min-h-7 max-w-full justify-start whitespace-normal text-left"
            disabled={!canRunFix} onClick={() => void fix([action])} data-testid={action.substitute ? "docx-font-preview-choice" : undefined}>
            {action.pack && <ArrowDownToLine className="size-3.5 shrink-0" />}
            {action.substitute
              ? t(($) => $.researchTools.docx.fonts.previewMetric, { family: action.substitute.to })
              : t(($) => $.researchTools.docx.fonts.install, { family: action.pack.label })}
          </Button>}
        </li>;
      })}
    </ul>}
    {mappings.map(({ from, to }) => <div key={from} className="flex items-start gap-1 border-t pt-2" data-testid="docx-font-preview-mapping">
      <p className="min-w-0 flex-1 break-words">{mapped.has(docxFontFamilyKey(from))
        ? t(($) => $.researchTools.docx.fonts.previewMapping, { from, to }) : from}</p>
      <Button size="icon" variant="ghost" className="size-7 shrink-0" aria-label={t(($) => $.researchTools.docx.fonts.removePreview, { family: from })} title={text.undo}
        disabled={actionsBusy || !preview?.enabled} onClick={() => void undoSubstitution(from)}>
        <Undo2 className="size-3.5" />
      </Button>
    </div>)}
    {missingStyles && <p className="text-muted-foreground">{text.missingFaces}</p>}
    {(canRefresh || dormant.length > 0 || rules.length > 0 || templateFonts.length > 0 || fontPacks.length > 0) && <details className="border-t pt-2" data-testid="docx-font-details">
      <summary className="cursor-pointer text-muted-foreground">{text.details}</summary>
      <div className="mt-2 space-y-2">
        {dormant.length > 0 && <div className="space-y-1">
          <p className="font-medium">{t(($) => $.researchTools.docx.fonts.unused, { count: dormant.length })}</p>
          <ul>{dormant.map((font) => <li key={font.family} className="space-y-0.5">
            <p className="break-words font-medium">{font.family}</p>
          </li>)}</ul>
        </div>}
        {rules.length > 0 && <div className="space-y-1">
          <p className="font-medium">{text.journalRequirements}</p>
          {rules.map((rule) => {
            const family = String(rule.expected);
            const basis = rule.basis_status === "confirmed" ? inScope(rule) ? text.confirmed : text.outsideScope : text.unconfirmed;
            return <div key={rule.rule_id} className="space-y-1" data-testid="docx-font-rule" data-basis={rule.basis_status}>
              <p className="break-words font-medium">{family}</p>
              <p className="text-muted-foreground">{basis}</p>
              {versions(family).map((version) => <p key={version} className="text-muted-foreground">{version}</p>)}
              {rule.evidence.map((evidence) => <div key={`${evidence.source_id}:${evidence.locator}`} className="text-muted-foreground">
                <blockquote className="border-l-2 pl-2 italic">{evidence.quote}</blockquote><p>{sourceNames.get(evidence.source_id) ?? workspace.journalGuide}</p>
              </div>)}
            </div>;
          })}
        </div>}
        {templateFonts.length > 0 && <div className="space-y-1">
          <p className="font-medium">{text.templateObserved}</p>
          {templateFonts.map((font) => <div key={font.family} className="space-y-0.5" data-testid="docx-font-template-detail">
            <p className="break-words font-medium">{font.family}</p>
            {versions(font.family).map((version) => <p key={version} className="text-muted-foreground">{version}</p>)}
            <p className="text-muted-foreground">{[...new Set([
              ...font.roles.map((role) => workspace.roles[roleKeys[role as keyof typeof roleKeys] ?? "other"]),
              ...font.scripts.map((script) => workspace.scripts[scriptKeys[script as keyof typeof scriptKeys] ?? "other"]),
            ])].join(" · ")}</p>
          </div>)}
        </div>}
        {fontPacks.length > 0 && <div className="space-y-1 text-muted-foreground">
          {fontPacks.map((pack) => <p key={pack.id}>
            {pack.label} · {formatBytes(pack.approx_bytes)}
            {pack.license?.url && <> · <a href={pack.license.url} target="_blank" rel="noreferrer" className="underline">{pack.license.spdx}</a></>}
          </p>)}
        </div>}
        {canRefresh && <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={actionsBusy || report.checking}
          onClick={() => void refresh()} data-testid="docx-font-refresh"><RefreshCw className="size-3.5" />{text.refresh}</Button>}
      </div>
    </details>}
  </section>;
  return <>
    {toolbar?.enabled && createPortal(<>
      {fixButton(true)}
      {missingLabel && <Button type="button" size="xs" variant="ghost" className="text-amber-700 dark:text-amber-400"
        aria-expanded={open} onMouseDown={(event) => event.preventDefault()} onClick={toolbar.toggle}
        data-testid="docx-font-count">{missingLabel}</Button>}
      {!open && <span role="status" className="text-muted-foreground empty:hidden" data-testid="docx-font-summary">{!missingLabel && summary}</span>}
      {!open && errorMessage}
    </>, toolbar.target)}
    {panel}
  </>;
}
