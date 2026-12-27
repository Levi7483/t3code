import type { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { GitRunStackedActionResult } from "@t3tools/contracts/git";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as RunPullRequestPolicy from "../initiatives/RunPullRequestPolicy.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

export interface CreatedPullRequestKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

function isLinkable(result: Pick<GitRunStackedActionResult, "pr">): result is {
  readonly pr: GitRunStackedActionResult["pr"] & { readonly number: number; readonly url: string };
} {
  const { status, number, url } = result.pr;
  return (status === "created" || status === "opened_existing") && number !== undefined && !!url;
}

export function createdPullRequestKey(
  result: Pick<GitRunStackedActionResult, "pr">,
  /** Of the repository the action ran in, which a tracked repository does not share with its project. */
  identity: RepositoryIdentity | null | undefined,
): CreatedPullRequestKey | null {
  if (!isLinkable(result)) return null;
  const { number, url } = result.pr;
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
  if (parsed !== undefined) {
    return {
      host: parsed.authority ?? parsed.host,
      repository: parsed.repository,
      number: parsed.number,
      url,
    };
  }
  const kind = identity?.provider;
  const repository = sourceControlDefinitions.repositorySelector(identity);
  if (!identity || kind === undefined || repository === null) return null;
  return {
    host: sourceControlDefinitions.changeRequestHost(identity, kind),
    repository: repository.toLowerCase(),
    number,
    url,
  };
}

/**
 * Saves the user's own pull request with the thread's open run. T3 can't tell who marks one ready
 * on the host, so what the user opens ready counts as theirs.
 */
const joinRun = Effect.fn("linkCreatedPullRequest.joinRun")(
  function* (threadId: ThreadId, projectId: ProjectId, key: CreatedPullRequestKey) {
    const policy = yield* RunPullRequestPolicy.RunPullRequestPolicy;
    if (!(yield* policy.hasOpenRun(threadId))) return;
    const pullRequests = yield* PullRequestService.PullRequestService;
    const { headBranch, baseBranch, isDraft } = yield* pullRequests.detail({
      projectId,
      host: key.host,
      repository: key.repository,
      number: key.number,
      allowStale: false,
    });
    yield* policy.join({
      ...key,
      threadId,
      projectId,
      headBranch,
      baseBranch,
      userReadied: isDraft === false,
    });
  },
  Effect.catch((error) =>
    Effect.logWarning("failed to save a created pull request with its autonomous run", { error }),
  ),
);

/**
 * Never fails: the git action already succeeded and its result is on its way to the client, so
 * a link that cannot be made is logged and dropped.
 */
export const linkCreatedPullRequest: <E>(input: {
  readonly threadId: ThreadId;
  /** Where the action ran. */
  readonly cwd: string;
  readonly result: Pick<GitRunStackedActionResult, "pr">;
  readonly commandId: Effect.Effect<CommandId, E>;
}) => Effect.Effect<
  void,
  never,
  | Orchestrator.OrchestratorV2
  | ProjectService.ProjectService
  | PullRequestService.PullRequestService
  | RunPullRequestPolicy.RunPullRequestPolicy
  | RepositoryIdentityResolver.RepositoryIdentityResolver
> = Effect.fn("linkCreatedPullRequest")(
  function* <E>(input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly result: Pick<GitRunStackedActionResult, "pr">;
    readonly commandId: Effect.Effect<CommandId, E>;
  }) {
    if (!isLinkable(input.result)) return;
    const engine = yield* Orchestrator.OrchestratorV2;
    const thread = yield* engine
      .getThreadShell(input.threadId)
      .pipe(Effect.map(Option.fromNullishOr));
    if (Option.isNone(thread)) return;
    let key = createdPullRequestKey(input.result, null);
    if (key === null) {
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const projects = yield* ProjectService.ProjectService;
      const identity =
        (yield* identities.resolve(input.cwd).pipe(Effect.orElseSucceed(() => null))) ??
        Option.getOrUndefined(yield* projects.getShell(thread.value.projectId))?.repositoryIdentity;
      key = createdPullRequestKey(input.result, identity);
    }
    if (key === null) return;
    yield* joinRun(input.threadId, thread.value.projectId, key);
    const commandId = yield* input.commandId;
    yield* engine
      .dispatch({
        type: "thread.pull-request.link",
        commandId,
        threadId: input.threadId,
        ...key,
        source: "created",
      })
      .pipe(Effect.asVoid);
  },
  (effect, input) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.logWarning("failed to link created pull request to thread", {
              threadId: input.threadId,
            }),
      ),
    ),
);
