import { useAtomValue } from "@effect/atom-react";
import {
  allRunTicks,
  initiativeRunWarnings,
  type InitiativeRunWarning,
  type RunTicks,
  runTaskChoices,
  runToContinue,
} from "@t3tools/client-runtime/initiative-run";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { INITIATIVE_GOAL_MAX_CHARS, type Initiative } from "@t3tools/contracts/initiative";
import { InitiativeRunId, type InitiativeRunStatus } from "@t3tools/contracts/initiativeRun";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { pickModelSelection } from "@t3tools/shared/model";
import { msg, T, useGT, useMessages } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { useId, useState } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { randomUUID } from "~/lib/utils";
import { getTextGenerationModelOptionsByInstance } from "~/modelSelection";
import { useThreadShell } from "~/state/entities";
import { useSupervisedRunsSupported } from "~/state/initiativeRuns";
import { initiativeQueueAtom, initiativeTasksAtom } from "~/state/initiativeTasks";
import { providersIgnoringCheckedAtAtom } from "~/state/server";
import { textDirection } from "~/textDirection";
import { useTextGenerationTargets } from "~/textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { toDateTimeLocalValue } from "@t3tools/client-runtime/scheduled-task-time-zone";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { ContinueQueueButton } from "./ContinueQueueButton";
import { PlanFacts, UnsavedLine } from "./PlanTaskInfo";
import { usePlanActions } from "./usePlanActions";
import { useRunActions } from "./useRunActions";

const WARNINGS: Record<InitiativeRunWarning, string> = {
  paused: msg("The initiative is paused. Nothing happens until you resume it."),
  "queue-stopped": msg("The queue stopped, so no approved task starts until you continue it."),
  "no-workers": msg("The worker limit is 0, so no approved task starts."),
  "asks-permission": msg(
    "The coordinator doesn't have full access. It stops whenever it needs a permission, and T3 Code never gives one for you.",
  ),
  "no-auto-resume": msg(
    "Automatic resume is off. A thread that reaches a usage limit waits for you.",
  ),
  rework: msg(
    "Answers you changed still wait for rework. New tasks wait until you have decided about it.",
  ),
};

/** Null for no end time. */
function readEndTime(value: string): Date | "invalid" | "passed" | null {
  if (value === "") return null;
  const end = new Date(value);
  // A time that the clock change skips comes back as another one.
  if (Number.isNaN(end.getTime()) || toDateTimeLocalValue(end) !== value) return "invalid";
  return end.getTime() <= Date.now() ? "passed" : end;
}

