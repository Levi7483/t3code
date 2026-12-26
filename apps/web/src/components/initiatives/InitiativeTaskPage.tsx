import {
  createCorrection,
  editTaskField,
  type InitiativeTaskRow,
  readTaskField,
  savedTaskField,
  unsavedTaskField,
} from "@t3tools/client-runtime/initiative-task-list";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  INITIATIVE_TASK_DESCRIPTION_MAX_CHARS,
  INITIATIVE_TASK_TITLE_MAX_CHARS,
  InitiativeTaskId,
} from "@t3tools/contracts/initiativeTask";
import { T, useGT, useLocale } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { useOpenIssueLink } from "~/lib/openIssueLink";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { TaskStage, TaskWorker, useTaskWorkerNames } from "./InitiativeTaskInfo";
import { NO_NEW_TASK, newTaskText, useInitiativeTaskDrafts } from "./initiativeTaskDrafts";
import { NotLoaded, UpdatesStopped } from "./PanelMessage";
import { type InitiativeTaskDecision, showInitiativeTaskFailure } from "./useInitiativeTaskChanges";

function TaskForm({
  name,
  isNew = false,
  title,
  description,
  descriptionLoad,
  canChange,
  saving,
  unchanged = false,
  onTitle,
  onDescription,
  onSave,
  onBack,
  about,
  actions,
  notice,
}: {
  readonly name: string;
  readonly isNew?: boolean;
  readonly title: string;
  /** Null until loaded. */
  readonly description: string | null;
  /** What there is to say about loading it, below its label or field. */
  readonly descriptionLoad?: ReactNode;
  readonly canChange: boolean;
  readonly saving: boolean;
  readonly unchanged?: boolean;
  readonly onTitle: (text: string) => void;
  readonly onDescription: (text: string) => void;
  readonly onSave: () => void;
  readonly onBack: () => void;
  readonly about?: ReactNode;
  readonly actions?: ReactNode;
  readonly notice?: ReactNode;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [tried, setTried] = useState(false);
  const titleMax = INITIATIVE_TASK_TITLE_MAX_CHARS.toLocaleString(locale);
  const descriptionMax = INITIATIVE_TASK_DESCRIPTION_MAX_CHARS.toLocaleString(locale);
  // Counted the way the server counts.
  const length = title.trim().length;
  const titleError =
    length > INITIATIVE_TASK_TITLE_MAX_CHARS
      ? gt`The title can be at most ${{ max: titleMax }} characters.`
      : tried && length === 0
        ? gt`Enter a title for the task.`
        : null;
  const descriptionTooLong = (description ?? "").length > INITIATIVE_TASK_DESCRIPTION_MAX_CHARS;
  const blocked =
    saving || unchanged || length > INITIATIVE_TASK_TITLE_MAX_CHARS || descriptionTooLong;
  // Not disabled while saving: that would drop focus, and with it the next keys.
  const readOnly = !canChange || saving;
  return (
    <form
      aria-label={name}
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canChange || blocked) return;
        setTried(length === 0);
        if (length > 0) onSave();
      }}
    >
      <div>
        <Button size="xs" variant="ghost-muted" onClick={onBack}>
          <ArrowLeftIcon />
          <T>Back to tasks</T>
        </Button>
      </div>
      {about}
      <div className="flex flex-col gap-1 text-xs">
        <label className="flex flex-col gap-1">
          <T context="name of a task">Title</T>
          <Input
            data-workspace-focus-default={isNew ? "" : undefined}
            aria-invalid={titleError !== null}
            readOnly={readOnly}
            value={title}
            onChange={(event) => onTitle(event.target.value)}
          />
        </label>
        {titleError === null ? null : (
          <p className="text-sm text-destructive" role="alert">
            {titleError}
          </p>
        )}
      </div>
      <div className="flex flex-col gap-1 text-xs">
        {description === null ? (
          <T>Description</T>
        ) : (
          <label className="flex flex-col gap-1">
            <T>Description</T>
            <Textarea
              rows={8}
              aria-invalid={descriptionTooLong}
              readOnly={readOnly}
              value={description}
              onChange={(event) => onDescription(event.target.value)}
            />
          </label>
        )}
        {descriptionLoad}
        {descriptionTooLong ? (
          <p className="text-sm text-destructive" role="alert">
            {gt`The description can be at most ${{ max: descriptionMax }} characters.`}
          </p>
        ) : null}
      </div>
      {canChange ? (
        <div className="flex flex-wrap items-center gap-2">
          {actions}
          <span className="flex-1" />
          {saving ? <Spinner size="sm" /> : null}
          <Button type="submit" size="sm" disabled={blocked}>
            <T>Save</T>
          </Button>
        </div>
      ) : null}
      {notice}
    </form>
  );
}

