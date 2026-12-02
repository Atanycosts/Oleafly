import { useEffect, useState } from "react";
import { CheckCircle2, FileText, LocateFixed, ShieldCheck, Wrench, XCircle } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { InlineDiffPreview } from "@/components/editor/diff/InlineDiffPreview";
import { DocxEquationReview } from "@/components/research/DocxEquationReview";
import { DocxTextReview } from "@/components/research/DocxTextReview";
import type { ToolApprovalRequest } from "@/lib/ai-tools";
import { AiChrome, AiMark } from "@/components/ai/AiChrome";
import { gotoLine } from "@/components/editor/cm/controller";
import { useFilesStore } from "@/store/files";
import { isAutoApprovable } from "@/store/mcp-approvals";
import type { McpApprovalDetails } from "@/lib/mcp-agent-tools";
import { useDisplayPath, useDisplayText } from "@/lib/display-path";
import { basename } from "@/lib/path-utils";
import type { ResearchTaskApprovalDetails } from "@oleafly/ai-tools";
import { toolRisk } from "@oleafly/ai-tools/approval-risk";

export function firstChangedLine(oldText: string, newText: string): number {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if ((a[i] ?? "") !== (b[i] ?? "")) return i + 1;
  }
  return 1;
}

function mcpApprovalDetails(req: ToolApprovalRequest): McpApprovalDetails | null {
  const mcp = (req as ToolApprovalRequest & { mcp?: unknown }).mcp;
  if (!mcp || typeof mcp !== "object") return null;
  const details = mcp as Partial<McpApprovalDetails>;
  if (
    typeof details.server !== "string" ||
    typeof details.tool !== "string" ||
    typeof details.argumentsPreview !== "string"
  ) {
    return null;
  }
  return details as McpApprovalDetails;
}

function researchTaskDetails(req: ToolApprovalRequest): ResearchTaskApprovalDetails | null {
  const task = (req as ToolApprovalRequest & { researchTask?: unknown }).researchTask;
  if (!task || typeof task !== "object") return null;
  const details = task as Partial<ResearchTaskApprovalDetails>;
  if (typeof details.title !== "string" || typeof details.prompt !== "string") return null;
  return details as ResearchTaskApprovalDetails;
}

const WORD_ACTION_TOOLS = {
  save_docx_document: "save",
  check_docx_template: "check",
  export_docx_document: "export",
  submit_saved_docx: "submitVersion",
  run_docx_check: "checkVersion",
} as const;

type WordAction = (typeof WORD_ACTION_TOOLS)[keyof typeof WORD_ACTION_TOOLS];

function wordActionForTool(tool: string): WordAction | undefined {
  return WORD_ACTION_TOOLS[tool as keyof typeof WORD_ACTION_TOOLS];
}

function isDocxTextEditApproval(req: ToolApprovalRequest) {
  return !!req.docxTarget && !!req.diff &&
    (req.tool === "replace_docx_text_range" || req.tool === "apply_docx_suggestion");
}

export function isDocxInlineEditApproval(req: ToolApprovalRequest) {
  return isDocxTextEditApproval(req) || !!req.docxTarget && !!req.equationReview;
}

function ResearchTaskDetails({ task }: Readonly<{ task: ResearchTaskApprovalDetails }>) {
  const { t } = useTranslation(["common", "ai"]);
  return (
    <div className="select-text space-y-2 rounded-lg border border-border/80 bg-background p-2.5 shadow-inner">
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-xs">
        <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.title)}</span>
        <span className="min-w-0 break-words font-medium text-foreground">{task.title}</span>
        {task.goal && (
          <>
            <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.goal)}</span>
            <span className="min-w-0 break-words text-foreground">{task.goal}</span>
          </>
        )}
        {task.skills.length > 0 && (
          <>
            <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.skills)}</span>
            <span className="min-w-0 break-words text-foreground">{task.skills.join(", ")}</span>
          </>
        )}
        <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.commands)}</span>
        <span className="text-foreground">{t(($) => $.ai.approval.researchTask.commandsAsk)}</span>
        <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.network)}</span>
        <span className="text-foreground">{task.network ? t(($) => $.common.state.on) : t(($) => $.common.state.off)}</span>
        <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.timeBudget)}</span>
        <span className="text-foreground">
          {task.timeBudgetMinutes == null
            ? t(($) => $.ai.approval.researchTask.timeBudgetDefault)
            : t(($) => $.ai.approval.researchTask.minutes, { count: task.timeBudgetMinutes })}
        </span>
        <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.planFirst)}</span>
        <span className="text-foreground">{task.reviewPlanFirst ? t(($) => $.common.actions.yes) : t(($) => $.common.actions.no)}</span>
        <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.startNow)}</span>
        <span className="text-foreground">{task.start ? t(($) => $.common.actions.yes) : t(($) => $.common.actions.no)}</span>
      </div>
      <div className="space-y-1 border-t border-border/60 pt-2">
        <p className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.researchTask.prompt)}</p>
        <div
          data-select-all-scope
          className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 px-2.5 py-2 text-xs text-foreground"
        >
          {task.prompt}
        </div>
      </div>
    </div>
  );
}

