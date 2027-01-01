import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  createCorrection,
  editTaskField,
  type InitiativeTaskRow,
  readTaskField,
} from "@t3tools/client-runtime/initiative-task-list";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  INITIATIVE_TASK_DESCRIPTION_MAX_CHARS,
  INITIATIVE_TASK_TITLE_MAX_CHARS,
  InitiativeTaskId,
} from "@t3tools/contracts/initiativeTask";
import { T, useGT, useLocale } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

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
import { useOpenBoardIssueLink } from "./boardIssueLinks";
import { TaskStage, TaskWorker, useTaskWorkerNames } from "./InitiativeTaskInfo";
import { NO_NEW_TASK, newTaskText, useInitiativeTaskDrafts } from "./initiativeTaskDrafts";
import { LinearLabels, linearLabelsOf } from "./LinearLabels";
import { NotLoaded, UpdatesStopped } from "./PanelMessage";
import { PlanPageActions, PlanPageInfo, usePlanPage } from "./PlanOnPage";
import { UnsavedLine } from "./PlanTaskInfo";
import { RetrySetupButton, SetupProblem } from "./RetrySetupButton";
import { type InitiativeTaskDecision, showInitiativeTaskFailure } from "./useInitiativeTaskChanges";
import { usePlanActions } from "./usePlanActions";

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
  onBack,
  onCreated,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly canChange: boolean;
  readonly onBack: () => void;
  /** Also called when the save ends after this page has closed. */
  readonly onCreated?: (id: InitiativeTaskId) => void;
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
    change(() => ({ newTask: NO_NEW_TASK, created: id }));
    onCreated?.(id);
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
      onBack={onBack}
    />
  );
}