export function NewTaskPage({
  threadRef,
  canChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly canChange: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId: initiativeId } = threadRef;
  const { newTask: draft, change } = useInitiativeTaskDrafts(threadRef);
  const create = useAtomCommand(serverEnvironment.createInitiativeTask, { reportFailure: false });
  const update = useAtomCommand(serverEnvironment.updateInitiativeTask, { reportFailure: false });

  const save = async () => {
    const id = draft.id ?? InitiativeTaskId.make(randomUUID());
    const text = newTaskText(draft);
    const sent = [...draft.sent, text];
    change(() => ({ newTask: { ...draft, id, sent, saving: true } }));
    let result = await create({ environmentId, input: { initiativeId, id, ...text } });
    const correction = createCorrection(sent, text);
    if (result._tag !== "Failure" && correction !== null) {
      result = await update({ environmentId, input: { initiativeId, id, ...correction } });
    }
    if (result._tag === "Failure") {
      change(({ newTask }) => ({ newTask: { ...newTask, saving: false } }));
      void showInitiativeTaskFailure("save", "create-task", initiativeId, result);
      return;
    }
    change(({ page }) => ({
      newTask: NO_NEW_TASK,
      page: page.kind === "task" ? page : { kind: "list", from: id },
    }));
  };

  return (
    <TaskForm
      isNew
      name={gt`New task`}
      title={draft.title}
      description={draft.description}
      canChange={canChange}
      saving={draft.saving}
      onTitle={(title) => change(({ newTask }) => ({ newTask: { ...newTask, title } }))}
      onDescription={(description) =>
        change(({ newTask }) => ({ newTask: { ...newTask, description } }))
      }
      onSave={() => void save()}
      onBack={() => change(() => ({ page: { kind: "list", from: null } }))}
    />
  );
}