export { AI_GRADIENT, AiChrome, AiMark } from "@/components/ai/AiChrome";
export { isAutoApprovable } from "@/store/mcp-approvals";

export function ToolConfirm({
  req,
  onApprove,
  onReject,
  onApproveSession,
  onApproveProject,
  onApproveWordTurn,
  sessionAutoApprove,
  embedded,
  wordPresentation,
}: Readonly<{
  req: ToolApprovalRequest;
  onApprove: () => void;
  onReject: () => void;
  onApproveSession?: () => void;
  onApproveProject?: () => void;
  onApproveWordTurn?: () => void;
  sessionAutoApprove?: boolean;
  embedded?: boolean;
  wordPresentation?: "workspace" | "link";
}>) {
  const { t } = useTranslation(["common", "ai"]);
  const displayText = useDisplayText();
  const displayPath = useDisplayPath();
  const canSession = isAutoApprovable(req.tool) && !!onApproveSession;
  const commandApproval = req.tool === "run_command";
  const mcpApproval = mcpApprovalDetails(req);
  const researchTask = researchTaskDetails(req);
  const networkApproval = toolRisk(req.tool) === "network";
  const wordEditApproval = !!req.docxTarget && (!!req.diff || !!req.equationReview);
  const wordAction = req.docxTarget ? wordActionForTool(req.tool) : undefined;
  const wordActionCopy = wordAction ? t(($) => $.ai.approval.wordActions, { returnObjects: true })[wordAction] : undefined;
  const approveButtonLabel = onApproveWordTurn || wordEditApproval
    ? t(($) => $.ai.approval.wordTurn.once)
    : wordActionCopy?.confirm ?? t(($) => $.ai.approval.approve);
  let approvalLabel: string;
  if (commandApproval) {
    approvalLabel = t(($) => $.ai.approval.confirm.command);
  } else if (mcpApproval) {
    approvalLabel = t(($) => $.ai.approval.confirm.externalTool);
  } else if (researchTask) {
    approvalLabel = t(($) => $.ai.approval.confirm.researchTask);
  } else if (networkApproval) {
    approvalLabel = t(($) => $.ai.approval.confirm.internet);
  } else if (wordActionCopy) {
    approvalLabel = wordActionCopy.confirm;
  } else if (wordEditApproval) {
    approvalLabel = t(($) => $.ai.approval.confirm.wordEdit);
  } else {
    approvalLabel = t(($) => $.ai.approval.confirm.edit);
  }
  const docxTarget = req.docxTarget;
  const docxLabel = docxTarget?.title ?? docxTarget?.filename;
  const filePath = req.docxTarget ? undefined : req.diff?.path ?? req.path;
  const changeLine = req.docxTarget
    ? null
    : req.diff
      ? firstChangedLine(req.diff.oldText, req.diff.newText)
      : null;
  const diffPath = req.docxTarget ? req.docxTarget.filename ?? "word.docx" : req.diff?.path;
  const canLocateInWord = Boolean(
    docxTarget?.projectId && docxTarget.sessionId && docxTarget.revision !== undefined,
  );
  const [locatingInWord, setLocatingInWord] = useState(false);
  const [locateError, setLocateError] = useState(false);

  const locateInWord = async () => {
    if (!docxTarget?.projectId || !docxTarget.sessionId || docxTarget.revision === undefined) return;
    setLocatingInWord(true);
    setLocateError(false);
    try {
      const { revealDocxWorkspaceTarget } = await import("@/lib/docx-agent-host");
      await revealDocxWorkspaceTarget({
        projectId: docxTarget.projectId,
        sessionId: docxTarget.sessionId,
        paragraphRef: docxTarget.paragraphRef,
        sessionRevision: docxTarget.revision,
      });
    } catch {
      setLocateError(true);
    } finally {
      setLocatingInWord(false);
    }
  };

  useEffect(() => {
    if (!filePath) return;
    let cancelled = false;
    void (async () => {
      const files = useFilesStore.getState();
      if (files.activePath !== filePath) {
        await files.openFile(filePath, { opener: "assistant" });
      }
      await new Promise((r) => window.setTimeout(r, 40));
      if (cancelled) return;
      gotoLine(changeLine ?? 1);
    })();
    return () => {
      cancelled = true;
    };
  }, [filePath, changeLine]);

  let approvalHeadline: string;
  if (commandApproval) {
    approvalHeadline = t(($) => $.ai.approval.headline.command);
  } else if (mcpApproval) {
    approvalHeadline = t(($) => $.ai.approval.headline.externalTool);
  } else if (researchTask) {
    approvalHeadline = t(($) => $.ai.approval.headline.researchTask);
  } else if (networkApproval) {
    approvalHeadline = t(($) => $.ai.approval.headline.internet);
  } else if (wordActionCopy) {
    approvalHeadline = wordActionCopy.title;
  } else if (wordEditApproval) {
    approvalHeadline = t(($) => $.ai.approval.headline.wordEdit);
  } else {
    approvalHeadline = t(($) => $.ai.approval.headline.edit);
  }

  if (wordPresentation === "link") {
    return <div className="mx-3 mb-2 flex items-center justify-between gap-1 flex-wrap">
      <Button type="button" size="sm" variant="outline" disabled={locatingInWord} data-testid="tool-confirm-open-word-review"
        onClick={() => void locateInWord()}>
        <LocateFixed aria-hidden />{t(($) => $.ai.approval.reviewInWord)}
      </Button>
      {locateError && <p role="status" className="text-[0.6875rem] text-destructive">{t(($) => $.ai.approval.locateFailed)}</p>}
    </div>;
  }

  const body = (
    <div className="flex flex-col gap-3">
      <div className="flex items-start gap-2.5">
        <AiMark className="mt-0.5 text-foreground" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="text-sm font-semibold leading-snug text-foreground">
            {approvalHeadline}
          </p>
          {mcpApproval && (
            <p className="text-[0.6875rem] leading-snug text-muted-foreground">
              {t(($) => $.ai.approval.mcpNote)}
            </p>
          )}
          {researchTask && (
            <p className="text-[0.6875rem] leading-snug text-muted-foreground">
              {t(($) => $.ai.approval.researchTask.note)}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {!docxTarget && (
              <code className="inline-flex items-center gap-1 rounded-md border border-primary/25 bg-primary/10 px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium leading-none text-primary">
                <Wrench className="size-3 shrink-0 opacity-70" aria-hidden />
                {mcpApproval?.tool ?? req.tool}
              </code>
            )}
            {filePath && (
              <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-muted/50 px-1.5 py-0.5 text-[0.6875rem] leading-none text-muted-foreground">
                <FileText className="size-3 shrink-0 opacity-70" aria-hidden />
                <span className="truncate font-medium text-foreground/80" title={filePath}>
                  {basename(filePath)}
                </span>
              </span>
            )}
            {docxTarget && (
              canLocateInWord ? (
                <Tooltip
                  label={t(($) => $.ai.approval.locateInWordTitled, {
                    name: docxLabel ?? t(($) => $.ai.approval.wordTarget),
                  })}
                  className="max-w-full min-w-0"
                >
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    aria-label={t(($) => $.ai.approval.locateInWordTitled, {
                      name: docxLabel ?? t(($) => $.ai.approval.wordTarget),
                    })}
                    aria-busy={locatingInWord}
                    data-testid="tool-confirm-locate-docx"
                    disabled={locatingInWord}
                    className="max-w-full min-w-0 px-1.5"
                    onClick={() => void locateInWord()}
                  >
                    <FileText className="shrink-0 text-muted-foreground" aria-hidden />
                    <span
                      data-testid="tool-confirm-docx-target"
                      className="truncate font-medium text-foreground/80"
                    >
                      {docxLabel ?? t(($) => $.ai.approval.wordTarget)}
                    </span>
                    <LocateFixed className="shrink-0 text-muted-foreground" aria-hidden />
                  </Button>
                </Tooltip>
              ) : (
                <span
                  data-testid="tool-confirm-docx-target"
                  className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-muted/50 px-1.5 py-0.5 text-[0.6875rem] leading-none text-muted-foreground"
                >
                  <FileText className="size-3 shrink-0 opacity-70" aria-hidden />
                  <span className="truncate font-medium text-foreground/80">
                    {docxLabel ?? t(($) => $.ai.approval.wordTarget)}
                  </span>
                </span>
              )
            )}
            {docxTarget?.paragraphRef && (
              <span data-testid="tool-confirm-docx-paragraph" hidden>
                {docxTarget.paragraphRef}
              </span>
            )}
            {changeLine != null && (
              <span className="rounded-md px-1 py-0.5 font-mono text-[0.625rem] text-muted-foreground">
                {t(($) => $.ai.approval.line, { line: changeLine })}
              </span>
            )}
          </div>
          {locateError && (
            <p role="status" className="text-[0.6875rem] leading-snug text-destructive">
              {t(($) => $.ai.approval.locateFailed)}
            </p>
          )}
          {wordActionCopy && (
            <p
              data-testid="tool-confirm-docx-action"
              className="select-text break-words text-xs text-muted-foreground"
            >
              {wordActionCopy.detail}
            </p>
          )}
          {docxTarget && !wordEditApproval && (!wordActionCopy || wordAction === "submitVersion" || wordAction === "checkVersion") && (
            <p className="select-text break-words text-xs text-muted-foreground">
              {req.summary}
            </p>
          )}
          {sessionAutoApprove && (
            <p className="text-[0.6875rem] leading-snug text-[#9B72CB] dark:text-[#c4a5e8]">
              {t(($) => $.ai.approval.sessionAutoApprove)}
            </p>
          )}
        </div>
      </div>

      {commandApproval && (
        <div className="select-text space-y-2 rounded-lg border border-border/80 bg-background p-2.5 shadow-inner">
          <div className="space-y-1">
            <p className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.commandLabel)}</p>
            <pre data-select-all-scope className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 px-2.5 py-2 font-mono text-xs text-foreground">
              {displayText(req.command ?? req.summary)}
            </pre>
          </div>
          {req.cwd && (
            <div className="space-y-1">
              <p className="text-[0.6875rem] font-medium text-muted-foreground">
                {t(($) => $.ai.approval.workingDirectory)}
              </p>
              <code className="block overflow-x-auto whitespace-pre rounded-md bg-muted/50 px-2.5 py-2 font-mono text-xs text-foreground">
                {displayPath(req.cwd)}
              </code>
            </div>
          )}
        </div>
      )}

      {mcpApproval && (
        <div className="select-text space-y-2 rounded-lg border border-border/80 bg-background p-2.5 shadow-inner">
          <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-xs">
            <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.mcpServer)}</span>
            <code className="min-w-0 break-words font-mono text-foreground">
              {mcpApproval.server}
            </code>
            <span className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.toolLabel)}</span>
            <code className="min-w-0 break-words font-mono text-foreground">
              {mcpApproval.tool}
            </code>
          </div>
          <div className="space-y-1 border-t border-border/60 pt-2">
            <p className="text-[0.6875rem] font-medium text-muted-foreground">{t(($) => $.ai.approval.arguments)}</p>
            <pre data-select-all-scope className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/50 px-2.5 py-2 font-mono text-xs text-foreground">
              {displayText(mcpApproval.argumentsPreview)}
            </pre>
          </div>
        </div>
      )}

      {researchTask && <ResearchTaskDetails task={researchTask} />}

      {req.image && (
        <div className="flex justify-center overflow-hidden rounded-lg border bg-white p-2">
          <img
            src={req.image}
            alt={t(($) => $.ai.approval.figureAlt)}
            className="max-h-64 max-w-full object-contain"
          />
        </div>
      )}

      {req.docxTarget && req.equationReview && <DocxEquationReview review={req.equationReview} />}
      {isDocxTextEditApproval(req) && req.diff ? (
        <div className="max-h-64 overflow-auto rounded-md border p-2.5 text-xs">
          <DocxTextReview before={req.diff.oldText} after={req.diff.newText} />
        </div>
      ) : req.diff && diffPath && (
        <div className="overflow-hidden rounded-lg border border-border/80 bg-background shadow-inner">
          {!docxTarget && (
            <div className="flex items-center gap-1.5 border-b border-border/70 bg-muted/40 px-2.5 py-1.5">
              <FileText className="size-3 text-muted-foreground" aria-hidden />
              <span className="truncate font-mono text-[0.6875rem] text-muted-foreground" title={diffPath}>
                {diffPath}
              </span>
              {changeLine != null && (
                <span className="ml-auto shrink-0 text-[0.625rem] text-muted-foreground">
                  {t(($) => $.ai.approval.firstChange, { line: changeLine })}
                </span>
              )}
            </div>
          )}
          <div
            className={`text-[0.75rem] leading-relaxed [&_.cm-editor]:bg-transparent [&_.cm-gutters]:bg-muted/30 [&_.cm-gutters]:border-border/50 [&_.cm-lineNumbers]:min-w-[2.25rem] [&_.cm-lineNumbers_.cm-gutterElement]:px-1.5 [&_.cm-lineNumbers_.cm-gutterElement]:text-[0.625rem] [&_.cm-lineNumbers_.cm-gutterElement]:text-muted-foreground/70 ${docxTarget ? "[&_.cm-lineNumbers]:hidden" : ""}`}
          >
            <InlineDiffPreview
              path={diffPath}
              oldText={req.diff.oldText}
              newText={req.diff.newText}
              scrollToLine={changeLine ?? undefined}
            />
          </div>
        </div>
      )}

      {onApproveWordTurn && (
        <p className="text-[0.6875rem] leading-snug text-muted-foreground">
          {t(($) => $.ai.approval.wordTurn.scopeShort)}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-border/50 pt-2.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={t(($) => $.ai.approval.reject)}
          data-testid="tool-confirm-reject"
          onClick={onReject}
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <XCircle className="size-3.5" /> {t(($) => $.ai.approval.reject)}
        </Button>
        {isAutoApprovable(req.tool) && onApproveProject && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t(($) => $.ai.approval.alwaysInProjectAriaLabel)}
            data-testid="tool-confirm-approve-project"
            onClick={onApproveProject}
            className="text-muted-foreground hover:text-foreground"
          >
            <CheckCircle2 className="size-3.5" /> {t(($) => $.ai.approval.alwaysInProject)}
          </Button>
        )}
        {canSession && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t(($) => $.ai.approval.alwaysAllow)}
            data-testid="tool-confirm-approve-session"
            onClick={onApproveSession}
            className="border-0 bg-emerald-600 text-white shadow-sm hover:bg-emerald-600/90 hover:text-white"
          >
            <CheckCircle2 className="size-3.5" /> {t(($) => $.ai.approval.alwaysAllow)}
          </Button>
        )}
        <div className="ml-auto flex items-center gap-2">
          {onApproveWordTurn && (
            <Tooltip
              label={t(($) => $.ai.approval.wordTurn.scope)}
              side="top"
              wide
              className="min-w-0"
            >
              <Button
                type="button"
                size="sm"
                variant="ghost"
                data-testid="tool-confirm-approve-word-turn"
                onClick={onApproveWordTurn}
              >
                <ShieldCheck className="size-3.5" /> {t(($) => $.ai.approval.wordTurn.grant)}
              </Button>
            </Tooltip>
          )}
          <Button
            type="button"
            size="sm"
            aria-label={approveButtonLabel}
            data-testid="tool-confirm-approve"
            onClick={onApprove}
          >
            <CheckCircle2 className="size-3.5" /> {approveButtonLabel}
          </Button>
        </div>
      </div>
    </div>
  );

  if (wordPresentation === "workspace") {
    return <div role="alertdialog" aria-label={approvalLabel} className="rounded-md border bg-background p-3"
      data-testid="docx-edit-approval" data-docx-history="field">
      {body}
    </div>;
  }

  if (embedded) {
    return (
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={approvalLabel}
        className="p-1"
      >
        {body}
      </div>
    );
  }

  return (
    <AiChrome borderVariant="animated" className="mx-3 mb-2" contentClassName="p-3.5">
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={approvalLabel}
      >
        {body}
      </div>
    </AiChrome>
  );
}
