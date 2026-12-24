import { useAtomValue } from "@effect/atom-react";
import {
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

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
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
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

const projectKey = (project: EnvironmentProject) =>
  scopedProjectKey(scopeProjectRef(project.environmentId, project.id));

export function CreateInitiativeDialog({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [pickedKey, setPickedKey] = useState<string | null>(null);
  const environments = useInitiativeEnvironments();
  const { defaultProjectRef } = useHandleNewThread();
  const projects = useProjects().filter(
    (project) =>
      project.archivedAt == null &&
      environments.some(
        ({ environmentId, canCreate }) => canCreate && environmentId === project.environmentId,
      ),
  );
  const wantedKey = pickedKey ?? (defaultProjectRef && scopedProjectKey(defaultProjectRef));
  const project = projects.find((entry) => projectKey(entry) === wantedKey) ?? projects[0];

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
        {project === undefined ? (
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
                  onValueChange={(key) => setPickedKey(key)}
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
  const [error, setError] = useState<string | null>(null);
  // Kept for retries, so one whose reply was lost opens what it made instead of making another.
  const [id] = useState(newThreadId);
  const [picked, setPicked] = useState<ModelSelection | null>(null);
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
    if (busy) return;
    if (!name.trim()) return setError(gt`Enter a name for the initiative.`);
    if (selection === null) return setError(gt`Set up Claude or Codex on this environment first.`);
    setError(null);
    setBusy(true);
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
      if (!isAtomCommandInterrupted(result)) setError(atomCommandFailureMessage(result, m));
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
          {error === null ? null : (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
        </fieldset>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={busy}>
          {busy ? <T>Creating…</T> : <T>Create initiative</T>}
        </Button>
      </DialogFooter>
    </form>
  );
}
