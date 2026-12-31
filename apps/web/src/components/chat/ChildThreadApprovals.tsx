import { visibleApprovals, workerCard } from "@t3tools/client-runtime/composer-dismissals";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT, useMessages, Var } from "gt-react";
import { useEnvironmentScope } from "../../state/session";
import { childThreadApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { ApprovalText } from "./ApprovalText";
import { InlineButton } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import { composerDismissals, useComposerDismissals } from "./composerDismissals";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { LandedClickGuard, useLandedClicks } from "./LandedClickGuard";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import {
  finishResponse,
  isAnswered,
  requestResponseKey,
  startResponse,
  useRequestResponses,
} from "./requestResponses";

const approvalKey = ({ thread, approval }: ChildThreadApproval) =>
  requestResponseKey(thread.environmentId, thread.threadId, approval.requestId);

export function ChildApproval({
  entry,
  onDismiss,
  onOpenThread,
}: {
  entry: ChildThreadApproval;
  onDismiss?: () => void;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const canRespond = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  const respond = useAtomCommand(threadEnvironment.respondToApproval, { reportFailure: false });
  const gt = useGT();
  const messages = useMessages();
  const { approval } = entry;
  const responseKey = approvalKey(entry);
  const response = useRequestResponses((responses) => responses[responseKey]);
  const childLink = (
    <InlineButton onClick={() => onOpenThread(entry.thread.threadId, entry.thread.environmentId)}>
      {entry.title}
    </InlineButton>
  );
  return (
    <section
      aria-label={gt`Approval from ${{ title: entry.title }}`}
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <p className="min-w-0 font-medium wrap-anywhere [--inline-button-text-align:start] [--inline-button-white-space:normal]">
          <T>
            Approval needed from <Var>{childLink}</Var>
          </T>
        </p>
        {onDismiss ? (
          <ComposerBanner.Dismiss
            type="button"
            aria-label={gt`Dismiss`}
            disabled={isAnswered(response)}
            onClick={onDismiss}
          />
        ) : null}
      </div>
      {approval.pushHooks ? (
        <>
          <p className="mb-1">{messages(PUSH_HOOKS_APPROVAL_QUESTION)}</p>
          <PushHooksApprovalDetails pushHooks={approval.pushHooks} />
        </>
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="mt-2 text-muted-foreground">{approval.appName}</p> : null}
      {approval.responseCapability !== "live" ? (
        <p className="mt-2 text-warning">
          <T>Provider process is gone. Interrupt or restart the child thread to respond.</T>
        </p>
      ) : null}
      {approval.reason ? <p className="mt-2 text-muted-foreground">{approval.reason}</p> : null}
      {approval.fullAccessOverride ? (
        <p className="mt-2 text-muted-foreground">
          {fullAccessOverrideExplanation(approval.fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.thread.environmentId}
          requestId={approval.requestId}
          isResponding={isAnswered(response)}
          canRespond={approval.responseCapability === "live"}
          disabled={!canRespond}
          options={approval.options}
          onRespondToApproval={async (requestId, decision) => {
            if (!canRespond || !startResponse(responseKey)) return;
            const result = await respond({
              environmentId: entry.thread.environmentId,
              input: { threadId: entry.thread.threadId, requestId, decision },
            });
            if (result._tag !== "Failure") finishResponse(responseKey, { status: "sent" });
            else if (isAtomCommandInterrupted(result)) finishResponse(responseKey, null);
            else {
              const failure = squashAtomCommandFailure(result);
              finishResponse(responseKey, {
                status: "failed",
                error:
                  failure instanceof Error
                    ? failure.message
                    : gt`Failed to submit approval decision.`,
              });
            }
            return result;
          }}
        />
      </div>
      {response?.status === "failed" ? (
        <p role="alert" className="mt-2 text-destructive">
          {response.error}
        </p>
      ) : null}
    </section>
  );
}

export function ChildThreadApprovals({
  threadRef,
  onOpenThread,
}: {
  threadRef: ScopedThreadRef | null;
  onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
}) {
  const approvals = visibleApprovals(
    useAtomValue(childThreadApprovalsAtom(threadRef)),
    threadRef,
    useComposerDismissals(),
  );
  const { moved, isNew } = useLandedClicks(approvals.map(approvalKey));
  if (approvals.length === 0) return null;
  return (
    <div className="mb-2 max-h-80 overflow-auto">
      <LandedClickGuard guarded={moved} className="flex flex-col gap-2">
        {approvals.map((entry) => {
          const key = approvalKey(entry);
          return (
            <LandedClickGuard key={key} guarded={isNew(key)}>
              <ChildApproval
                entry={entry}
                onOpenThread={onOpenThread}
                onDismiss={() => composerDismissals.set([workerCard(threadRef, entry)], true)}
              />
            </LandedClickGuard>
          );
        })}
      </LandedClickGuard>
    </div>
  );
}
