/** Reads who a post would come from and what it would be on, for showing and for checking it. */
import * as Effect from "effect/Effect";

import type * as linearProjectRequests from "./linearProjectRequests.ts";

export interface LinearPostTarget {
  readonly kind: "issue" | "project";
  /** The permanent id of the issue or project. */
  readonly id: string;
  /** The project the issue is expected in. */
  readonly projectId: string;
}

export type LinearPostWarning = "archived" | "moved";

export interface LinearPostPreview {
  /** The id names the workspace too. */
  readonly poster: { readonly id: string; readonly name: string; readonly workspace: string };
  /** Null when it was deleted, or is hidden from this API key. */
  readonly target: {
    /** Null for a project. */
    readonly key: string | null;
    readonly title: string;
    readonly url: string;
    readonly stateName: string | null;
    readonly warnings: ReadonlyArray<LinearPostWarning>;
  } | null;
}

export const readPostPreview = Effect.fnUntraced(function* (
  send: linearProjectRequests.Send,
  { kind, id, projectId }: LinearPostTarget,
) {
  // Asked for by filter: a missing target is then an empty list, and the poster is still known.
  const read =
    kind === "issue"
      ? send("read", (linear) => linear.T3CommentTarget({ ids: [id] })).pipe(
          Effect.map(({ viewer, organization, issues: { nodes } }) => ({
            viewer,
            organization,
            target: nodes
              .filter((issue) => issue.trashed !== true)
              .map((issue) => ({
                key: issue.identifier,
                title: issue.title,
                url: issue.url,
                stateName: issue.state.name,
                warnings: [
                  ...(issue.archivedAt === null ? [] : (["archived"] as const)),
                  ...(issue.project?.id === projectId ? [] : (["moved"] as const)),
                ],
              }))[0],
          })),
        )
      : send("read", (linear) => linear.T3ProjectUpdateTarget({ ids: [id] })).pipe(
          Effect.map(({ viewer, organization, projects: { nodes } }) => ({
            viewer,
            organization,
            target: nodes
              .filter((project) => project.trashed !== true)
              .map((project) => ({
                key: null,
                title: project.name,
                url: project.url,
                stateName: project.status.name,
                warnings: [],
              }))[0],
          })),
        );
  const { viewer, organization, target } = yield* read;
  return {
    poster: {
      id: `${organization.id}:${viewer.id}`,
      name: viewer.name,
      workspace: organization.name,
    },
    target: target ?? null,
  } satisfies LinearPostPreview;
});
