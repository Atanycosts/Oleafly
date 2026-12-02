import { useLayoutEffect, useSyncExternalStore } from "react";
import { ToolConfirm, isDocxInlineEditApproval } from "@/components/ai/ToolConfirm";
import { activeChatRun, isCurrentWordChat, presentWordApproval, subscribeChatRun, type RegisteredApproval } from "@/components/ai/chat-run-registry";

export function usePendingDocxEditApproval(projectId: string, sessionId: string) {
  return useSyncExternalStore(subscribeChatRun, () => {
    const run = activeChatRun();
    if (!run?.pendingApproval || !isCurrentWordChat(run)) return null;
    const { req } = run.pendingApproval;
    return req.docxTarget?.projectId === projectId && req.docxTarget.sessionId === sessionId &&
      isDocxInlineEditApproval(req) ? run.pendingApproval : null;
  });
}

export function DocxEditApprovalPanel({ approval }: { approval: RegisteredApproval }) {
  useLayoutEffect(() => presentWordApproval(approval), [approval]);
  return <ToolConfirm
    req={approval.req}
    wordPresentation="workspace"
    onApprove={() => approval.resolve(true)}
    onReject={() => approval.resolve(false)}
    onApproveWordTurn={approval.approveWordTurn}
  />;
}
