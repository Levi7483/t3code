import { isRunWorking } from "@t3tools/client-runtime/initiative-run";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import type { InitiativeRunStatus } from "@t3tools/contracts/initiativeRun";
import { part, plural, T, useGT } from "gt-react";
import { useId, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useInitiativeRunStatus } from "~/state/initiativeRuns";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { closeRunForm, openRunForm, useRunForm } from "./runForm";
import { StartRunForm } from "./StartRunForm";
import { useRunActions } from "./useRunActions";

/** Switches an initiative's autonomous mode. Nothing where the server has none. */
export function AutonomousMode({
  threadRef,
  initiative,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
}) {
  const status = useInitiativeRunStatus(threadRef);
  return status === null || initiative.status === "archived" ? null : (
    <Loaded threadRef={threadRef} initiative={initiative} status={status} />
  );
}

function Loaded({
  threadRef,
  initiative,
  status,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
  readonly status: InitiativeRunStatus;
}) {
  const gt = useGT();
  const switchId = useId();
  const actions = useRunActions(threadRef);
  const isFormOpen = useRunForm(({ openFor }) => openFor === threadKey(threadRef));
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { run, workersWorking } = status;
  const isOn = isRunWorking(run);
  const change = async (request: Promise<string | null>) => {
    setIsBusy(true);
    setError(await request);
    setIsBusy(false);
  };
  return (
    <section aria-label={gt`Autonomous mode`} className="flex flex-col gap-1 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <label htmlFor={switchId} className="flex-1 font-medium">
          <T>Autonomous mode</T>
        </label>
        {run?.state === "first-questions" ? (
          <Button
            size="xs"
            variant="outline"
            disabled={isBusy || !actions.canStart}
            onClick={() => void change(actions.skipQuestions(run.id))}
          >
            <T>Skip questions</T>
          </Button>
        ) : null}
        <Switch
          id={switchId}
          size="sm"
          checked={isOn}
          disabled={isBusy || !actions.canStart}
          onCheckedChange={(on) => {
            setError(null);
            if (on) openRunForm(threadRef);
            else if (run !== null) void change(actions.stop(run.id));
          }}
        />
      </div>
      {isOn && run !== null ? (
        <WorkingLine run={run} isPaused={initiative.status === "paused"} />
      ) : (run?.state === "ended" || run?.state === "rework") && workersWorking > 0 ? (
        <p className="text-muted-foreground">
          {gt`${plural(
            { count: workersWorking },
            {
              one: part`${{ count: workersWorking }} worker is finishing.`,
              other: part`${{ count: workersWorking }} workers are finishing.`,
            },
          )}`}
        </p>
      ) : null}
      {error === null ? null : (
        <p className="text-destructive" role="alert">
          {error}
        </p>
      )}
      {isFormOpen && !isOn ? (
        <StartRunForm
          threadRef={threadRef}
          initiative={initiative}
          status={status}
          onClose={closeRunForm}
        />
      ) : null}
    </section>
  );
}

function WorkingLine({
  run,
  isPaused,
}: {
  readonly run: NonNullable<InitiativeRunStatus["run"]>;
  readonly isPaused: boolean;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const at = (time: string) => formatDateTimeTimestamp(time, timestampFormat);
  return (
    <p className="text-muted-foreground" role="status">
      {isPaused ? (
        <T>Waits until you resume the initiative.</T>
      ) : run.state === "first-questions" ? (
        run.questionsUntil === null ? (
          <T>First questions: answer what the coordinator asks. Then it goes on without you.</T>
        ) : (
          gt`First questions until ${{ time: at(run.questionsUntil) }}. Then it goes on without you.`
        )
      ) : run.supervised === true ? (
        run.endsAt === null ? (
          gt`Running since ${{ time: at(run.startedAt) }}. It asks you its questions.`
        ) : (
          gt`Running since ${{ time: at(run.startedAt) }}, until ${{ end: at(run.endsAt) }}. It asks you its questions.`
        )
      ) : run.endsAt === null ? (
        gt`Running since ${{ time: at(run.startedAt) }}`
      ) : (
        gt`Running since ${{ time: at(run.startedAt) }}, until ${{ end: at(run.endsAt) }}`
      )}
    </p>
  );
}