/** What the user settles before an initiative goes on without them. */
export function StartRunForm({
  threadRef,
  initiative,
  status,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
  readonly status: InitiativeRunStatus;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const id = useId();
  const { environmentId } = threadRef;
  const key = threadKey(threadRef);
  const earlier = runToContinue(status);
  // Kept while the form is open, so a second try after a lost reply can't start a second run.
  const [runId] = useState(() => earlier?.id ?? InitiativeRunId.make(randomUUID()));
  const [continues] = useState(() => earlier?.ended?.at);
  const [goal, setGoal] = useState(earlier?.goal ?? initiative.goal);
  const [endsAt, setEndsAt] = useState(() =>
    earlier?.endsAt != null && Date.parse(earlier.endsAt) > Date.now()
      ? toDateTimeLocalValue(new Date(earlier.endsAt))
      : "",
  );
  const canSupervise = useSupervisedRunsSupported(environmentId);
  const [isSupervised, setIsSupervised] = useState(earlier?.supervised ?? false);
  const [isChecked, setIsChecked] = useState(status.goalCheck.enabled);
  const [pickedModel, setPickedModel] = useState<ModelSelection | null>(
    status.goalCheck.modelSelection,
  );
  const [ticks, setTicks] = useState<RunTicks | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const actions = useRunActions(threadRef);
  const plan = usePlanActions(threadRef);
  const tasks = useAtomValue(initiativeTasksAtom(key));
  const queue = useAtomValue(initiativeQueueAtom(key));
  const coordinator = useThreadShell(threadRef);
  const settings = useEnvironmentSettings(environmentId);
  if (ticks === null && tasks !== null) setTicks(allRunTicks(tasks));

  const model = pickedModel ?? settings.textGenerationModelSelection;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const targets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: providers.filter((provider) => provider.supportsTextGeneration !== false),
    projectId: initiative.projectId,
    selections: [model],
  });
  const hasModel = targets.entries.some(
    (entry) => entry.instanceId === model.instanceId && entry.enabled && entry.isAvailable,
  );

  const titles = new Map((tasks ?? []).map((task) => [task.id, task.title]));
  const choices = runTaskChoices(tasks ?? [], ticks ?? new Map()).map(({ task, choice }) => {
    const { version, unsaved } = plan.approvable(task);
    return { task, choice, version, unsaved, isTicked: choice === "ticked" && version !== null };
  });
  const warnings = initiativeRunWarnings({
    initiative,
    queue,
    runtimeMode: coordinator?.runtimeMode ?? null,
    autoResume: settings.autoResumeLimitedThreads,
    awaitingRework: status.awaitingRework,
  });

  const tick = (taskId: InitiativeTaskId, fingerprint: string | null) => {
    const next = new Map(ticks);
    if (fingerprint === null) next.delete(taskId);
    else next.set(taskId, fingerprint);
    setTicks(next);
  };

  const submit = async () => {
    if (isBusy || tasks === null) return;
    if (goal.trim() === "") return setError(gt`Enter a goal.`);
    const end = readEndTime(endsAt);
    if (end === "invalid") return setError(gt`Pick an end time that exists.`);
    if (end === "passed") return setError(gt`The end time has passed.`);
    if (isChecked && !hasModel) return setError(gt`Choose a model for the check.`);
    setError(null);
    setIsBusy(true);
    const problem = await actions.start({
      runId,
      ...(continues === undefined ? {} : { continues }),
      goal: goal.trim(),
      ...(canSupervise ? { supervised: isSupervised } : {}),
      endsAt: end === null ? null : end.toISOString(),
      goalCheck: { enabled: isChecked, modelSelection: isChecked ? model : null },
      approve: choices.flatMap(({ isTicked, version }) =>
        isTicked && version !== null ? [version] : [],
      ),
      leave: choices.flatMap(({ isTicked, task }) => (isTicked ? [] : [task.id])),
    });
    setIsBusy(false);
    if (problem === null) onClose();
    else setError(problem);
  };

  return (
    <Dialog
      open
      // A stray click outside would discard what was typed.
      disablePointerDismissal
      onOpenChange={(open) => {
        if (!open && !isBusy) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle>
            <T>Turn on autonomous mode</T>
          </DialogTitle>
          <DialogDescription>
            {canSupervise && isSupervised ? (
              <T>
                The initiative works toward the goal and asks you its questions. It writes down what
                it decides without asking. Its pull requests stay drafts until you have gone through
                those decisions at the end.
              </T>
            ) : (
              <T>
                The initiative works toward the goal without you. It decides for you and writes down
                each important decision. Its pull requests stay drafts until you have gone through
                the decisions at the end.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-goal`}>
                <T>Goal</T>
              </Label>
              <Textarea
                id={`${id}-goal`}
                value={goal}
                rows={4}
                maxLength={INITIATIVE_GOAL_MAX_CHARS}
                dir={textDirection(goal)}
                disabled={isBusy}
                onChange={(event) => setGoal(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                <T>T3 Code approves only tasks that belong to this goal. Others wait for you.</T>
              </p>
            </div>
            {canSupervise ? (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <Label htmlFor={`${id}-supervised`} className="flex-1">
                    <T>Ask me when a question comes up</T>
                  </Label>
                  <Switch
                    id={`${id}-supervised`}
                    size="sm"
                    checked={isSupervised}
                    disabled={isBusy}
                    onCheckedChange={setIsSupervised}
                  />
                </div>
                <p className="text-xs text-muted-foreground">
                  <T>
                    T3 Code never answers for you. Work that needs your answer waits for it, and the
                    rest goes on.
                  </T>
                </p>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-end`} className="w-full">
                <T>End time (optional)</T>
              </Label>
              <Input
                type="datetime-local"
                id={`${id}-end`}
                nativeInput
                className="w-56"
                value={endsAt}
                disabled={isBusy}
                onChange={(event) => setEndsAt(event.target.value)}
              />
              <p className="text-xs text-muted-foreground">
                <T>No new task starts after it. Workers that are running finish.</T>
              </p>
            </div>
            <div className="space-y-1.5">
              <div className="flex items-center gap-2">
                <Label htmlFor={`${id}-check`} className="flex-1">
                  <T>Check each task with a second model</T>
                </Label>
                <Switch
                  id={`${id}-check`}
                  size="sm"
                  checked={isChecked}
                  disabled={isBusy}
                  onCheckedChange={setIsChecked}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  It also has to agree that a task belongs to the goal before T3 Code approves it.
                </T>
              </p>
              {isChecked ? (
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={model.instanceId}
                  model={model.model}
                  lockedProvider={null}
                  instanceEntries={targets.entries}
                  modelOptionsByInstance={getTextGenerationModelOptionsByInstance(
                    settings,
                    targets.providers,
                    model.instanceId,
                    model.model,
                  )}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onInstanceModelChange={(instanceId, slug) =>
                    setPickedModel(pickModelSelection(model, instanceId, slug))
                  }
                />
              ) : null}
            </div>
            {tasks === null ? (
              <Spinner size="sm" />
            ) : choices.length === 0 ? null : (
              <fieldset className="space-y-1.5" disabled={isBusy}>
                <legend className="text-sm font-medium">
                  <T>Tasks waiting for your approval</T>
                </legend>
                <p className="text-xs text-muted-foreground">
                  <T>Ticked tasks are approved now. The others go on waiting for you.</T>
                </p>
                <ul className="space-y-2">
                  {choices.map(({ task, choice, version, unsaved, isTicked }) => (
                    <li key={task.id} className="flex items-start gap-2">
                      <Checkbox
                        className="mt-0.5"
                        aria-label={gt`Approve: ${{ title: task.title }}`}
                        checked={isTicked}
                        disabled={isBusy || version === null}
                        onCheckedChange={(checked) =>
                          tick(task.id, checked ? (version?.fingerprint ?? null) : null)
                        }
                      />
                      <div className="min-w-0 flex-1 text-xs text-secondary-label">
                        <p
                          className="text-sm font-medium text-foreground wrap-anywhere"
                          dir={textDirection(task.title)}
                        >
                          {task.title}
                        </p>
                        {choice === "changed" ? (
                          <p className="text-warning-foreground" role="status">
                            <T>
                              It changed since you opened this form. Tick it again to approve it.
                            </T>
                          </p>
                        ) : null}
                        {unsaved === null ? null : <UnsavedLine place={unsaved} />}
                        {task.plan === undefined ? null : (
                          <PlanFacts
                            threadRef={threadRef}
                            id={task.id}
                            plan={task.plan}
                            titles={titles}
                            overlaps={[]}
                            all={false}
                            onOpen={undefined}
                          />
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )}
            {warnings.length === 0 ? null : (
              <Alert role="status" variant="warning" size="compact" controlAlignment="first-line">
                <CircleAlertIcon />
                <AlertDescription>
                  <ul className="space-y-1">
                    {warnings.map((warning) => (
                      <li key={warning}>
                        {m(WARNINGS[warning])}
                        {warning === "queue-stopped" && queue?.stopped != null ? (
                          <>
                            {" "}
                            <ContinueQueueButton
                              threadRef={threadRef}
                              stoppedAt={queue.stopped.at}
                            />
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            {error === null ? null : (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={isBusy} />}>
            <T>Cancel</T>
          </DialogClose>
          <Button
            disabled={isBusy || tasks === null || !actions.canStart}
            onClick={() => void submit()}
          >
            <T>Turn on</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