export function InitiativeTaskPage({
  threadRef,
  row,
  canChange,
  isChanging,
  onDecide,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly canChange: boolean;
  readonly isChanging: boolean;
  readonly onDecide: (decision: InitiativeTaskDecision) => void;
}) {
  const gt = useGT();
  const { environmentId, threadId: initiativeId } = threadRef;
  const { task, finished } = row;
  const { id, issue } = task;
  const { edits, change, changeEdit } = useInitiativeTaskDrafts(threadRef);
  const edit = edits[id];
  const saving = edit?.saving === true;
  const details = useEnvironmentQuery(
    serverEnvironment.initiativeTaskDetailsLive({ environmentId, input: { initiativeId, id } }),
  );
  const update = useAtomCommand(serverEnvironment.updateInitiativeTask, { reportFailure: false });
  const clicks = useLandedClicks([`description:${details.error ?? ""}`]);
  const workerName = useTaskWorkerNames(environmentId, [row]);
  const openIssueLink = useOpenIssueLink(threadRef);
  const savedDescription = details.data?.description ?? null;
  const title = readTaskField(edit?.title, task.title);
  const description =
    savedDescription === null ? null : readTaskField(edit?.description, savedDescription);

  const dropEdits = (fields: { readonly title: boolean; readonly description: boolean }) =>
    changeEdit(id, (current) => ({
      ...current,
      ...(fields.title ? { title: undefined } : {}),
      ...(fields.description ? { description: undefined } : {}),
    }));
  const titleFinished = title.finished;
  const descriptionFinished = description?.finished === true;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- text that the server's list now shows is no longer a draft, or it would hide a later change back to the text before it
  useEffect(() => {
    if (titleFinished || descriptionFinished) {
      dropEdits({ title: titleFinished, description: descriptionFinished });
    }
  });

  const opened = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- once, as the page opens: text saved on an earlier visit would hide a change made since
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    if (edit === undefined || saving) return;
    changeEdit(id, ({ title, description }) => ({
      title: unsavedTaskField(title),
      description: unsavedTaskField(description),
    }));
  });

  const save = async () => {
    changeEdit(id, (current) => ({ ...current, saving: true }));
    const result = await update({
      environmentId,
      input: {
        initiativeId,
        id,
        ...(title.dirty ? { title: title.text.trim() } : {}),
        ...(description?.dirty ? { description: description.text } : {}),
      },
    });
    if (result._tag === "Failure") {
      changeEdit(id, (current) => ({ ...current, saving: false }));
      void showInitiativeTaskFailure("save", "save-task", initiativeId, result);
      return;
    }
    changeEdit(id, (current) => ({
      title:
        title.dirty && current.title ? savedTaskField(current.title, task.title) : current.title,
      description:
        description?.dirty && current.description && savedDescription !== null
          ? savedTaskField(current.description, savedDescription)
          : current.description,
      saving: false,
    }));
  };

  const titleChanged = title.changed && !saving;
  const descriptionChanged = description?.changed === true && !saving;
  return (
    <LandedClickGuard guarded={clicks.moved}>
      <TaskForm
        name={task.title}
        title={title.text}
        description={description?.text ?? null}
        descriptionLoad={
          description === null ? <NotLoaded query={details} /> : <UpdatesStopped query={details} />
        }
        canChange={canChange}
        saving={saving}
        unchanged={!title.dirty && description?.dirty !== true}
        onTitle={(text) =>
          changeEdit(id, (current) => ({
            ...current,
            title: editTaskField(current.title, task.title, text),
          }))
        }
        onDescription={(text) => {
          if (savedDescription === null) return;
          changeEdit(id, (current) => ({
            ...current,
            description: editTaskField(current.description, savedDescription, text),
          }));
        }}
        onSave={() => void save()}
        onBack={() => change(() => ({ page: { kind: "list", from: id } }))}
        about={
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2 text-xs">
              <TaskStage stage={row.stage} />
              {issue === null ? null : (
                <InlineButton
                  tone="muted"
                  render={
                    <a
                      href={issue.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(event) => openIssueLink(event, issue.url)}
                    />
                  }
                >
                  {issue.key}
                </InlineButton>
              )}
            </div>
            <TaskWorker threadRef={threadRef} row={row} name={workerName(row)} />
          </div>
        }
        actions={
          !finished ? (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={isChanging}
                onClick={() => onDecide({ resolution: "done" })}
              >
                <T>Mark done</T>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={isChanging}
                onClick={() => onDecide({ resolution: "canceled" })}
              >
                <T>Cancel task</T>
              </Button>
            </>
          ) : task.resolution !== null ? (
            <Button
              size="sm"
              variant="outline"
              disabled={isChanging}
              onClick={() => onDecide({ resolution: null })}
            >
              <T>Reopen</T>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={isChanging}
              onClick={() => onDecide({ worker: null })}
            >
              <T>Unlink worker</T>
            </Button>
          )
        }
        // Below the buttons, so it never moves them under the pointer.
        notice={
          titleChanged || descriptionChanged ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-warning-foreground" role="status">
                {titleChanged && descriptionChanged ? (
                  <T>The title and description changed while you were editing them.</T>
                ) : titleChanged ? (
                  <T>The title changed while you were editing it.</T>
                ) : (
                  <T>The description changed while you were editing it.</T>
                )}
              </p>
              <Button
                size="sm"
                variant="outline"
                title={gt`Drops your edits and shows the new text.`}
                onClick={() => dropEdits({ title: titleChanged, description: descriptionChanged })}
              >
                <T context="show the newer text of a file">Reload</T>
              </Button>
            </div>
          ) : null
        }
      />
    </LandedClickGuard>
  );
}
