import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeLinearListProjectsInput,
  InitiativeLinearProject,
} from "@t3tools/contracts/initiativeLinear";
import type { IssueTrackerAccountId, IssueTrackerConnection } from "@t3tools/contracts/issue";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { issueTrackerEnvironment } from "~/state/issueTrackers";
import { useDebouncedValue } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import {
  isLinearKeyProblem,
  linearFailureText,
  linearReadFailure,
  useLinearActions,
} from "./useLinearActions";

const SEARCH_DELAY_MS = 250;
/** Stands for the first account, which has no id. */
const FIRST_ACCOUNT = "first";

const accountKey = ({ accountId }: IssueTrackerConnection) => accountId ?? FIRST_ACCOUNT;
const accountName = ({ workspace, account, displayName }: IssueTrackerConnection) =>
  workspace ?? account ?? displayName;

export function LinearSettingsButton({ environmentId }: Pick<ScopedThreadRef, "environmentId">) {
  return (
    <Button
      size="xs"
      variant="outline"
      render={<Link to="/settings/source-control" search={{ machine: environmentId }} />}
    >
      <T>Open Settings</T>
    </Button>
  );
}

/** Links a Linear project, or gives the linked one another account to be read with. */
export function LinearProjectPicker({
  threadRef,
  project,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  /** The project to choose only an account for. */
  readonly project: Pick<InitiativeLinearProject, "id" | "name" | "linkId"> | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const { busy, link } = useLinearActions(threadRef);
  const [picked, setPicked] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [linking, setLinking] = useState<string | null>(null);
  const connections = useEnvironmentQuery(
    issueTrackerEnvironment.connections({ environmentId, input: {} }),
    m,
  );
  const accounts = [
    ...(connections.data?.trackers ?? []),
    ...(connections.data?.accounts ?? []),
  ].filter(({ tracker, connected }) => tracker === "linear" && connected);
  const account = accounts.find((entry) => accountKey(entry) === picked) ?? accounts[0];
  const accountId = account?.accountId ?? null;
  const isBusy = busy !== null;

  const choose = async (projectId: string) => {
    setError(null);
    setLinking(projectId);
    const failure = await link(projectId, accountId, project?.linkId);
    setLinking(null);
    if (failure === null) onClose();
    else setError(failure);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isBusy) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {project === null ? <T>Link a Linear project</T> : <T>Choose a Linear account</T>}
          </DialogTitle>
          <DialogDescription>
            {project === null ? (
              <T>
                Its open issues become tasks of this initiative and follow Linear. Nothing changes
                in Linear.
              </T>
            ) : (
              gt`T3 Code reads ${{ name: project.name }} with this account from now on.`
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {accounts.length > 1 || (project !== null && account !== undefined) ? (
              <Select
                value={account === undefined ? null : accountKey(account)}
                disabled={isBusy}
                onValueChange={(key) => {
                  setPicked(key);
                  setError(null);
                }}
              >
                <SelectTrigger aria-label={gt`Linear account`}>
                  <SelectValue dir="ltr">{account && accountName(account)}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {accounts.map((entry) => (
                    <SelectItem
                      key={accountKey(entry)}
                      value={accountKey(entry)}
                      label={accountName(entry)}
                    >
                      <span className="block truncate" dir="ltr">
                        {accountName(entry)}
                      </span>
                      {entry.account === null || entry.account === accountName(entry) ? null : (
                        <span className="block truncate text-xs text-muted-foreground" dir="ltr">
                          {entry.account}
                        </span>
                      )}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {connections.data === null && connections.error === null ? (
              <Spinner size="sm" />
            ) : project !== null ? (
              account === undefined ? (
                <div className="flex flex-col items-start gap-2">
                  <p className="text-sm text-muted-foreground">
                    {connections.error ?? <T>Linear isn't connected. Connect it in Settings.</T>}
                  </p>
                  <div className="flex gap-2">
                    <LinearSettingsButton environmentId={environmentId} />
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={connections.isPending}
                      onClick={connections.refresh}
                    >
                      <T>Retry</T>
                    </Button>
                  </div>
                </div>
              ) : null
            ) : (
              <>
                <Input
                  autoFocus
                  size="sm"
                  type="text"
                  role="searchbox"
                  aria-label={gt`Search projects`}
                  placeholder={gt`Search projects`}
                  value={search}
                  maxLength={255}
                  disabled={isBusy}
                  onChange={(event) => setSearch(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                />
                <ProjectList
                  // Another account or search starts again at the first page.
                  key={accountId ?? FIRST_ACCOUNT}
                  threadRef={threadRef}
                  accountId={accountId}
                  search={search.trim()}
                  disabled={isBusy}
                  linking={linking}
                  onChoose={(id) => void choose(id)}
                />
              </>
            )}
            {error === null ? null : (
              <p className="text-sm text-destructive" role="alert">
                {error}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" disabled={isBusy} />}>
            <T>Cancel</T>
          </DialogClose>
          {project === null ? null : (
            <Button
              disabled={isBusy || account === undefined}
              onClick={() => void choose(project.id)}
            >
              {isBusy ? <Spinner size="sm" /> : null}
              <T>Use this account</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

interface ProjectListProps {
  readonly threadRef: ScopedThreadRef;
  readonly accountId: IssueTrackerAccountId | null;
  readonly search: string;
  readonly disabled: boolean;
  /** The project being linked. */
  readonly linking: string | null;
  readonly onChoose: (projectId: string) => void;
}

function ProjectList({ search, ...props }: ProjectListProps) {
  const settled = useDebouncedValue(search, SEARCH_DELAY_MS);
  return (
    <div className="flex max-h-80 min-h-24 flex-col gap-1 overflow-y-auto">
      <ProjectPage key={settled} {...props} search={settled} cursor={null} />
    </div>
  );
}

/** One page of the list, and those after it once asked for. */
function ProjectPage({ cursor, ...props }: ProjectListProps & { readonly cursor: string | null }) {
  const gt = useGT();
  const m = useMessages();
  const [showsNext, setShowsNext] = useState(false);
  const { threadRef, accountId, search, disabled, linking, onChoose } = props;
  const { environmentId } = threadRef;
  const { timestampFormat } = useEnvironmentSettings(environmentId);
  const input: InitiativeLinearListProjectsInput = {
    accountId,
    ...(search === "" ? {} : { search }),
    ...(cursor === null ? {} : { cursor }),
  };
  const page = useEnvironmentQuery(
    serverEnvironment.initiativeLinearProjects({ environmentId, input }),
    m,
  );
  if (page.data === null) {
    if (page.error === null) {
      return (
        <div className="flex justify-center p-3" role="status" aria-label={gt`Loading projects`}>
          <Spinner size="sm" />
        </div>
      );
    }
    const failure = linearReadFailure(page.failure);
    return (
      <div className="flex flex-col items-start gap-2">
        <p className="text-sm text-destructive" role="alert">
          {failure === null
            ? page.error
            : linearFailureText(failure, { linked: false, timestampFormat }, m)}
        </p>
        <div className="flex gap-2">
          {failure !== null && isLinearKeyProblem(failure.kind) ? (
            <LinearSettingsButton environmentId={environmentId} />
          ) : null}
          <Button size="xs" variant="outline" disabled={page.isPending} onClick={page.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      </div>
    );
  }
  const { projects, nextCursor } = page.data;
  return (
    <>
      {projects.map(({ id, name, statusName }) => (
        <Button
          key={id}
          variant="ghost"
          className="w-full shrink-0 justify-start"
          disabled={disabled}
          onClick={() => onChoose(id)}
        >
          <span className="min-w-0 truncate" dir={textDirection(name)}>
            {name}
          </span>
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">
            {linking === id ? <Spinner size="sm" /> : statusName}
          </span>
        </Button>
      ))}
      {projects.length === 0 && cursor === null && nextCursor === null ? (
        <p className="p-3 text-center text-sm text-muted-foreground">
          {search === "" ? <T>This Linear account has no projects.</T> : <T>No projects match.</T>}
        </p>
      ) : null}
      {nextCursor === null ? null : showsNext ? (
        <ProjectPage {...props} cursor={nextCursor} />
      ) : (
        <Button
          size="xs"
          variant="ghost-muted"
          className="shrink-0 self-center"
          disabled={disabled}
          onClick={() => setShowsNext(true)}
        >
          <T>Show more</T>
        </Button>
      )}
    </>
  );
}
