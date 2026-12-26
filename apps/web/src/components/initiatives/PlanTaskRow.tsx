import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { NotLoaded, UpdatesStopped } from "./PanelMessage";
import { PlanFacts, PlanTaskTitle } from "./PlanTaskInfo";

function PlanDescription({
  threadRef: { environmentId, threadId: initiativeId },
  id,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly id: InitiativeTaskId;
}) {
  const details = useEnvironmentQuery(
    serverEnvironment.initiativeTaskDetailsLive({ environmentId, input: { initiativeId, id } }),
  );
  if (details.data === null) return <NotLoaded query={details} />;
  const { description } = details.data;
  return (
    <>
      <UpdatesStopped query={details} />
      {description.trim() === "" ? (
        <p>
          <T>No description</T>
        </p>
      ) : (
        <p
          className="text-sm whitespace-pre-wrap text-foreground wrap-anywhere"
          dir={textDirection(description)}
        >
          {description}
        </p>
      )}
    </>
  );
}

/** One task that waits for approval, with all that approving it starts. */
export function PlanTaskRow({
  threadRef,
  task,
  titles,
  overlaps,
  opened,
  onToggle,
  onOpenTask,
  choice,
  approve,
  refused,
  menu,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly task: InitiativeTask;
  readonly titles: ReadonlyMap<InitiativeTaskId, string>;
  readonly overlaps: ReadonlyArray<InitiativeTaskId>;
  /** Its description shows. */
  readonly opened: boolean;
  readonly onToggle: () => void;
  readonly onOpenTask: ((id: InitiativeTaskId) => void) | undefined;
  /** Whether it is sent back, while that is being chosen. */
  readonly choice: {
    readonly chosen: boolean;
    readonly disabled: boolean;
    readonly onChange: (chosen: boolean) => void;
  } | null;
  /** Null where it can't be approved, undefined `onClick` where it can't be now. */
  readonly approve: { readonly onClick: (() => void) | undefined } | null;
  readonly refused: string | undefined;
  readonly menu: ReactNode;
}) {
  const gt = useGT();
  const { id, title, plan } = task;
  return (
    <li className="rounded-md px-1 py-1 hover:bg-accent/50">
      <div className="flex min-w-0 items-start gap-1.5">
        {choice === null ? null : (
          <span className="flex h-6 items-center pl-1">
            <Checkbox
              aria-label={gt`Send back: ${{ title }}`}
              checked={choice.chosen}
              disabled={choice.disabled}
              onCheckedChange={(checked) => choice.onChange(checked)}
            />
          </span>
        )}
        <PlanTaskTitle task={task} onOpen={onOpenTask} />
        {approve === null ? null : (
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Approve: ${{ title }}`}
            disabled={approve.onClick === undefined}
            onClick={approve.onClick}
          >
            <T context="verb, lets a task of an initiative start">Approve</T>
          </Button>
        )}
        {menu}
      </div>
      <div
        className={cn(
          "flex flex-col gap-0.5 pr-1 pb-0.5 text-xs text-secondary-label",
          choice === null ? "pl-1" : "pl-7.5",
        )}
      >
        {plan === undefined ? null : (
          <PlanFacts
            environmentId={threadRef.environmentId}
            plan={plan}
            titles={titles}
            overlaps={overlaps}
            allFiles={opened}
          />
        )}
        {refused === undefined ? null : (
          <p role="alert" className="text-destructive wrap-anywhere">
            {refused}
          </p>
        )}
        <div>
          <InlineButton
            tone="muted"
            aria-expanded={opened}
            aria-label={gt`Description: ${{ title }}`}
            onClick={onToggle}
          >
            <T>Description</T>
            <ChevronDownIcon
              aria-hidden
              className={cn("size-3 transition-transform", !opened && "-rotate-90")}
            />
          </InlineButton>
        </div>
        {opened ? <PlanDescription threadRef={threadRef} id={id} /> : null}
      </div>
    </li>
  );
}