export function InitiativeTaskPage({
  threadRef,
  row,
  canChange,
  isChanging,
  onDecide,
  onBack,
  onOpenTask,
  hasPanel = true,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly row: InitiativeTaskRow;
  readonly canChange: boolean;
  readonly isChanging: boolean;
  readonly onDecide: (decision: InitiativeTaskDecision) => void;
  readonly onBack: () => void;
  /** Opens another task instead. */
  readonly onOpenTask: (id: InitiativeTaskId) => void;
  /** Whether the coordinator's right panel is on screen, to open links in. */
  readonly hasPanel?: boolean;
}) {
  const gt = useGT();
  const { environmentId, threadId: initiativeId } = threadRef;
  const { task, finished, doneBy, needsMarkDone } = row;
  const { id, issue } = task;
  const { edits, changeEdit } = useInitiativeTaskDrafts(threadRef);
  const edit = edits.get(id);
  const saving = edit?.saving === true;
  const details = useEnvironmentQuery(
    serverEnvironment.initiativeTaskDetailsLive({ environmentId, input: { initiativeId, id } }),
  );
  const update = useAtomCommand(serverEnvironment.updateInitiativeTask, { reportFailure: false });
  const planPage = usePlanPage(threadRef, row);
  const { approvable } = usePlanActions(threadRef);
  const clicks = useLandedClicks([
    `description:${details.error ?? ""}`,
    `linear:${linearLabelsOf(task)}`,
    `setup:${JSON.stringify(row.failedSetup)}`,
    `commits:${task.plan?.commitsLeftOut}`,
    `plan:${planPage.layout}`,
  ]);
  // The server's, so that the user's own typing doesn't count. Nobody has read a version yet that
  // appeared a moment ago.
  const versionClicks = useLandedClicks([
    JSON.stringify([
      task.title,
      task.plan?.fingerprint,
      details.data?.description,
      details.data?.fingerprint,
    ]),
  ]);
  const workerName = useTaskWorkerNames(environmentId, [row]);
  const openInPanel = useOpenIssueLink(threadRef);
  const openOnPage = useOpenBoardIssueLink(threadRef);
  const openIssueLink = hasPanel ? openInPanel : openOnPage;
  const serverTitle = { text: task.title, updatedAt: task.updatedAt };
  const serverDescription = details.data && {
    text: details.data.description,
    updatedAt: details.data.updatedAt ?? task.updatedAt,
  };
  const title = readTaskField(edit?.title, serverTitle);
  const description = serverDescription && readTaskField(edit?.description, serverDescription);

  const dropDrafts = (fields: { readonly title: boolean; readonly description: boolean }) =>
    changeEdit(id, (current) => ({
      ...current,
      ...(fields.title ? { title: { ...current.title, draft: undefined } } : {}),
      ...(fields.description ? { description: { ...current.description, draft: undefined } } : {}),
    }));
  const titleSettled = edit?.title?.draft !== undefined && !title.dirty;
  const descriptionSettled = edit?.description?.draft !== undefined && description?.dirty === false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- text that the server's list now shows is no longer a draft, or a later change by someone else would bring it back as unsaved
  useEffect(() => {
    if (titleSettled || descriptionSettled) {
      dropDrafts({ title: titleSettled, description: descriptionSettled });
    }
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
    const saved = result.value;
    changeEdit(id, (current) => ({
      ...current,
      ...(title.dirty
        ? { title: { saved: { text: saved.title, updatedAt: saved.updatedAt } } }
        : {}),
      ...(description?.dirty
        ? { description: { saved: { text: description.text, updatedAt: saved.updatedAt } } }
        : {}),
      saving: false,
    }));
  };

  const hasUnsavedText = title.dirty || description?.dirty === true;
  // The title comes from the list and the description from the details, and either can be newer.
  const showsServerText =
    title.text === task.title &&
    description !== null &&
    description.text === details.data?.description;
  const { version, unsaved } = approvable(task, {
    fingerprint: (showsServerText ? details.data?.fingerprint : null) ?? null,
  });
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
        unchanged={!hasUnsavedText}
        onTitle={(text) =>
          changeEdit(id, (current) => ({
            ...current,
            title: editTaskField(current.title, serverTitle, text),
          }))
        }
        onDescription={(text) => {
          if (serverDescription === null) return;
          changeEdit(id, (current) => ({
            ...current,
            description: editTaskField(current.description, serverDescription, text),
          }));
        }}
        onSave={() => void save()}
        onBack={onBack}
        about={
          <div className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-x-2 text-xs">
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
              <LinearLabels task={task} />
            </div>
            <TaskWorker
              threadRef={threadRef}
              row={row}
              name={workerName(row)}
              hasPanel={hasPanel}
            />
            <div className="text-xs">
              <SetupProblem failedSetup={row.failedSetup} />
            </div>
            {canChange && row.failedSetup !== null && task.worker !== null ? (
              <div>
                <RetrySetupButton
                  workerRef={scopeThreadRef(environmentId, task.worker.threadId)}
                  runId={row.failedSetup.runId}
                  title={task.title}
                />
              </div>
            ) : null}
            <PlanPageInfo threadRef={threadRef} row={row} page={planPage} onOpenTask={onOpenTask} />
          </div>
        }
        actions={
          !finished ? (
            <>
              <LandedClickGuard guarded={versionClicks.moved} className="contents">
                <PlanPageActions
                  threadRef={threadRef}
                  row={row}
                  page={planPage}
                  version={version}
                />
              </LandedClickGuard>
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
          ) : (
            <>
              {needsMarkDone ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isChanging}
                  onClick={() => onDecide({ resolution: "done" })}
                >
                  <T>Mark done</T>
                </Button>
              ) : null}
              {doneBy === null ? (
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
              )}
            </>
          )
        }
        // Below the buttons, so it never moves them under the pointer.
        notice={
          <>
            {!canChange || !planPage.needsSavedText ? null : hasUnsavedText ? (
              <p className="text-xs text-muted-foreground">
                <T>Save your changes first, then you can approve the task.</T>
              </p>
            ) : unsaved === "new-task" ? (
              <div className="text-xs">
                <UnsavedLine place={unsaved} />
              </div>
            ) : null}
            {titleChanged || descriptionChanged ? (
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
                  onClick={() =>
                    dropDrafts({ title: titleChanged, description: descriptionChanged })
                  }
                >
                  <T context="show the newer text of a file">Reload</T>
                </Button>
              </div>
            ) : null}
          </>
        }
      />
    </LandedClickGuard>
  );
}
