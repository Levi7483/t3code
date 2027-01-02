import { permissionGroups } from "@t3tools/client-runtime/initiative-interview";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeRunDecision,
  InitiativeRunPullRequest,
} from "@t3tools/contracts/initiativeRun";
import { T, useGT } from "gt-react";
import { useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { textDirection } from "~/textDirection";
import { Button } from "../../ui/button";
import { DecisionCard } from "./DecisionCard";
import { useDecisionSave } from "./decisionSaves";
import type { InterviewActions } from "./useInterviewActions";

type Permissions = ReadonlyArray<InitiativeRunDecision>;

interface Shared {
  readonly threadRef: ScopedThreadRef;
  readonly pullRequests: ReadonlyArray<InitiativeRunPullRequest>;
  /** Null when nothing can be allowed, such as after the interview. */
  readonly actions: InterviewActions | null;
}

/** What agents prepared and weren't allowed to do. None of it needs an answer. */
export function PermissionList({
  permissions,
  ...shared
}: Shared & { readonly permissions: Permissions }) {
  return (
    <>
      <p className="text-sm text-muted-foreground">
        <T>
          Agents prepared these but weren't allowed to do them. Nothing here is done unless you
          allow it.
        </T>{" "}
        {shared.actions === null ? null : <T>You can finish without allowing any.</T>}
      </p>
      {permissionGroups(permissions).map(({ name, permissions: grouped }) =>
        name === null ? (
          <Cards key={grouped[0]!.id} permissions={grouped} isBusy={false} {...shared} />
        ) : (
          <PermissionGroup key={name} name={name} permissions={grouped} {...shared} />
        ),
      )}
    </>
  );
}

function PermissionGroup({
  name,
  permissions,
  ...shared
}: Shared & { readonly name: string; readonly permissions: Permissions }) {
  const gt = useGT();
  const headingId = useId();
  const groupRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [isBusy, setIsBusy] = useState(false);
  const { actions } = shared;
  const open = permissions.filter(({ answer }) => answer !== "keep");
  const allowAll = async (answer: InterviewActions["answer"]) => {
    setIsBusy(true);
    // Each as it is on screen now, so one that changes meanwhile is refused and says so itself.
    for (const permission of open) await answer(permission, "keep");
    const focused = document.activeElement;
    const isHere = focused === buttonRef.current || focused === document.body;
    flushSync(() => setIsBusy(false));
    if (isHere) (buttonRef.current ?? groupRef.current)?.focus({ preventScroll: true });
  };
  return (
    <div
      ref={groupRef}
      role="group"
      tabIndex={-1}
      aria-labelledby={headingId}
      className="flex flex-col gap-3 outline-none"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3
          id={headingId}
          className="min-w-0 flex-1 text-sm font-medium wrap-anywhere"
          dir={textDirection(name)}
        >
          {name}
        </h3>
        {actions === null || (!isBusy && open.length < 2) ? null : (
          <Button
            ref={buttonRef}
            size="sm"
            variant="outline"
            disabled={isBusy}
            onClick={() => void allowAll(actions.answer)}
          >
            {isBusy ? (
              <T>Saving…</T>
            ) : open.length === permissions.length ? (
              gt`Allow all ${{ count: open.length }}`
            ) : (
              gt`Allow the other ${{ count: open.length }}`
            )}
          </Button>
        )}
      </div>
      <Cards permissions={permissions} isBusy={isBusy} {...shared} />
    </div>
  );
}

function Cards({
  permissions,
  isBusy,
  actions,
  ...shared
}: Shared & { readonly permissions: Permissions; readonly isBusy: boolean }) {
  return (
    <ul className="flex flex-col gap-3">
      {permissions.map((permission) => (
        <DecisionCard key={permission.id} decision={permission} actions={null} {...shared}>
          {actions !== null ? (
            <Permission permission={permission} actions={actions} isBusy={isBusy} />
          ) : permission.answer === "keep" ? null : (
            <p>
              <T>Not allowed.</T>
            </p>
          )}
        </DecisionCard>
      ))}
    </ul>
  );
}

function Permission({
  permission,
  actions,
  isBusy,
}: {
  readonly permission: InitiativeRunDecision;
  readonly actions: InterviewActions;
  /** Its whole group is being allowed. */
  readonly isBusy: boolean;
}) {
  const gt = useGT();
  const allowRef = useRef<HTMLButtonElement>(null);
  const { isSaving, error } = useDecisionSave(actions.runId, permission, "answer");
  const isAllowed = permission.answer === "keep";
  const isLocked = isSaving || isBusy;
  const save = async (answer: "keep" | null) => {
    await actions.answer(permission, answer);
    // A save locks the buttons, and taking it back removes the one that was pressed.
    if (document.activeElement === document.body) allowRef.current?.focus({ preventScroll: true });
  };
  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
      <div
        role="group"
        aria-label={gt`Your permission for “${{ question: permission.question }}”`}
        className="flex flex-wrap items-center gap-2"
      >
        <Button
          ref={allowRef}
          size="sm"
          variant={isAllowed ? "default" : "outline"}
          aria-pressed={isAllowed}
          disabled={isLocked}
          onClick={() => {
            if (!isAllowed) void save("keep");
          }}
        >
          <T context="verb, permits an agent to do something">Allow</T>
        </Button>
        {isAllowed ? (
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={isLocked}
            onClick={() => void save(null)}
          >
            <T context="verb, withdraws a permission">Take back</T>
          </Button>
        ) : null}
        <span className="text-xs text-muted-foreground" role="status">
          {isSaving ? (
            <T>Saving…</T>
          ) : isAllowed ? (
            <T>The coordinator is told once you finish.</T>
          ) : null}
        </span>
      </div>
      {error === null ? null : (
        <p className="text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
