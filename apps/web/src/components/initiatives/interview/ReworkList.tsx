import { useAtomValue } from "@effect/atom-react";
import { isOneWayDoor } from "@t3tools/client-runtime/initiative-interview";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeInterview, InitiativeRunDecision } from "@t3tools/contracts/initiativeRun";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { initiativeTasksAtom } from "~/state/initiativeTasks";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { UpdatesStopped } from "../PanelMessage";
import { PlanApproval } from "../PlanApproval";
import { useCanDecidePlan } from "../usePlanActions";
import { DecisionCard } from "./DecisionCard";
import { Fact } from "./DecisionOutcome";
import type { InterviewActions } from "./useInterviewActions";

/** The changed answers of a finished interview, with the rework that was proposed for each. */
export function ReworkList({
  threadRef,
  interview,
  waiting,
  actions,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly interview: InitiativeInterview;
  readonly waiting: ReadonlyArray<InitiativeRunDecision>;
  /** Null while nothing can be decided. */
  readonly actions: InterviewActions | null;
}) {
  const { environmentId, threadId } = threadRef;
  const query = useEnvironmentQuery(
    serverEnvironment.initiativeTasksLive({ environmentId, input: { initiativeId: threadId } }),
  );
  const tasks = useAtomValue(initiativeTasksAtom(threadKey(threadRef))) ?? [];
  const canDecidePlan = useCanDecidePlan(threadRef);
  const proposed = new Set(waiting.flatMap(({ reworkTaskIds }) => reworkTaskIds));
  return (
    <>
      <UpdatesStopped query={query} />
      <ul className="flex flex-col gap-3">
        {waiting.map((decision) => {
          const own = tasks.filter(({ id }) => decision.reworkTaskIds.includes(id));
          return (
            <DecisionCard
              key={decision.id}
              threadRef={threadRef}
              decision={decision}
              pullRequests={interview.pullRequests}
            >
              {own.length === 0 ? (
                <p className="text-muted-foreground">
                  <T>No rework is proposed yet. The coordinator proposes it as tasks.</T>
                </p>
              ) : (
                <Fact label={<T>Proposed rework</T>}>
                  <ul className="list-disc ps-5">
                    {own.map(({ id, title }) => (
                      <li key={id} dir={textDirection(title)}>
                        {title}
                      </li>
                    ))}
                  </ul>
                </Fact>
              )}
              {actions === null ? null : <KeepAfterAll decision={decision} actions={actions} />}
            </DecisionCard>
          );
        })}
      </ul>
      <PlanApproval
        threadRef={threadRef}
        tasks={tasks.filter(({ id }) => proposed.has(id))}
        canChange={canDecidePlan && actions !== null}
      />
    </>
  );
}

function KeepAfterAll({
  decision,
  actions,
}: {
  readonly decision: InitiativeRunDecision;
  readonly actions: InterviewActions;
}) {
  const gt = useGT();
  const [isAsking, setIsAsking] = useState(false);
  // The answer the user was asked about, which another device can change meanwhile.
  const [asked, setAsked] = useState(decision);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keep = async () => {
    setIsAsking(false);
    setIsBusy(true);
    setError(await actions.keepAfterAll(asked));
    setIsBusy(false);
  };
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        size="sm"
        variant="outline"
        aria-label={
          isOneWayDoor(decision)
            ? gt`Approve one-way door: ${{ question: decision.question }}`
            : gt`Keep after all: ${{ question: decision.question }}`
        }
        disabled={isBusy || !actions.canFinish}
        onClick={() => {
          setAsked(decision);
          setIsAsking(true);
        }}
      >
        {isOneWayDoor(decision) ? <T>Approve one-way door</T> : <T>Keep after all</T>}
      </Button>
      {error === null ? null : (
        <p className="text-destructive" role="alert">
          {error}
        </p>
      )}
      <AlertDialog open={isAsking} onOpenChange={setIsAsking}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {isOneWayDoor(asked) ? (
                <T>Approve this one-way door after all?</T>
              ) : (
                <T>Keep what the agent chose after all?</T>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                The proposed rework is canceled. Pull requests that no other answer holds back are
                marked ready. If they weren't checked as they are now, or a worker isn't done yet,
                they stay drafts until you finish the interview again.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button onClick={() => void keep()}>
              {isOneWayDoor(asked) ? <T>Approve one-way door</T> : <T>Keep after all</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
