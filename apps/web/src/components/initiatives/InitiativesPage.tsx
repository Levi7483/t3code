import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArchiveRestoreIcon, PlusIcon, TargetIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { useProjects } from "~/state/entities";
import { useEnvironmentLabel } from "~/state/environments";
import { useInitiativeEnvironments } from "~/state/initiatives";
import { useInitiativeTasksSupported } from "~/state/initiativeTasks";
import { textDirection } from "~/textDirection";
import { preloadInitiativePanel } from "../chat/rightPanelSurfacePreload";
import { PageEmptyState } from "../PageEmptyState";
import { SettingsGroup } from "../settings/SettingsGroup";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { CreateInitiativeDialog } from "./CreateInitiativeDialog";
import { InitiativeStatusBadge } from "./InitiativeStatusBadge";
import { OpenBoardButton } from "./OpenBoardButton";
import { openInitiativeChat } from "./openInitiative";
import { useInitiativeActions } from "./useInitiativeActions";

interface ListedInitiative {
  readonly environmentId: EnvironmentId;
  readonly initiative: Initiative;
  readonly projectTitle: string;
}

export function InitiativesPage() {
  const gt = useGT();
  const environments = useInitiativeEnvironments();
  const projects = useProjects();
  const [creating, setCreating] = useState(false);

  const listed = environments.flatMap(({ environmentId, initiatives }) =>
    (initiatives ?? []).map((initiative): ListedInitiative => ({
      environmentId,
      initiative,
      projectTitle:
        projects.find(
          (project) =>
            project.environmentId === environmentId && project.id === initiative.projectId,
        )?.title ?? gt`Unknown project`,
    })),
  );
  const archived = listed.filter(({ initiative }) => initiative.status === "archived");
  const byProject = new Map<string, ListedInitiative[]>();
  for (const entry of listed) {
    if (entry.initiative.status === "archived") continue;
    const key = `${entry.environmentId}\n${entry.initiative.projectId}`;
    byProject.set(key, [...(byProject.get(key) ?? []), entry]);
  }
  const showEnvironment = environments.length > 1;
  const createButton = (
    <Button
      size="sm"
      disabled={!environments.some(({ canCreate }) => canCreate)}
      onClick={() => setCreating(true)}
    >
      <PlusIcon />
      <T>New initiative</T>
    </Button>
  );

  return (
    <SidebarInset
      {...workspaceAreaProps("initiatives", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Initiatives breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T>Initiatives</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
          {listed.length > 0 ? createButton : null}
        </WorkspacePageHeader>
        {listed.length > 0 ? (
          <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
            <WorkspacePageContainer>
              {[...byProject].map(([key, entries]) => (
                <section key={key} className="space-y-2">
                  <h2
                    className="truncate text-sm font-medium"
                    dir={textDirection(entries[0]!.projectTitle)}
                  >
                    {entries[0]!.projectTitle}
                  </h2>
                  <SettingsGroup>
                    {entries.map((entry) => (
                      <InitiativeRow
                        key={entry.initiative.id}
                        {...entry}
                        showEnvironment={showEnvironment}
                      />
                    ))}
                  </SettingsGroup>
                </section>
              ))}
              {archived.length > 0 ? (
                <section className="space-y-2">
                  <h2 className="text-sm font-medium">
                    <T context="heading over archived initiatives">Archived</T>
                  </h2>
                  <SettingsGroup>
                    {archived.map((entry) => (
                      <ArchivedInitiativeRow
                        key={`${entry.environmentId}:${entry.initiative.id}`}
                        {...entry}
                        showEnvironment={showEnvironment}
                      />
                    ))}
                  </SettingsGroup>
                </section>
              ) : null}
            </WorkspacePageContainer>
          </div>
        ) : environments.length === 0 ? (
          <div className="flex min-h-0 flex-1 items-center p-6">
            <PageEmptyState
              icon={<TargetIcon />}
              title={<T>Initiatives are not available</T>}
              description={
                <T>Connect an environment that runs a version of T3 Code with initiatives.</T>
              }
            />
          </div>
        ) : environments.every(({ initiatives }) => initiatives === null) ? (
          <p className="p-6 text-sm text-muted-foreground" role="status">
            <T>Loading initiatives…</T>
          </p>
        ) : (
          <div className="flex min-h-0 flex-1 items-center p-6">
            <PageEmptyState
              icon={<TargetIcon />}
              title={<T>No initiatives yet</T>}
              description={
                <T>
                  An initiative is one chat that runs a big effort: it hands work to other threads,
                  and they share its instructions and memory.
                </T>
              }
            >
              {createButton}
            </PageEmptyState>
          </div>
        )}
      </div>
      {creating ? <CreateInitiativeDialog onClose={() => setCreating(false)} /> : null}
    </SidebarInset>
  );
}

function EnvironmentName({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const label = useEnvironmentLabel(environmentId);
  return label === null ? null : (
    <span className="truncate text-xs text-muted-foreground" dir={textDirection(label)}>
      {label}
    </span>
  );
}

function InitiativeRow({
  environmentId,
  initiative,
  showEnvironment,
}: ListedInitiative & { readonly showEnvironment: boolean }) {
  const navigate = useNavigate();
  const threadRef = scopeThreadRef(environmentId, initiative.id);
  return (
    <div className="flex min-w-0 items-center pr-3 transition-colors first:rounded-t-xl last:rounded-b-xl hover:bg-accent/50 sm:pr-4">
      <button
        type="button"
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-[inherit] px-3 py-3 text-left text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
        onPointerEnter={preloadInitiativePanel}
        onClick={() => openInitiativeChat(navigate, threadRef)}
      >
        <span className="min-w-0 flex-1 truncate" dir={textDirection(initiative.name)}>
          {initiative.name}
        </span>
        {showEnvironment ? <EnvironmentName environmentId={environmentId} /> : null}
        <InitiativeStatusBadge status={initiative.status} />
      </button>
      <InitiativeBoardButton threadRef={threadRef} name={initiative.name} />
    </div>
  );
}

function InitiativeBoardButton({
  threadRef,
  name,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly name: string;
}) {
  const gt = useGT();
  return useInitiativeTasksSupported(threadRef.environmentId) ? (
    <OpenBoardButton threadRef={threadRef} label={gt`Open board: ${{ name }}`} />
  ) : null;
}

function ArchivedInitiativeRow({
  environmentId,
  initiative,
  projectTitle,
  showEnvironment,
}: ListedInitiative & { readonly showEnvironment: boolean }) {
  const gt = useGT();
  const actions = useInitiativeActions(environmentId, initiative);
  const { name } = initiative;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 text-sm sm:px-4">
      <span className="flex min-w-32 flex-1 flex-col">
        <span className="truncate" dir={textDirection(name)}>
          {name}
        </span>
        <span className="truncate text-xs text-muted-foreground" dir={textDirection(projectTitle)}>
          {projectTitle}
        </span>
      </span>
      {showEnvironment ? <EnvironmentName environmentId={environmentId} /> : null}
      <InitiativeBoardButton threadRef={scopeThreadRef(environmentId, initiative.id)} name={name} />
      <Button
        size="xs"
        variant="outline"
        disabled={actions.disabled}
        aria-label={gt`Unarchive ${{ name }}`}
        onClick={() => void actions.change("unarchive")}
      >
        <ArchiveRestoreIcon />
        <T>Unarchive</T>
      </Button>
      <Button
        size="xs"
        variant="destructive-outline"
        disabled={actions.disabled}
        aria-label={gt`Delete ${{ name }}`}
        onClick={() => void actions.confirmAndDelete()}
      >
        <Trash2Icon />
        <T>Delete</T>
      </Button>
    </div>
  );
}
