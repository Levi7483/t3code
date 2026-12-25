import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { CircleAlertIcon, XIcon } from "lucide-react";

import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { CopyDetailsButton } from "./CopyDetailsButton";
import { setInitiativeNotice, useInitiativeNotice } from "./initiativeNotices";
import { INITIATIVE_FAILURE_TITLES } from "./useInitiativeActions";

/** Says how a failed pause or archive left the initiative, and what to do about it. */
export function InitiativeNotice({
  threadRef,
  busy,
  disabled,
  onRetry,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onRetry: (action: "pause" | "archive") => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const notice = useInitiativeNotice(threadRef);
  if (notice === undefined) return null;
  const { action, failure } = notice;
  const lost = failure.kind === "lost";
  return (
    <Alert variant={lost ? "warning" : "error"} size="compact" controlAlignment="first-line">
      <CircleAlertIcon />
      <AlertTitle>{m(INITIATIVE_FAILURE_TITLES[lost ? "lost" : action])}</AlertTitle>
      <AlertDescription>
        <p>{failure.message}</p>
        {failure.workers.length === 0 ? null : (
          <ul className="max-h-40 space-y-1 overflow-y-auto">
            {failure.workers.map((worker) => {
              const title = formatSubagentDisplayTitle(worker.title);
              return (
                <li key={worker.id} className="flex min-w-0 items-baseline gap-2">
                  <span className="flex min-w-0">
                    <InlineButton
                      className="min-w-0 shrink"
                      onClick={() =>
                        void navigate({
                          to: "/$environmentId/$threadId",
                          params: buildThreadRouteParams(
                            scopeThreadRef(threadRef.environmentId, worker.id),
                          ),
                        })
                      }
                    >
                      <span className="truncate" dir={textDirection(title)}>
                        {title}
                      </span>
                    </InlineButton>
                  </span>
                  <span className="shrink-0">
                    {worker.hasQueuedMessage ? (
                      <T>Queued message</T>
                    ) : (
                      <T context="a worker that is still running">Running</T>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
        {lost && failure.report === null ? null : (
          <div className="flex flex-wrap gap-2">
            {lost ? null : (
              <Button
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => onRetry(action)}
              >
                <T>Try again</T>
              </Button>
            )}
            {failure.report === null ? null : <CopyDetailsButton report={failure.report} />}
          </div>
        )}
      </AlertDescription>
      <AlertAction>
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={busy}
          aria-label={gt`Dismiss`}
          onClick={() => setInitiativeNotice(threadRef, undefined)}
        >
          <XIcon />
        </Button>
      </AlertAction>
    </Alert>
  );
}
