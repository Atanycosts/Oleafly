import type { ToolApprovalRequest } from "@/lib/ai-tools";
import type { ApprovalMode, DocxApprovalScope, DocxToolApprovalRequest } from "@oleafly/ai-tools";
import { useAgentWorkspaceStore } from "@/store/agent-workspace";
import { useChatsStore } from "@/store/chats";

export interface RegisteredApproval {
  req: ToolApprovalRequest;
  resolve: (ok: boolean) => void;
  mode: ApprovalMode;
  approveWordTurn?: () => void;
}

interface WordTurnApproval {
  scope: DocxApprovalScope;
  dispose(): void;
}

export interface ActiveChatRun {
  flowId: string;
  controller: AbortController;
  projectId: string | null;
  chatId: string | null;
  pendingApproval: RegisteredApproval | null;
  wordApproval: WordTurnApproval | null;
  wordApprovalSingleStep: boolean;
  lastPartAt: number;
}

let active: ActiveChatRun | null = null;
const listeners = new Set<() => void>();
const presentedWordApprovals = new WeakSet<RegisteredApproval>();

function emit() {
  for (const fn of [...listeners]) fn();
}

export function presentWordApproval(approval: RegisteredApproval): () => void {
  presentedWordApprovals.add(approval);
  emit();
  return () => {
    presentedWordApprovals.delete(approval);
    emit();
  };
}

export function isWordApprovalPresented(approval: RegisteredApproval | null): boolean {
  return approval !== null && presentedWordApprovals.has(approval);
}

export function beginChatRun(controller: AbortController, projectId: string | null): ActiveChatRun {
  if (active) endChatRun(active);
  active = { flowId: crypto.randomUUID(), controller, projectId, chatId: null, pendingApproval: null, wordApproval: null, wordApprovalSingleStep: false, lastPartAt: Date.now() };
  if (projectId) useAgentWorkspaceStore.getState().beginFollow(projectId, { kind: "chat", flowId: active.flowId, chatId: null });
  emit();
  return active;
}

export function updateChatRun(
  run: ActiveChatRun,
  patch: Partial<Pick<ActiveChatRun, "chatId" | "pendingApproval" | "lastPartAt">>,
): void {
  if (active !== run) return;
  Object.assign(run, patch);
  emit();
}

export function endChatRun(run: ActiveChatRun): void {
  if (active !== run) return;
  run.pendingApproval?.resolve(false);
  active = null;
  revokeWordTurnApproval(run);
  emit();
}

export function revokeWordTurnApproval(run: ActiveChatRun): void {
  const approval = run.wordApproval;
  if (!approval) return;
  run.wordApproval = null;
  approval.dispose();
  if (active === run) emit();
}

export function switchToSingleStepWordApproval(run: ActiveChatRun): void {
  run.wordApprovalSingleStep = true;
  revokeWordTurnApproval(run);
}

export function isCurrentWordChat(run: ActiveChatRun): boolean {
  const chats = useChatsStore.getState();
  return active === run && !run.controller.signal.aborted && run.chatId !== null &&
    chats.projectId === run.projectId && chats.activeId === run.chatId;
}

function inWordTurnScope(run: ActiveChatRun, scope: DocxApprovalScope): boolean {
  return isCurrentWordChat(run) && run.projectId === scope.target.projectId && scope.canContinue();
}

export function canApproveWordTurn(run: ActiveChatRun, req: DocxToolApprovalRequest, scope: DocxApprovalScope): boolean {
  return !run.wordApprovalSingleStep && req.continuousEdit === true &&
    req.docxTarget.revision === scope.revision() && inWordTurnScope(run, scope);
}

export function approveWordTurn(run: ActiveChatRun, req: DocxToolApprovalRequest, scope: DocxApprovalScope): void {
  if (!canApproveWordTurn(run, req, scope)) return;
  revokeWordTurnApproval(run);
  const revoke = () => revokeWordTurnApproval(run);
  const validate = () => { if (!inWordTurnScope(run, scope)) revoke(); };
  const unsubscribe = scope.subscribe(validate);
  const unsubscribeChat = useChatsStore.subscribe((next, previous) => {
    if (next.projectId !== previous.projectId || next.activeId !== previous.activeId) validate();
  });
  run.controller.signal.addEventListener("abort", revoke, { once: true });
  run.wordApproval = { scope, dispose: () => {
    unsubscribe();
    unsubscribeChat();
    run.controller.signal.removeEventListener("abort", revoke);
  } };
  emit();
}

export function wordTurnCommitGuard(run: ActiveChatRun, req: DocxToolApprovalRequest, scope: DocxApprovalScope): (() => void) | undefined {
  const approval = run.wordApproval;
  if (!approval || !req.continuousEdit || approval.scope.key !== scope.key) return;
  if (!inWordTurnScope(run, approval.scope)) {
    revokeWordTurnApproval(run);
    return;
  }
  return () => {
    if (run.wordApproval !== approval || !inWordTurnScope(run, approval.scope)) {
      if (run.wordApproval === approval) revokeWordTurnApproval(run);
      throw new Error("Continuous Word approval ended before this edit. Ask for approval again.");
    }
  };
}

export function activeChatRun(): ActiveChatRun | null {
  return active;
}

export function subscribeChatRun(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
