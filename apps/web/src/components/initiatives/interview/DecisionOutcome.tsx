import { isOneWayDoor } from "@t3tools/client-runtime/initiative-interview";
import { type InitiativeRunDecision, splitConsequence } from "@t3tools/contracts/initiativeRun";
import { T } from "gt-react";
import type { ReactNode } from "react";

import { textDirection } from "~/textDirection";

export function UserText({ children }: { readonly children: string }) {
  return (
    <p className="whitespace-pre-wrap wrap-anywhere" dir={textDirection(children)}>
      {children}
    </p>
  );
}

export function Fact({
  label,
  children,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

/**
 * What the user approves or keeps: the agent's choice, or its rework for what they asked for
 * instead. Shared with the dialog that asks before a held pull request is merged.
 */
export function DecisionOutcome({
  decision,
  children,
}: {
  readonly decision: Pick<
    InitiativeRunDecision,
    "kind" | "choice" | "undoable" | "changedTo" | "reworkState"
  > &
    Partial<Pick<InitiativeRunDecision, "reason" | "awaitsPermission">>;
  /** More about the agent's choice. */
  readonly children?: ReactNode;
}) {
  const { kind, choice } = decision;
  const { consequence } = splitConsequence(decision.reason ?? null);
  return (
    <>
      {consequence === null || !isOneWayDoor(decision) ? null : (
        <Fact label={<T>Can't be undone later</T>}>
          <UserText>{consequence}</UserText>
        </Fact>
      )}
      {choice !== null ? (
        <Fact
          label={
            decision.awaitsPermission === true ? <T>What is prepared</T> : <T>The agent chose</T>
          }
        >
          <UserText>{choice}</UserText>
        </Fact>
      ) : kind === "decision" ? (
        <p className="text-muted-foreground">
          <T>The agent didn't record what it chose.</T>
        </p>
      ) : null}
      {children}
      {decision.changedTo === null ? null : (
        <Fact label={<T>You asked for</T>}>
          <UserText>{decision.changedTo}</UserText>
        </Fact>
      )}
      {decision.reworkState === "ready" ? (
        <p>
          {isOneWayDoor(decision) ? (
            <T>The rework is done. Look at it, then approve it or ask for something else.</T>
          ) : (
            <T>The rework is done. Look at it, then keep it or ask for something else.</T>
          )}
        </p>
      ) : null}
    </>
  );
}
