import { useAtomValue } from "@effect/atom-react";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  describeInitiativeFailure,
  isLostReply,
  mayHaveTakenEffect,
} from "@t3tools/client-runtime/initiative-failure";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@t3tools/contracts/projectClone";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { APP_VERSION } from "~/branding";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { newThreadId, randomUUID } from "~/lib/utils";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { providerInstanceEntriesFor } from "~/providerInstances";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjects, waitForThreadShell } from "~/state/entities";
import { useEnvironmentLabel } from "~/state/environments";
import { useInitiativeEnvironments } from "~/state/initiatives";
import { useManagedPolicy } from "~/state/managedPolicy";
import { useProjectClone } from "~/state/projectClones";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { sourceControlEnvironment } from "~/state/sourceControl";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { CopyDetailsButton } from "./CopyDetailsButton";

const projectKey = (project: EnvironmentProject) =>
  scopedProjectKey(scopeProjectRef(project.environmentId, project.id));

export function CreateInitiativeDialog({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<EnvironmentProject | null>(null);
  const environments = useInitiativeEnvironments();
  const { defaultProjectRef } = useHandleNewThread();
  const allProjects = useProjects();
  const projects = allProjects.filter(
    (project) =>
      project.archivedAt == null &&
      environments.some(
        ({ environmentId, canCreate }) => canCreate && environmentId === project.environmentId,
      ),
  );
  const defaultKey = defaultProjectRef && scopedProjectKey(defaultProjectRef);
  const first = projects.find((entry) => projectKey(entry) === defaultKey) ?? projects[0];
  // Stays picked while its environment is disconnected, so the draft is not moved to another one.
  if (picked === null && first !== undefined) setPicked(first);
  const pickedKey = picked && projectKey(picked);
  const project = allProjects.find((entry) => projectKey(entry) === pickedKey) ?? picked;
  const listed = projects.some((entry) => projectKey(entry) === pickedKey);

  return (
    <Dialog
      open
      // A stray click outside would discard what was typed.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>New initiative</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Its coordinator chat opens next. It starts when you send the first message, and hands
              the work to other threads.
            </T>
          </DialogDescription>
        </DialogHeader>
        {project === null ? (
          <>
            <DialogPanel>
              <p className="text-sm text-muted-foreground">
                <T>Add a project first. An initiative belongs to one.</T>
              </p>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>
                <T>Close</T>
              </DialogClose>
            </DialogFooter>
          </>
        ) : (
          <CreateInitiativeForm
            project={project}
            busy={busy}
            onBusyChange={setBusy}
            onClose={onClose}
            projectField={
              <div className="space-y-1.5">
                <Label htmlFor="initiative-project">
                  <T>Project</T>
                </Label>
                <Select
                  value={projectKey(project)}
                  disabled={busy}
                  onValueChange={(key, { reason }) => {
                    // When the picked project leaves the list, the select falls back to the
                    // project it opened with. Only the user changes the project.
                    if (!listed && reason !== "item-press") return;
                    const entry = projects.find((other) => projectKey(other) === key);
                    if (entry !== undefined) setPicked(entry);
                  }}
                >
                  <SelectTrigger id="initiative-project" aria-label={gt`Project`}>
                    <SelectValue dir={textDirection(project.title)}>{project.title}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {projects.map((entry) => (
                      <SelectItem
                        key={projectKey(entry)}
                        value={projectKey(entry)}
                        label={entry.title}
                      >
                        <span className="block truncate" dir={textDirection(entry.title)}>
                          {entry.title}
                        </span>
                        {projects.some(
                          (other) => other !== entry && other.title === entry.title,
                        ) ? (
                          <ProjectOrigin project={entry} />
                        ) : null}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            }
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function ProjectOrigin({ project }: { readonly project: EnvironmentProject }) {
  const environment = useEnvironmentLabel(project.environmentId);
  return (
    <span dir="ltr" className="block max-w-72 truncate text-xs text-muted-foreground">
      {[environment, project.workspaceRoot].filter(Boolean).join(" · ")}
    </span>
  );
}

/** Why the project's repo is not there yet, with a way to clone it again. */
function CloneNotice({
  project,
  clone,
}: {
  readonly project: EnvironmentProject;
  readonly clone: ProjectCloneSnapshot;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = project;
  const key = projectKey(project);
  const [retry, setRetry] = useState<{
    readonly key: string;
    readonly pending: boolean;
    readonly error: string | null;
  } | null>(null);
  const retryClone = useAtomCommand(sourceControlEnvironment.retryProjectClone, {
    reportFailure: false,
  });
  const canRetry = useAtomValue(
    sourceControlEnvironment.retryProjectClone.permissionAtom(environmentId),
  );
  if (clone.phase === "running") {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        <T>This project's repo is still cloning. You can create the initiative when it finishes.</T>
      </p>
    );
  }
  // Another project may have been picked since.
  const shown = retry?.key === key ? retry : null;
  const runRetry = async () => {
    setRetry({ key, pending: true, error: null });
    const result = await retryClone({ environmentId, input: { projectId: project.id } });
    const error =
      result._tag === "Success"
        ? result.value.applied
          ? null
          : gt`There is no failed clone to retry for this project.`
        : isLostReply(result.cause)
          ? gt`The connection was lost. Retry the clone after reconnecting.`
          : atomCommandFailureMessage(result, m);
    setRetry((current) => (current?.key === key ? { key, pending: false, error } : current));
  };
  return (
    <div className="flex flex-col items-start gap-2 text-sm">
      <div className="max-w-full space-y-1 wrap-break-word text-destructive" role="alert">
        <p>
          {clone.phase === "cancelled" ? (
            <T>This project's repo wasn't cloned because the clone was cancelled.</T>
          ) : (
            <T>This project's repo wasn't cloned.</T>
          )}
        </p>
        {clone.error === null ? null : <p className="whitespace-pre-line">{clone.error}</p>}
        {shown?.error == null ? null : <p>{shown.error}</p>}
      </div>
      <Button
        size="xs"
        variant="outline"
        disabled={shown?.pending === true || !canRetry}
        onClick={() => void runRetry()}
      >
        <T>Retry clone</T>
      </Button>
    </div>
  );
}

function CreateInitiativeForm({
  project,
  projectField,
  busy,
  onBusyChange: setBusy,
  onClose,
}: {
  readonly project: EnvironmentProject;
  readonly projectField: React.ReactNode;
  readonly busy: boolean;
  readonly onBusyChange: (busy: boolean) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId } = project;
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [failure, setFailure] = useState<{
    readonly environmentId: EnvironmentId;
    readonly message: string;
    readonly report: string | null;
  } | null>(null);
  const setError = (error: { readonly message: string; readonly report: string | null }) =>
    setFailure({ environmentId, ...error });
  const error = failure?.environmentId === environmentId ? failure : null;
  // One per environment tried. Trying again there sends the same ID, which opens what an attempt
  // made; another environment can't know about it and would make a second one.
  const [attempts, setAttempts] = useState<
    ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly id: ThreadId;
      /** Where the initiative may exist, or `null` when every attempt was refused. */
      readonly projectTitle: string | null;
    }>
  >([]);
  const others = attempts.filter((attempt) => attempt.environmentId !== environmentId);
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const clone = useProjectClone(scopeProjectRef(environmentId, project.id));
  const pendingClone = clone === null || clone.phase === "done" ? null : clone;
  const settings = useEnvironmentSettings(environmentId);
  const managedPolicy = useManagedPolicy(environmentId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId)).filter(
    ({ driver }) => driver === "codex" || driver === "claudeAgent",
  );
  const create = useAtomCommand(serverEnvironment.createInitiative, { reportFailure: false });

  const instanceEntries = providerInstanceEntriesFor(providers, settings, project.id);
  const selection =
    picked !== null &&
    instanceEntries.some((entry) => entry.instanceId === picked.instanceId && entry.enabled)
      ? picked
      : scheduledTaskDefaultModel({ settings, providers, managedPolicy }, project);

  const submit = async () => {
    if (busy || pendingClone !== null) return;
    if (!name.trim()) {
      return setError({ message: gt`Enter a name for the initiative.`, report: null });
    }
    if (selection === null) {
      return setError({
        message: gt`Set up Claude or Codex on this environment first.`,
        report: null,
      });
    }
    setFailure(null);
    setBusy(true);
    const earlier = attempts.find((attempt) => attempt.environmentId === environmentId);
    const id = earlier?.id ?? newThreadId();
    const result = await create({
      environmentId,
      input: {
        id,
        commandId: CommandId.make(randomUUID()),
        projectId: project.id,
        name: name.trim(),
        goal: goal.trim(),
        modelSelection: selection,
      },
    });
    if (result._tag === "Failure") {
      setBusy(false);
      setError(
        describeInitiativeFailure(
          {
            action: "create",
            initiativeId: id,
            cause: result.cause,
            appVersion: APP_VERSION,
            time: new Date().toISOString(),
          },
          m,
        ),
      );
      const projectTitle =
        earlier?.projectTitle ?? (mayHaveTakenEffect(result.cause) ? project.title : null);
      setAttempts([...others, { environmentId, id, projectTitle }]);
      return;
    }
    const threadRef = scopeThreadRef(environmentId, id);
    useRightPanelStore.getState().open(threadRef, "initiative");
    await waitForThreadShell(threadRef);
    onClose();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <DialogPanel>
        <fieldset disabled={busy} className="min-w-0 space-y-5">
          {projectField}
          {pendingClone === null ? null : <CloneNotice project={project} clone={pendingClone} />}
          <div className="space-y-1.5">
            <Label htmlFor="initiative-name">
              <T context="name of an initiative">Name</T>
            </Label>
            <Input
              id="initiative-name"
              autoFocus
              dir={textDirection(name)}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="initiative-goal">
              <T context="what an initiative should achieve">Goal</T>
            </Label>
            <Textarea
              id="initiative-goal"
              placeholder={gt`What should be true when this is done?`}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
            />
          </div>
          <div className="flex flex-col items-start gap-1.5">
            <Label>
              <T>Model</T>
            </Label>
            {selection === null ? (
              <p className="text-sm text-muted-foreground">
                <T>Set up Claude or Codex on this environment first.</T>
              </p>
            ) : (
              <ProviderModelPicker
                environmentId={environmentId}
                disabled={busy}
                activeInstanceId={selection.instanceId}
                model={selection.model}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={getCustomModelOptionsByInstance(
                  settings,
                  providers,
                  selection.instanceId,
                  selection.model,
                  { keepHiddenSelection: true },
                )}
                isComposerOwned={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onInstanceModelChange={(instanceId, model) =>
                  setPicked(createModelSelection(instanceId, model))
                }
              />
            )}
          </div>
          {others.map(({ environmentId, projectTitle }) =>
            projectTitle === null ? null : (
              <p key={environmentId} className="text-sm text-warning-foreground" role="status">
                {gt`This initiative may already exist in ${{ projectTitle }} on another environment. To open that one, choose that project again and select Create initiative. Creating it here may leave you with both.`}
              </p>
            ),
          )}
          {error === null ? null : (
            <div className="flex flex-col items-start gap-2">
              <p className="text-sm text-destructive" role="alert">
                {error.message}
              </p>
              {error.report === null ? null : <CopyDetailsButton report={error.report} />}
            </div>
          )}
        </fieldset>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={busy || pendingClone !== null}>
          {busy ? <T>Creating…</T> : <T>Create initiative</T>}
        </Button>
      </DialogFooter>
    </form>
  );
}
