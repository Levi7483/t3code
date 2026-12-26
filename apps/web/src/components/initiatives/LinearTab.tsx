import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import type { InitiativeLinearProject } from "@t3tools/contracts/initiativeLinear";
import type { InitiativeTaskLinearMark } from "@t3tools/contracts/initiativeTask";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { CircleAlertIcon, ExternalLinkIcon, LinkIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { RelativeTime } from "../RelativeTime";
import { Alert, AlertDescription } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { Label } from "../ui/label";
import { RefreshIcon } from "../ui/refresh-icon";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { LinearProjectPicker, LinearSettingsButton } from "./LinearProjectPicker";
import { LinearSuggestions } from "./LinearSuggestions";
import { isLinearKeyProblem, linearFailureText, useLinearActions } from "./useLinearActions";

const MARK_LABELS: Record<InitiativeTaskLinearMark, string> = {
  archived: msg("Archived in Linear"),
  deleted: msg("Deleted in Linear"),
  moved: msg("No longer in this project"),
  "not-visible": msg("Deleted in Linear, or hidden from this key"),
};

type Actions = ReturnType<typeof useLinearActions>;

/** The initiative's Linear project, and whether its agents may change Linear. */
export function LinearTab({
  threadRef,
  initiative,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly initiative: Initiative;
}) {
  const m = useMessages();
  const { environmentId, threadId } = threadRef;
  const archived = initiative.status === "archived";
  const actions = useLinearActions(threadRef);
  const [picker, setPicker] = useState<{
    readonly project: Pick<InitiativeLinearProject, "id" | "name" | "linkId"> | null;
  } | null>(null);
  const status = useEnvironmentQuery(
    serverEnvironment.initiativeLinearLive({ environmentId, input: { initiativeId: threadId } }),
    m,
  );
  const canOperate = useAtomValue(
    serverEnvironment.linkInitiativeLinearProject.permissionAtom(environmentId),
  );
  const refreshOnOpen = useAtomCommand(serverEnvironment.refreshInitiativeLinearProject, {
    reportFailure: false,
  });
  const linkId = status.data?.project?.linkId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening the tab asks the server to read Linear again; the server skips it when the last read is recent
  useEffect(() => {
    if (linkId === undefined || archived || !canOperate) return;
    void refreshOnOpen({ environmentId, input: { initiativeId: threadId, trigger: "open" } });
  }, [environmentId, threadId, linkId, archived, canOperate, refreshOnOpen]);

  if (status.data === null) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
        {status.error ?? <Spinner size="sm" />}
      </div>
    );
  }
  const { project, agentWritesAllowed } = status.data;
  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-3">
      {project === null ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">
            <T>
              Link a Linear project to turn its open issues into this initiative's tasks and keep
              them up to date.
            </T>
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={archived || !canOperate}
            onClick={() => setPicker({ project: null })}
          >
            <LinkIcon />
            <T>Link a project</T>
          </Button>
        </div>
      ) : (
        <LinkedProject
          threadRef={threadRef}
          project={project}
          archived={archived}
          canOperate={canOperate}
          actions={actions}
          onChooseAccount={() => setPicker({ project })}
        />
      )}
      <LinearSuggestions threadRef={threadRef} archived={archived} />
      <AgentWrites threadRef={threadRef} allowed={agentWritesAllowed} actions={actions} />
      {picker === null ? null : (
        <LinearProjectPicker
          threadRef={threadRef}
          project={picker.project}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}

function LinkedProject({
  threadRef,
  project,
  archived,
  canOperate,
  actions,
  onChooseAccount,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly project: InitiativeLinearProject;
  readonly archived: boolean;
  readonly canOperate: boolean;
  readonly actions: Actions;
  readonly onChooseAccount: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const { name, url, issueCount, notAdded, lastReadAt, failure } = project;
  const disabled = !canOperate || actions.busy !== null;
  const refreshing = project.refreshing || actions.busy === "refresh";
  const triesAgain =
    failure !== null &&
    (failure.kind === "unavailable" || failure.kind === "unexpected" || failure.kind === null);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <h3 className="min-w-0 truncate text-sm font-medium" dir={textDirection(name)}>
            {name}
          </h3>
          <span className="shrink-0 text-xs">
            <InlineButton render={<a href={url} target="_blank" rel="noreferrer noopener" />}>
              <T>Open in Linear</T>
              <ExternalLinkIcon aria-hidden className="size-3" />
            </InlineButton>
          </span>
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          {gt`${plural(
            { issueCount },
            {
              one: part`${{ issueCount }} issue`,
              other: part`${{ issueCount }} issues`,
            },
          )}`}
          {" · "}
          <T>
            Updated{" "}
            <Var>
              <RelativeTime timestamp={lastReadAt} />
            </Var>
          </T>
        </p>
        {notAdded === 0 ? null : (
          <p className="text-xs text-muted-foreground">
            {gt`${plural(
              { notAdded },
              {
                one: part`${{ notAdded }} issue wasn't added because an initiative holds 500 tasks.`,
                other: part`${{ notAdded }} issues weren't added because an initiative holds 500 tasks.`,
              },
            )}`}
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          size="xs"
          variant="outline"
          disabled={disabled || archived || refreshing}
          onClick={() => void actions.refresh()}
        >
          <RefreshIcon refreshing={refreshing} />
          <T>Refresh</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={disabled}
          onClick={() => void actions.confirmAndUnlink(project)}
        >
          <T>Unlink</T>
        </Button>
      </div>
      {archived ? (
        <p className="text-sm text-muted-foreground">
          <T>This initiative is archived, so it isn't refreshed.</T>
        </p>
      ) : null}
      {failure === null || (archived && triesAgain) ? null : (
        <Alert variant="warning" size="compact" controlAlignment="first-line">
          <CircleAlertIcon />
          <AlertDescription>
            <p role="status">{linearFailureText(failure, { linked: true, timestampFormat }, m)}</p>
            {isLinearKeyProblem(failure.kind) ? (
              <div>
                <LinearSettingsButton environmentId={environmentId} />
              </div>
            ) : failure.kind === "account-missing" ? (
              <div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={disabled || archived}
                  onClick={onChooseAccount}
                >
                  <T>Choose account</T>
                </Button>
              </div>
            ) : null}
          </AlertDescription>
        </Alert>
      )}
      {project.flaggedCount === 0 ? null : (
        <FlaggedTasks
          project={project}
          disabled={disabled || archived}
          onUseText={actions.useText}
        />
      )}
    </div>
  );
}

function FlaggedTasks({
  project: { flagged, flaggedCount },
  disabled,
  onUseText,
}: {
  readonly project: InitiativeLinearProject;
  readonly disabled: boolean;
  readonly onUseText: Actions["useText"];
}) {
  const gt = useGT();
  const m = useMessages();
  const headingId = useId();
  const more = flaggedCount - flagged.length;
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-1">
      <h4 id={headingId} className="text-xs font-medium text-secondary-label">
        <T>Tasks to check</T>
      </h4>
      <ul className="divide-y divide-border/60">
        {flagged.map((task) => {
          const { taskId, key, title, differs, mark } = task;
          const titleId = `${headingId}-${taskId}`;
          return (
            <li key={taskId} className="flex min-w-0 items-center gap-2 py-2">
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span id={titleId} className="flex min-w-0 gap-2 text-sm">
                  <span className="shrink-0 text-muted-foreground tabular-nums">{key}</span>
                  <span className="min-w-0 truncate" dir={textDirection(title)}>
                    {title}
                  </span>
                </span>
                {differs ? (
                  <span className="text-xs text-muted-foreground">
                    <T>Different text than Linear</T>
                  </span>
                ) : null}
                {mark === null ? null : (
                  <span className="text-xs text-muted-foreground">{m(MARK_LABELS[mark])}</span>
                )}
              </div>
              {differs ? (
                <Button
                  size="xs"
                  variant="outline"
                  className="shrink-0"
                  disabled={disabled}
                  aria-describedby={titleId}
                  onClick={() => void onUseText(task)}
                >
                  <T>Use Linear's text</T>
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {more === 0 ? null : (
        <p className="text-xs text-muted-foreground">{gt`And ${{ more }} more`}</p>
      )}
    </section>
  );
}

function AgentWrites({
  threadRef,
  allowed,
  actions,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly allowed: boolean;
  readonly actions: Actions;
}) {
  const id = useId();
  const canChange = useAtomValue(
    serverEnvironment.setInitiativeLinearAgentWrites.permissionAtom(threadRef.environmentId),
  );
  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-4">
      <div className="flex items-center justify-between gap-3">
        <Label htmlFor={id}>
          <T>Let agents change Linear</T>
        </Label>
        <Switch
          id={id}
          aria-describedby={`${id}-text`}
          checked={allowed}
          disabled={!canChange || actions.busy !== null}
          onCheckedChange={(next) => void actions.setAgentWrites(next)}
        />
      </div>
      <div id={`${id}-text`} className="space-y-2 text-xs text-muted-foreground">
        <p>
          {allowed ? (
            <T>
              On: this initiative's agents can create, change and comment on Linear issues through
              T3's own tools.
            </T>
          ) : (
            <T>
              Off: T3's own tools can't create, change or comment on Linear issues for this
              initiative's agents, or for other agents and automations in this repo while a project
              is linked. Your own clicks still work.
            </T>
          )}
        </p>
        <p>
          <T>
            T3 can't stop an agent that has its own access to Linear, such as a Linear connector or
            MCP server, an API key in its environment, or a browser that is signed in. Linear's Git
            integration can also move issues when a branch or pull request names them.
          </T>
        </p>
      </div>
    </div>
  );
}
