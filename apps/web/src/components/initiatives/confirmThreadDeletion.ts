import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isHeld, pullRequestName } from "@t3tools/client-runtime/initiative-interview";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { Initiative } from "@t3tools/contracts/initiative";
import type { LocalApi } from "@t3tools/contracts/ipc";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { type M, msg } from "gt-react";

import { readEnvironmentSettings } from "~/hooks/useSettings";
import { readInitiativeInterview } from "~/state/initiativeRuns";
import { readInitiatives } from "~/state/initiatives";

/** What T3 stops guarding when the initiative goes, or null when it guards nothing. */
async function describeHeldPullRequests(threadRef: ScopedThreadRef, m: M): Promise<string | null> {
  const interview = await readInitiativeInterview(threadRef);
  if (interview === null) return null;
  if (interview === undefined) {
    return m(
      msg(
        "T3 couldn't check whether its pull requests still wait for an interview. If they do, nothing keeps them from being merged once it is deleted.",
      ),
    );
  }
  const held = interview.pullRequests.filter(isHeld);
  if (held.length === 0) return null;
  const names = held.map((pr) => pullRequestName(pr, interview.pullRequests)).join(", ");
  return m(
    msg`These pull requests still wait for your interview, and nothing keeps them from being merged once it is deleted: ${{ names }}. The decisions made without you are deleted too.`,
  );
}

/** What deleting an initiative takes with it, as the text of a confirmation. */
export async function initiativeDeletionMessage(
  environmentId: EnvironmentId,
  { id, name, projectId }: Pick<Initiative, "id" | "name" | "projectId">,
  m: M,
): Promise<string> {
  const settings = readEnvironmentSettings(environmentId);
  const held = await describeHeldPullRequests(scopeThreadRef(environmentId, id), m);
  return [
    m(msg`Delete "${{ name }}"?`),
    resolveWorktreeCleanup(settings, projectId).worktreeOnDelete
      ? m(
          msg(
            "Its chat, workers, tasks, instructions, memory and scheduled tasks are deleted. Git branches and pull requests stay. Your cleanup settings also remove its worktrees.",
          ),
        )
      : m(
          msg(
            "Its chat, workers, tasks, instructions, memory and scheduled tasks are deleted. Git branches, worktrees and pull requests stay.",
          ),
        ),
    ...(held === null ? [] : [held]),
  ].join("\n");
}

/**
 * Asks before chats are deleted, whichever way that is done. `message` is the question for ordinary
 * chats, asked only when `confirmOrdinary`. An initiative among them is always confirmed, and so
 * are chats whose environment cannot say whether they coordinate one.
 */
export function confirmThreadDeletion(input: {
  readonly dialogs: Pick<LocalApi["dialogs"], "confirm">;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly includes: (environmentId: EnvironmentId, initiative: Initiative) => boolean;
  /** Whether one chat is deleted, so that an initiative's own question can replace `message`. */
  readonly single: boolean;
  readonly message: string;
  readonly confirmOrdinary: boolean;
  readonly m: M;
}) {
  const { m } = input;
  return settlePromise(async () => {
    const lists = await Promise.all(
      [...new Set(input.environmentIds)].map(async (environmentId) => ({
        environmentId,
        initiatives: await readInitiatives(environmentId),
      })),
    );
    const lost = await Promise.all(
      lists.flatMap(({ environmentId, initiatives }) =>
        (initiatives ?? [])
          .filter((initiative) => input.includes(environmentId, initiative))
          .map((initiative) => initiativeDeletionMessage(environmentId, initiative, m)),
      ),
    );
    const unknown = lists.some(({ initiatives }) => initiatives === undefined);
    if (lost.length === 0 && !unknown && !input.confirmOrdinary) return true;
    const message = [
      ...(input.single && lost.length > 0 ? [] : [input.message]),
      ...lost,
      ...(unknown
        ? [
            m(
              msg(
                "If this includes an initiative, its chat, workers, tasks, instructions, memory and scheduled tasks are deleted too.",
              ),
            ),
          ]
        : []),
    ].join("\n");
    return input.dialogs.confirm(message, { variant: "destructive" });
  });
}
