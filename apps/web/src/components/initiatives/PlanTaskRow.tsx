import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeTask, InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { T, useGT } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode, RefCallback } from "react";

import { cn } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
import { InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { ApproveButton } from "./ApproveButton";
import { NotLoaded, UpdatesStopped } from "./PanelMessage";
import { PlanFacts, PlanRefusal, PlanTaskTitle, UnsavedLine } from "./PlanTaskInfo";
import type { PlanApprovable, PlanVersion } from "./usePlanActions";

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
  returnedRef,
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
  readonly returnedRef: RefCallback<HTMLButtonElement> | undefined;
  /** Whether it is sent back, while that is being chosen. */
  readonly choice: {
    readonly chosen: boolean;
    readonly disabled: boolean;
    readonly onChange: (chosen: boolean) => void;
  } | null;
  /** Null where nothing can be approved. */
  readonly approve:
    | (PlanApprovable & { readonly onApprove: (versions: ReadonlyArray<PlanVersion>) => void })
    | null;
  readonly refused: string | undefined;
  readonly menu: ReactNode;
}) {
  const gt = useGT();
  const { id, title, plan } = task;
  return (
    <li data-plan-part={id} className="rounded-md px-1 py-1 hover:bg-accent/50">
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
        <PlanTaskTitle task={task} onOpen={onOpenTask} returnedRef={returnedRef} />
        {approve === null ? null : (
          <ApproveButton
            size="xs"
            aria-label={gt`Approve: ${{ title }}`}
            versions={approve.version && [approve.version]}
            onApprove={approve.onApprove}
          >
            <T context="verb, lets a task of an initiative start">Approve</T>
          </ApproveButton>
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
            threadRef={threadRef}
            id={id}
            plan={plan}
            titles={titles}
            overlaps={overlaps}
            all={opened}
            onOpen={onOpenTask}
          />
        )}
        {approve === null || approve.unsaved === null ? null : (
          <UnsavedLine place={approve.unsaved} />
        )}
        {refused === undefined ? null : (
          <PlanRefusal threadRef={threadRef} id={id} reason={refused} />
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
