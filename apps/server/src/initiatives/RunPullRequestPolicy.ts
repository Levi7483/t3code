import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GitManagerServiceError } from "@t3tools/contracts/git";
import type {
  InitiativeHeldPullRequestInput,
  InitiativeHeldPullRequestResult,
  InitiativeRunId,
  InitiativeRunState,
  InitiativeRunError,
} from "@t3tools/contracts/initiativeRun";
import { isOneWayDoor } from "@t3tools/contracts/initiativeRun";
import {
  type PullRequestAction,
  type PullRequestConfirmedDecision,
  type PullRequestDetail,
  PullRequestOperationError,
  type PullRequestStack,
} from "@t3tools/contracts/pullRequest";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { ProviderChangeRequestDetail } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as WriteGate from "@t3tools/source-control-core/server/WriteGate";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import type { PullRequestCaller } from "../pullRequest/PullRequestCaller.ts";
import type { PullRequestError } from "../pullRequest/PullRequestService.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { containsHeld, HeldCommitsError } from "./heldCommits.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import {
  approveDoors,
  type Door,
  doorKey,
  readDoors,
  readInterviewFacts,
  readOpenDoors,
} from "./interviewFacts.ts";
import {
  decisionVersion,
  isBlocking,
  isOpenDoor,
  needsAnswer,
  touchedBy as touchedByDecision,
} from "./runInterview.ts";

type HeldAction = InitiativeHeldPullRequestInput["action"];
type Row = InitiativeRunStore.StoredRunPullRequest;
type Marks = Partial<Pick<Row, "userReadied" | "userMerged" | "seenDraft" | "seenAt" | "notDraft">>;

export const nameOf = ({ host, repository, number }: Pick<Row, "host" | "repository" | "number">) =>
  `${host}/${repository}#${number}`;
export type Undo = "draft" | "disable-auto-merge";
/** What the interview says when T3 couldn't do it. What is saved under the key last replaces it. */
export const undoProblem = (undo: Undo, row: Pick<Row, "host" | "repository" | "number">) =>
  undo === "draft"
    ? {
        key: `left-ready:${nameOf(row)}`,
        failed: `T3 couldn't return pull request #${row.number} to draft`,
      }
    : {
        key: `auto-merge-on:${nameOf(row)}`,
        failed: `T3 couldn't turn off auto-merge for pull request #${row.number}`,
      };
/** Held again after a release, and T3 still has to return it to draft and turn off auto-merge. */
export const isPullBackDue = ({ state, releasedAt }: Pick<Row, "state" | "releasedAt">) =>
  state === "held" && releasedAt !== null;

/**
 * Whether the host still shows what `undo` is for. A host with auto-merge that doesn't say whether
 * it is on may have it on.
 */
export const isUndoLeft = (
  undo: Undo,
  seen: Pick<PullRequestDetail, "state" | "isDraft" | "autoMergeEnabled" | "mergeQueue">,
  hasAutoMerge: boolean,
) =>
  seen.state === "open" &&
  (undo === "draft"
    ? seen.isDraft !== true
    : seen.mergeQueue !== undefined || (seen.autoMergeEnabled ?? hasAutoMerge));

/** What the interview says of a merge that came before the hold, by the key it is saved under. */
export const mergedProblem = (of: Pick<Row, "host" | "repository" | "number">) => ({
  key: `merged:${nameOf(of)}`,
  question: `Pull request #${of.number} was merged before T3 could hold it`,
  reason: "It rests on a one-way door, and T3 found it merged when it went to hold it.",
});

interface PullRequestName {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url?: string | undefined;
}

const SavedPullRequest = Schema.Struct({
  host: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
});
export type SavedPullRequest = typeof SavedPullRequest.Type;
const decodeSavedPullRequest = Schema.decodeUnknownEffect(
  Schema.NullOr(Schema.fromJsonString(SavedPullRequest)),
);

const isHeldCommitsError = Schema.is(HeldCommitsError);

const PORT = /:\d+$/u;

/** Some hosts' links and projects leave out the port, which its address then still has. */
const withPort = ({ host, url }: PullRequestName) => {
  const address = url === undefined || !URL.canParse(url) ? host : new URL(url).host;
  return address.replace(PORT, "") === host.toLowerCase() ? address : host;
};

/** Whether both name one pull request. A port counts only when both have one. */
export const isSamePullRequest = (left: PullRequestName, right: PullRequestName) => {
  const normalized = (name: PullRequestName) =>
    normalizeThreadPullRequestKey({
      host: withPort(name),
      repository: name.repository,
      number: name.number,
    });
  const one = normalized(left);
  const other = normalized(right);
  return (
    one.number === other.number &&
    one.repository === other.repository &&
    (one.host === other.host ||
      ((!PORT.test(one.host) || !PORT.test(other.host)) &&
        one.host.replace(PORT, "") === other.host.replace(PORT, "")))
  );
};

const heldAction = (action: PullRequestAction): HeldAction | null =>
  action === "ready" || action === "merge" || action === "enable-auto-merge" ? action : null;

/** Whether an action may go through. The first line that fits decides. */
export function decide({
  action,
  caller,
  confirmHeld,
  held,
  runState,
}: {
  readonly action: PullRequestAction;
  readonly caller: PullRequestCaller["kind"];
  /** The user was told what waits for the interview, and wants it anyway. */
  readonly confirmHeld: boolean;
  /** What a run holds: this pull request, or only another one that the action would touch. */
  readonly held: "self" | "other" | "none" | "unreadable";
  /** Of the calling thread's initiative. Null without a run, or for a caller that isn't a thread. */
  readonly runState: InitiativeRunState | null | "unreadable";
}) {
  if (heldAction(action) === null) return "allow";
  // Marking ready lands nothing, so only the pull request itself counts.
  const touched = action === "ready" && held === "other" ? "none" : held;
  if (caller === "user") {
    if (touched === "none") return "allow";
    if (confirmHeld) return "note";
    return touched === "unreadable" ? "confirm-unread" : "confirm-held";
  }
  if (touched === "self") return "held";
  if (touched === "other") return "lands-held";
  if (runState === "first-questions" || runState === "running") return "during-run";
  return touched === "unreadable" || runState === "unreadable" ? "unread" : "allow";
}

/** A pull request, and what the policy may read of it. Nothing is read unless a run needs it. */
export interface PullRequestAccess {
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly kind: SourceControlProviderKind;
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  /** Adds the port of a host that has one. */
  readonly url: string | undefined;
  /** Null when the folder isn't a checkout of the pull request's repository. */
  readonly remoteName: string | null;
  /** Every project of the same repository. */
  readonly projectIds: Effect.Effect<ReadonlyArray<ProjectId>, PullRequestError>;
  /** What the host says now. */
  readonly read: Effect.Effect<ProviderChangeRequestDetail, PullRequestError>;
  readonly stack: Effect.Effect<PullRequestStack | null, PullRequestError>;
  /** Whether merging this one also lands the layers below it, without naming them. */
  readonly landsLayersBelow: boolean;
  readonly hasAutoMerge: boolean;
  readonly undo: (action: Undo) => Effect.Effect<void, PullRequestError>;
}

export interface RunThread {
  readonly runId: InitiativeRunId;
  readonly initiativeId: ThreadId;
  readonly defaultBranch: string | null;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly branch: string | null;
  /** Whether the branch is this thread's own, so that a pull request from it is the run's. */
  readonly ownsBranch: boolean;
}

/** The threads of every open run, coordinators included, or those of the one that is to open. */
export const readRunThreads = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  opening?: Pick<RunThread, "runId" | "initiativeId" | "defaultBranch">,
) {
  const runs =
    opening === undefined
      ? sql`
          SELECT run_id, coordinator_thread_id, default_branch FROM initiative_runs
          WHERE state <> 'finished'
        `
      : sql`
          SELECT ${opening.runId} AS run_id, ${opening.initiativeId} AS coordinator_thread_id,
            ${opening.defaultBranch} AS default_branch
        `;
  const rows = yield* sql<Omit<RunThread, "ownsBranch">>`
    WITH RECURSIVE
      runs AS MATERIALIZED (${runs}),
      children AS MATERIALIZED (
        SELECT thread_id, json_extract(payload_json, '$.lineage.parentThreadId') AS parent_id
        FROM orchestration_v2_projection_threads
        WHERE EXISTS (SELECT 1 FROM runs)
          AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      ),
      family(run_id, thread_id) AS (
        SELECT run_id, coordinator_thread_id FROM runs
        UNION
        SELECT family.run_id, children.thread_id
        FROM family JOIN children ON children.parent_id = family.thread_id
      )
    SELECT runs.run_id AS "runId", runs.coordinator_thread_id AS "initiativeId",
      runs.default_branch AS "defaultBranch", t.thread_id AS "threadId",
      json_extract(t.payload_json, '$.projectId') AS "projectId",
      json_extract(t.payload_json, '$.title') AS "title",
      json_extract(t.payload_json, '$.branch') AS "branch"
    FROM family
    JOIN runs ON runs.run_id = family.run_id
    JOIN orchestration_v2_projection_threads t ON t.thread_id = family.thread_id
  `.pipe(NodeSqliteClient.readOnly);
  return rows.map((row): RunThread => {
    // A coordinator usually stands on a branch that others share.
    const coordinator = rows.find(({ threadId }) => threadId === row.initiativeId);
    return {
      ...row,
      ownsBranch:
        row.threadId !== row.initiativeId &&
        row.branch !== null &&
        row.branch !== row.defaultBranch &&
        row.branch !== coordinator?.branch,
    };
  });
});

export const isFromFork = (
  {
    headRepositoryNameWithOwner: head,
  }: { readonly headRepositoryNameWithOwner?: string | null | undefined },
  repository: string,
) => head != null && head.toLowerCase() !== repository.toLowerCase();

const GO_ON = " Don't try another way, such as gh or git push. Go on with other work.";
const RUN_UNREAD =
  "T3 couldn't check whether this belongs to an autonomous run, so nothing was changed. Try again.";

const MORE_COMMITS =
  "Nothing was changed. The pull request got new commits while T3 checked it. Try again.";
const HALF_DONE =
  "An earlier step of this, such as a rebase, may have gone through, but the pull request wasn't merged. Look at it before you try again.";

const HALF_POSTED =
  "Part of this may have been posted, but the rest wasn't sent. Look at the pull request before you try again.";

/** How often one write is checked in full while what runs hold keeps changing. */
const LOOKS = 3;

const LEFT_DRAFT =
  "Nothing was changed. An autonomous run let go of this PR, but T3 couldn't mark it ready yet, as when it got commits that the interview didn't cover. The user marks it ready with Try again in the interview.";

const listOf = (items: ReadonlyArray<string>) =>
  items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const distinct = <Value>(values: Iterable<Value>) => [...new Set(values)];

const waits = (rows: ReadonlyArray<Row>) =>
  distinct(rows.map(({ runId }) => runId)).length > 1
    ? "which belong to autonomous runs and can't be marked ready or merged until the user has finished their interviews."
    : "which belongs to an autonomous run and can't be marked ready or merged until the user has finished its interview.";
const namesOf = (rows: ReadonlyArray<Row>) =>
  listOf(distinct(rows.map(({ number }) => `#${number}`)));

interface TextCommand {
  readonly command: string;
  readonly action: "enable-auto-merge" | "ready";
}

/** The commands that the host would carry out if it got this text. */
function textCommandsIn(kind: SourceControlProviderKind, texts: ReadonlyArray<string>) {
  const { textCommands } = sourceControlDefinitions.get(kind);
  if (textCommands === undefined) return [];
  const known: ReadonlyArray<TextCommand> = [
    ...textCommands.merge.map((command) => ({ command, action: "enable-auto-merge" as const })),
    ...textCommands.draft.map((command) => ({ command, action: "ready" as const })),
  ];
  const lines = texts.flatMap((text) => text.split(/\r\n?|\n/u));
  return known.filter(({ command }) =>
    lines.some((line) => new RegExp(`^\\s*${command}(?![\\w-])`, "iu").test(line)),
  );
}

const refusedText = (command: string) =>
  `Nothing was sent. This PR belongs to an autonomous run, and "${command}" would change its draft state or merge it. Leave that line out.`;

/** Whether the host may have acted although the call failed. */
function lostContact(cause: Cause.Cause<unknown>) {
  if (Cause.hasInterrupts(cause)) return true;
  const pending = [Cause.squash(cause)];
  for (let looked = 0; pending.length > 0 && looked < 20; looked += 1) {
    const error = pending.pop();
    if (typeof error !== "object" || error === null) continue;
    if ("_tag" in error && /Timeout|TransportError/u.test(String(error._tag))) return true;
    if ("cause" in error) pending.push(error.cause);
    if ("reason" in error) pending.push(error.reason);
  }
  return false;
}

interface Landing {
  /** The rows of the pull request itself. */
  readonly self: ReadonlyArray<Row>;
  /** The held pull requests that would be marked ready or merged, itself included. */
  readonly lands: ReadonlyArray<Row>;
  /** The held pull requests whose branches it would be merged into. */
  readonly into: ReadonlyArray<Row>;
  /** Something couldn't be read, so there may be more. */
  readonly unreadable: boolean;
  /** What it was, when trying again may not help. */
  readonly unreadableDetail: string | null;
  readonly seen: ProviderChangeRequestDetail | null;
  /** The commit that was checked, so that nothing else lands. */
  readonly checkedHead: string | undefined;
}

const isShown = (
  { decision, version }: Door,
  confirmed: ReadonlyArray<PullRequestConfirmedDecision> | undefined,
) => confirmed?.some((shown) => shown.id === decision.decisionId && shown.version === version);
const holdOf = ({ runId, number }: Row) => `${runId} ${number}`;

const touchedBy = ({ lands, into }: Landing) => [...lands, ...into];
const heldBy = (landing: Landing) => {
  if (landing.self.length > 0) return "self";
  if (touchedBy(landing).length > 0) return "other";
  return landing.unreadable ? "unreadable" : "none";
};

/** Whether the user's click counts for this answered one-way door of these rows. */
type Covers = (decision: Door["decision"], rows: ReadonlyArray<Row>) => boolean;

/** What one look says about a write. */
interface Checked {
  /** Why it may not go on. */
  readonly refusal: string | null;
  /** The held pull requests that it would touch. */
  readonly rows: ReadonlyArray<Row>;
  /** What the user approves with it. */
  readonly approved: ReadonlyArray<Door>;
  /** All that its click counts for, by `doorKey`. */
  readonly covered: ReadonlyArray<string>;
  /** Something couldn't be read, which only the user can accept, and only at the first look. */
  readonly unreadable: boolean;
  readonly changes: ReadonlyArray<{ readonly row: Row; readonly marks: Marks }>;
  readonly seen: ProviderChangeRequestDetail | null;
  readonly checkedHead: string | undefined;
}

/** How far a write got. */
interface Write {
  /** Whether a request was let go, so that the host may have it. */
  isSent: boolean;
  /** Whether one was let go before the last one that was asked for. */
  isPartSent: boolean;
  /** Why the last one wasn't: something was saved since the check, or its claim is gone. */
  stopped: "changed" | "declined" | null;
}

/** Whether the action happened, by what the host says after it failed. */
function happened(
  action: HeldAction,
  before: ProviderChangeRequestDetail | null,
  now: ProviderChangeRequestDetail,
) {
  if (action === "ready") return now.isDraft === false;
  return (
    now.state === "merged" ||
    (now.mergeQueue !== undefined && before?.mergeQueue === undefined) ||
    (now.autoMergeEnabled === true &&
      (action === "enable-auto-merge" || before?.autoMergeEnabled === false))
  );
}

export interface OpeningInput {
  readonly threadId: ThreadId;
  readonly kind: SourceControlProviderKind;
  readonly body: string;
  readonly headBranch: Effect.Effect<string | null, PullRequestError | GitManagerServiceError>;
  /** The open pull request of a branch. */
  readonly openPullRequest: (
    branch: string,
  ) => Effect.Effect<
    { readonly number: number; readonly url: string } | null,
    PullRequestError | GitManagerServiceError
  >;
}

type JoinInput = Omit<
  Parameters<InitiativeRunStore.InitiativeRunStore["Service"]["joinPullRequest"]>[0],
  "headSha" | "state" | "headBranch" | "baseBranch"
> & {
  /** Null for a branch of a fork. */
  readonly headBranch: string | null;
  readonly baseBranch: string;
};

/** Keeps what autonomous runs hold unmerged and in draft until the user finished the interview. */
export class RunPullRequestPolicy extends Context.Service<
  RunPullRequestPolicy,
  {
    /**
     * Holds again what the interview let go of and a later one-way door touches. What is held is
     * decided here alone, from what is saved, so it doesn't matter who calls it or when.
     */
    readonly syncHolds: Effect.Effect<
      void,
      InitiativeRunError | SqlError.SqlError | Schema.SchemaError
    >;
    /** The same for one initiative, which leaves those of others as they are. */
    readonly syncHoldsOf: (
      initiativeId: ThreadId,
    ) => Effect.Effect<void, InitiativeRunError | SqlError.SqlError | Schema.SchemaError>;
    /**
     * Saves what answers one-way doors. While they are still open, they end the clicks from before
     * them, so nothing has to be remembered of that.
     */
    readonly answering: <A, E, R>(
      save: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | InitiativeRunError | SqlError.SqlError | Schema.SchemaError, R>;
    /** Keeps T3's own writes that could land or show this pull request waiting until it is done. */
    readonly exclusively: <A, E, R>(
      pullRequest: PullRequestName,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * Runs `send` unless a run forbids it. `send` pins the head that was checked, if one was, and
     * runs `maySend` as the last step before each request that can't be taken back. When something
     * was saved since the check, nothing is sent and `send` runs again after a new check. What came
     * up during the request is undone afterwards.
     */
    readonly authorize: <A, E, R>(
      input: {
        readonly access: PullRequestAccess;
        readonly action: PullRequestAction;
        readonly caller: PullRequestCaller;
        readonly confirmHeld: boolean;
        /** The one-way doors that the user was shown. Going on approves them. */
        readonly confirmedDecisions?: ReadonlyArray<PullRequestConfirmedDecision> | undefined;
        /** The layers that a merge of a native stack names. */
        readonly stackNumbers?: ReadonlyArray<number> | undefined;
        readonly operation: string;
        /** Uses up what allows this write, in one transaction with the last comparison. */
        readonly claim?: Effect.Effect<boolean> | undefined;
      },
      send: (
        checkedHead: string | undefined,
        maySend: Effect.Effect<boolean>,
      ) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | PullRequestOperationError, R>;
    /** Fails as `authorize` would for this caller. */
    readonly check: (input: {
      readonly access: PullRequestAccess;
      readonly action: PullRequestAction;
      readonly caller: PullRequestCaller;
      readonly operation: string;
    }) => Effect.Effect<void, PullRequestOperationError>;
    /** The same for text, which some hosts carry out commands from. */
    readonly authorizeText: <A, E, R>(
      input: {
        readonly access: PullRequestAccess;
        readonly caller: PullRequestCaller;
        readonly texts: ReadonlyArray<string | undefined>;
        readonly title?: string | undefined;
        readonly operation: string;
      },
      send: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | PullRequestOperationError, R>;
    /**
     * Whether a pull request that this thread opens will be the run's, and so has to be a draft.
     * An open one that the user marked ready or merges stays as it is.
     */
    readonly opening: (
      input: OpeningInput,
    ) => Effect.Effect<"held" | "as-asked" | "as-it-is", PullRequestOperationError>;
    /**
     * What the task of this thread, or of the worker above it, says about its pull request, with
     * the pull requests of the run. Null when it says nothing, and without an open run.
     */
    readonly startedFrom: (threadId: ThreadId) => Effect.Effect<
      {
        /** The one that the task updates, so it needs no other. */
        readonly updates: SavedPullRequest | null;
        /** The one that the thread's work was started from. */
        readonly buildsOn: SavedPullRequest | null;
        readonly pullRequests: ReadonlyArray<Row>;
      } | null,
      InitiativeRunError | SqlError.SqlError | Schema.SchemaError
    >;
    readonly hasOpenRun: (threadId: ThreadId) => Effect.Effect<boolean, InitiativeRunError>;
    /** Null when the thread has no open run. */
    readonly join: (
      input: JoinInput,
    ) => ReturnType<InitiativeRunStore.InitiativeRunStore["Service"]["joinPullRequest"]>;
    /**
     * Tells the user in the interview whether T3 could turn off auto-merge or return it to draft.
     * `of` is the pull request when that isn't the held one itself. The last outcome replaces it.
     */
    readonly recordUndo: (
      row: Row,
      undo: Undo,
      isDone: boolean,
      of?: Pick<Row, "host" | "repository" | "number">,
    ) => ReturnType<InitiativeRunStore.InitiativeRunStore["Service"]["record"]>;
    /** What the action would touch, for the user to confirm. */
    readonly heldPullRequest: (
      access: PullRequestAccess,
      input: Pick<InitiativeHeldPullRequestInput, "action" | "stackNumbers">,
    ) => Effect.Effect<InitiativeHeldPullRequestResult, PullRequestOperationError>;
    /**
     * The pull request that the user's last merge was of: this one, or another that lands it too.
     * Undefined once T3 has restarted.
     */
    readonly mergeClickedOn: (row: Row) => number | undefined;
    /** Saves what a read says, unless the user has acted since it began. False when they had. */
    readonly unlessChanged: <A, E, R>(
      row: Row,
      observedAt: number,
      save: Effect.Effect<A, E, R>,
    ) => Effect.Effect<boolean, E, R>;
  }
>()("t3/initiatives/RunPullRequestPolicy") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const git = yield* GitVcsDriver.GitVcsDriver;

  /** Held while the user's marks and what was read of a pull request are compared and saved. */
  const marksLock = yield* Semaphore.make(1);
  /** What each click under way counts for, by the pull requests that it marked. */
  const acting = new Map<string, ReadonlyArray<ReadonlySet<string>>>();
  const changedAt = new Map<string, number>();
  const mergeClicks = new Map<string, number>();
  const keyOf = ({ runId, host, repository, number, url }: Row) => ({
    runId,
    host,
    repository,
    number,
    url,
  });

  const saveMarks = (changes: ReadonlyArray<{ readonly row: Row; readonly marks: Marks }>) =>
    sql.withTransaction(
      Effect.forEach(changes, ({ row, marks }) => runs.updatePullRequest(keyOf(row), marks), {
        discard: true,
      }),
    );
  const noteChanged = (rows: ReadonlyArray<Pick<Row, "host" | "repository" | "number">>) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      for (const row of rows) changedAt.set(nameOf(row), now);
    });

  const unlessChanged: RunPullRequestPolicy["Service"]["unlessChanged"] = (row, observedAt, save) =>
    Effect.suspend(() =>
      acting.has(nameOf(row)) || (changedAt.get(nameOf(row)) ?? -1) >= observedAt
        ? Effect.succeed(false)
        : Effect.as(save, true),
    ).pipe(marksLock.withPermits(1));

  const writes = yield* KeyedLock.make<string>();
  const exclusively: RunPullRequestPolicy["Service"]["exclusively"] = (
    { host, repository, number },
    effect,
  ) =>
    writes.withLock(
      `${host.replace(PORT, "")}/${repository}#${number}`.toLowerCase(),
      Effect.ensuring(effect, noteChanged([{ host, repository, number }])),
    );

  /** What of a run has to be held again, or has the user's marks from before an open door. */
  const readOutdated = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const run = yield* runs.current(initiativeId);
    if (run === null || run.state === "finished") return [];
    const { decisions, pullRequests } = yield* readInterviewFacts(sql, runs, run);
    const doors = decisions.filter(
      (decision) => isOneWayDoor(decision) && isBlocking(decision, run.round),
    );
    const touched = (some: typeof doors) =>
      new Set(some.flatMap((decision) => touchedByDecision(decision, pullRequests)));
    const waiting = touched(doors);
    const released = pullRequests.filter(
      (row) => row.state === "released" && row.seenState !== "merged" && waiting.has(row),
    );
    // Holding one can settle what a decision without a known pull request holds, so those go first.
    if (released.length > 0) return released;
    return pullRequests.filter((row) => {
      if (row.state !== "held" || (!row.userReadied && row.userMerged === null)) return false;
      const clicks = acting.get(nameOf(row));
      return doors.some(
        (decision) =>
          needsAnswer(decision, run.round) &&
          // A click under way is about to answer what it covers.
          !clicks?.every((covered) => covered.has(doorKey(decision))) &&
          touchedByDecision(decision, [row]).length > 0,
      );
    });
  });
  /** The initiatives that `readOutdated` can find something in. */
  const readSyncable = sql<{ readonly id: ThreadId }>`
      SELECT coordinator_thread_id AS "id" FROM initiative_runs r
      WHERE state <> 'finished'
        AND EXISTS (SELECT 1 FROM initiative_run_decisions d
          WHERE d.run_id = r.run_id AND d.kind = 'decision' AND d.undoable IS NOT 1)
        AND EXISTS (SELECT 1 FROM initiative_run_pull_requests p
          WHERE p.run_id = r.run_id
            AND (p.state = 'released' OR p.user_readied = 1 OR p.user_merged IS NOT NULL))
    `.pipe(NodeSqliteClient.readOnly);
  /** Needs `marksLock`. */
  const syncLocked = Effect.fnUntraced(function* (only?: ThreadId) {
    for (const { id } of yield* readSyncable) {
      if (only !== undefined && id !== only) continue;
      const isCurrent =
        (yield* sql.withTransaction(readOutdated(id)).pipe(NodeSqliteClient.readOnly)).length === 0;
      if (isCurrent) continue;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          for (
            let outdated = yield* readOutdated(id);
            outdated.length > 0;
            outdated = yield* readOutdated(id)
          ) {
            for (const row of outdated) {
              yield* runs.updatePullRequest(keyOf(row), {
                state: "held",
                // Keeps or starts the pull-back, which ends once the host shows that it is done.
                releasedAt: row.state === "held" ? now : row.releasedAt,
                userReadied: false,
                userMerged: null,
                notDraft: false,
                readyAt: null,
                readyError: null,
              });
            }
          }
        }),
      );
    }
  });
  const syncHolds = marksLock.withPermits(1)(syncLocked());
  const syncHoldsOf: RunPullRequestPolicy["Service"]["syncHoldsOf"] = (initiativeId) =>
    marksLock.withPermits(1)(syncLocked(initiativeId));
  const withinOf = (caller: PullRequestCaller) =>
    caller.kind === "server" ? caller.within : undefined;
  const syncFor = (caller: PullRequestCaller) => {
    const within = withinOf(caller);
    return within === undefined ? syncHolds : syncHoldsOf(within.initiativeId);
  };
  /** What `syncHolds` would hold again for initiatives other than this one. */
  const readUnsynced = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const others = (yield* readSyncable).filter(({ id }) => id !== initiativeId);
    const outdated = yield* Effect.forEach(others, ({ id }) =>
      sql.withTransaction(readOutdated(id)).pipe(NodeSqliteClient.readOnly),
    );
    return outdated.flat().filter(({ state }) => state === "released");
  });
  // The lock comes before the database's writer, as everywhere.
  const answering: RunPullRequestPolicy["Service"]["answering"] = (save) =>
    syncLocked().pipe(Effect.andThen(save), sql.withTransaction, marksLock.withPermits(1));

  /** The branches that only one of a run's workers or their helpers works on. */
  const readRunBranches = Effect.fnUntraced(function* (access: PullRequestAccess) {
    const own = (yield* readRunThreads(sql)).filter(({ ownsBranch }) => ownsBranch);
    if (own.length === 0) return [];
    const projectIds = yield* access.projectIds;
    return own.filter(({ projectId }) => projectIds.includes(projectId));
  });

  const readGitFacts = Effect.fnUntraced(function* (
    { cwd }: PullRequestAccess,
    remote: string,
    { runId, host, repository }: Row,
  ) {
    // Without a confirmed Ready, nobody has seen that this head is what was let go.
    const released = yield* sql<{ readonly number: number; readonly headSha: string }>`
      SELECT number, head_sha AS "headSha" FROM initiative_run_pull_requests
      WHERE state = 'released' AND ready_at IS NOT NULL AND head_sha IS NOT NULL
        AND host = ${host} AND repository = ${repository}
    `.pipe(NodeSqliteClient.readOnly);
    const [run] = yield* sql<{ readonly defaultBranch: string | null }>`
      SELECT default_branch AS "defaultBranch" FROM initiative_runs WHERE run_id = ${runId}
    `.pipe(NodeSqliteClient.readOnly);
    const branches = yield* sql<{ readonly branch: string }>`
      SELECT DISTINCT head_branch AS "branch" FROM initiative_run_pull_requests
      WHERE state = 'released' AND head_branch IS NOT NULL
        AND host = ${host} AND repository = ${repository}
    `.pipe(NodeSqliteClient.readOnly);
    return {
      released: new Set(branches.map(({ branch }) => branch)),
      accepted: released.map(({ headSha }) => headSha),
      approvedBelow: ({ belowNumbers }: Row) =>
        released.flatMap(({ number, headSha }) => (belowNumbers.includes(number) ? headSha : [])),
      defaultBranch:
        (yield* git.resolveDefaultBranchName(cwd, remote)) ?? run?.defaultBranch ?? null,
    };
  });

  const hasOpenRun: RunPullRequestPolicy["Service"]["hasOpenRun"] = (threadId) =>
    Effect.map(
      runs.forThread(threadId),
      (found) => found !== null && found.run.state !== "finished",
    );

  const startedFrom: RunPullRequestPolicy["Service"]["startedFrom"] = Effect.fn(
    "RunPullRequestPolicy.startedFrom",
  )(function* (threadId) {
    const found = yield* runs.forThread(threadId);
    if (found === null || found.run.state === "finished") return null;
    const [task] = yield* sql<{
      readonly workerId: string;
      readonly updates: string | null;
      readonly buildsOn: string | null;
    }>`
      WITH RECURSIVE above(thread_id) AS (
        SELECT ${threadId}
        UNION
        SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
        FROM above JOIN orchestration_v2_projection_threads t ON t.thread_id = above.thread_id
        WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
      SELECT t.worker_thread_id AS "workerId", p.rework_pr_json AS "updates",
        p.base_pr_json AS "buildsOn"
      FROM initiative_tasks t
      JOIN initiative_task_plans p
        ON p.coordinator_thread_id = t.coordinator_thread_id AND p.task_id = t.task_id
      WHERE t.coordinator_thread_id = ${found.initiativeId}
        AND t.worker_thread_id IN (SELECT thread_id FROM above)
        AND (p.rework_pr_json IS NOT NULL OR p.base_pr_json IS NOT NULL)
      ORDER BY p.rework_pr_json IS NULL, t.worker_thread_id <> ${threadId}
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    if (task === undefined) return null;
    return {
      updates: yield* decodeSavedPullRequest(task.updates),
      buildsOn: task.workerId === threadId ? yield* decodeSavedPullRequest(task.buildsOn) : null,
      pullRequests: yield* runs.pullRequests(found.run.runId),
    };
  });

  const join: RunPullRequestPolicy["Service"]["join"] = (input) =>
    runs
      .joinPullRequest({
        ...input,
        headBranch: input.headBranch ?? undefined,
        host: withPort(input),
      })
      .pipe(Effect.retry({ times: 3 }));

  /** Whether it is of the same repository. */
  const isBeside =
    ({ host, repository, number, url }: PullRequestAccess) =>
    (row: Row) =>
      isSamePullRequest({ ...row, number }, { host, repository, number, url });
  /** What runs hold in the repository. */
  const readHeld = (access: PullRequestAccess) =>
    Effect.map(runs.held(), (rows) => rows.filter(isBeside(access)));

  /**
   * All that is saved of what a check goes by, without what polling changes. Too much in here only
   * costs another check, and too little lets a write go through that should have been stopped.
   */
  const readFacts = Effect.fnUntraced(
    function* (access: PullRequestAccess, caller: PullRequestCaller) {
      const called = caller.kind === "thread" ? yield* runs.forThread(caller.threadId) : null;
      const saved: Array<unknown> = [called?.run.state];
      const doors = [];
      const open = yield* sql<{ readonly id: ThreadId }>`
        SELECT coordinator_thread_id AS "id" FROM initiative_runs
        WHERE state <> 'finished' ORDER BY run_id
      `;
      for (const { id } of open) {
        const run = (yield* runs.current(id))!;
        const { decisions, pullRequests } = yield* readInterviewFacts(sql, runs, run);
        const rows = pullRequests.filter(isBeside(access));
        if (rows.length === 0) continue;
        saved.push(run.runId, run.state, run.round, run.defaultBranch);
        for (const row of rows) {
          const { number, state, releasedAt, headBranch, baseBranch, headSha } = row;
          saved.push(number, state, releasedAt, row.readyAt !== null, headBranch, baseBranch);
          saved.push(headSha, row.earlierHeads, row.belowNumbers);
          // The user's own click changes these.
          if (caller.kind !== "user") saved.push(row.userReadied, row.notDraft);
        }
        for (const decision of decisions) {
          if (!isOneWayDoor(decision)) continue;
          const touched = touchedByDecision(decision, rows).map(({ number }) => number);
          if (touched.length === 0) continue;
          const { decisionId, answer, answeredAt } = decision;
          doors.push({
            decisionId,
            key: doorKey(decision),
            version: decisionVersion(decision),
            isOpen: isOpenDoor(decision, run.round),
            touched,
            answer,
            answeredAt,
          });
        }
      }
      const threads = open.length === 0 ? [] : yield* readRunThreads(sql);
      const branches = threads
        .filter(({ ownsBranch }) => ownsBranch)
        .map(({ threadId, projectId, branch }) => ({ threadId, projectId, branch }));
      return { saved, doors, branches };
    },
    (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
    Effect.catchCause((cause) =>
      Effect.as(Effect.logWarning("could not read what autonomous runs hold", cause), null),
    ),
  );

  /**
   * What a run holds of what the action touches. With `stopEarly` it ends at the first that it
   * finds, which is enough to refuse.
   */
  const landingOf = Effect.fn("RunPullRequestPolicy.landingOf")(function* (
    access: PullRequestAccess,
    {
      action,
      caller,
      stackNumbers = [],
      stopEarly,
    }: {
      readonly action: HeldAction;
      readonly caller?: PullRequestCaller;
      readonly stackNumbers?: ReadonlyArray<number> | undefined;
      readonly stopEarly: boolean;
    },
  ) {
    let unreadable = false;
    let unreadableDetail: string | null = null;
    const attempt = <A, E>(read: Effect.Effect<A, E>) =>
      read.pipe(
        Effect.catch((error) => {
          unreadable = true;
          if (isHeldCommitsError(error)) unreadableDetail = error.message;
          return Effect.logWarning("could not check a pull request against autonomous runs", {
            error,
          }).pipe(Effect.as(null));
        }),
      );
    const lands = new Set<Row>();
    let into: ReadonlyArray<Row> = [];
    let seen: ProviderChangeRequestDetail | null = null;
    let checkedHead: string | undefined;
    const byNumber = (left: Row, right: Row) => left.number - right.number;
    const isSelf = ({ number }: Row) => number === access.number;
    const landing = (): Landing => ({
      self: [...lands].filter(isSelf),
      lands: [...lands].toSorted(byNumber),
      into: into.filter((row) => !lands.has(row)).toSorted(byNumber),
      unreadable,
      unreadableDetail,
      seen,
      checkedHead,
    });

    const { host, repository } = access;
    const within = caller === undefined ? undefined : withinOf(caller);
    yield* attempt(caller === undefined ? syncHolds : syncFor(caller));
    const held = [
      ...((yield* attempt(readHeld(access))) ?? []),
      ...(within === undefined
        ? []
        : ((yield* attempt(readUnsynced(within.initiativeId))) ?? []).filter(isBeside(access))),
    ];
    for (const row of held.filter(isSelf)) lands.add(row);
    if (lands.size > 0 && (stopEarly || action === "ready")) return landing();
    const branches = lands.size > 0 ? [] : ((yield* attempt(readRunBranches(access))) ?? []);
    if (branches.length === 0 && (action === "ready" || held.length === 0)) return landing();
    const landNumbers = (numbers: ReadonlyArray<number>) => {
      for (const row of held) if (numbers.includes(row.number)) lands.add(row);
    };
    if (action !== "ready") landNumbers(stackNumbers);
    if (stopEarly && lands.size > 0) return landing();

    seen = yield* attempt(access.read);
    if (seen === null) return landing();
    const { headBranch, baseBranch, headSha, isDraft } = seen;
    const fork = isFromFork(seen, repository);
    const worker = fork ? undefined : branches.find(({ branch }) => branch === headBranch);
    if (worker !== undefined) {
      const joined = yield* attempt(
        join({
          threadId: worker.threadId,
          projectId: access.projectId,
          host,
          repository,
          number: access.number,
          url: seen.url,
          headBranch,
          baseBranch,
          notDraft: isDraft === false,
        }),
      );
      if (joined?.state === "held") lands.add(joined);
      if (stopEarly && lands.size > 0) return landing();
    }
    if (action === "ready" || held.length === 0) return landing();

    const bases = [baseBranch];
    const landsStack = access.landsLayersBelow || stackNumbers.length > 0;
    if (landsStack) {
      const stack = yield* attempt(access.stack);
      if (stack !== null) bases.push(stack.base);
      if (access.landsLayersBelow) {
        const layers = stack?.layers ?? [];
        const top = layers.findIndex(({ number }) => number === access.number);
        landNumbers(
          layers.slice(0, top + 1).flatMap(({ number, state }) => (state === "open" ? number : [])),
        );
      }
    }
    into = held.filter(
      (row) =>
        !lands.has(row) &&
        row.seenState !== "merged" &&
        row.headBranch !== null &&
        bases.includes(row.headBranch),
    );
    if (stopEarly && touchedBy(landing()).length > 0) return landing();

    const others = held.filter((row) => !lands.has(row) && !into.includes(row));
    if (others[0] === undefined) return landing();
    const { remoteName } = access;
    const facts =
      remoteName === null ? null : yield* attempt(readGitFacts(access, remoteName, others[0]));
    const headRefOf = sourceControlDefinitions.get(access.kind).changeRequestHeadRef;
    const isMerged = seen.state === "merged";
    // A host may delete the branch of a merged one.
    const ref =
      fork || (isMerged && headRefOf !== undefined)
        ? headRefOf?.(access.number)
        : `refs/heads/${headBranch}`;
    if (remoteName === null || !facts?.defaultBranch || ref === undefined) {
      unreadable = true;
      return landing();
    }
    const found = yield* attempt(
      containsHeld({
        cwd: access.cwd,
        remote: remoteName,
        head: { ref, sha: headSha ?? undefined },
        isMerged,
        defaultBranch: facts.defaultBranch,
        accepted: facts.accepted,
        approvedBelow: facts.approvedBelow,
        released: facts.released,
        held: others,
        base: into.length > 0 && !landsStack ? baseBranch : undefined,
        headRefOf,
      }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git)),
    );
    if (found !== null) checkedHead = headSha ?? undefined;
    for (const row of found ?? []) lands.add(row);
    return landing();
  });

  const readRunState = (caller: PullRequestCaller) =>
    caller.kind === "thread"
      ? runs.forThread(caller.threadId).pipe(
          Effect.map((found) => found?.run.state ?? null),
          Effect.orElseSucceed(() => "unreadable" as const),
        )
      : Effect.succeed(null);

  const readName = Effect.fnUntraced(function* (initiativeId: ThreadId) {
    const [thread] = yield* sql<{ readonly title: string }>`
      SELECT json_extract(payload_json, '$.title') AS "title"
      FROM orchestration_v2_projection_threads WHERE thread_id = ${initiativeId}
    `.pipe(NodeSqliteClient.readOnly);
    return thread?.title ?? "";
  });

  const initiativesOf = (rows: ReadonlyArray<Row>) =>
    distinct(rows.map(({ coordinatorThreadId }) => coordinatorThreadId));

  /** Refuses when its run let go of it, but T3 couldn't yet mark ready what the interview covered. */
  const leftDraftRefusal = ({ host, repository, number, url }: PullRequestAccess) =>
    sql<{ readonly host: string; readonly repository: string; readonly url: string }>`
      SELECT host, repository, url FROM initiative_run_pull_requests
      WHERE state = 'released' AND ready_at IS NULL AND number = ${number}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) =>
        rows.some((row) => isSamePullRequest({ ...row, number }, { host, repository, number, url }))
          ? LEFT_DRAFT
          : null,
      ),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("could not check whether a run's pull request is still a draft", {
            error,
          }),
          RUN_UNREAD,
        ),
      ),
    );

  /** Why the action is refused, or null when it may go through. */
  const refusalOf = Effect.fnUntraced(function* (
    {
      access,
      action,
      caller,
      confirmHeld,
    }: {
      readonly access: PullRequestAccess;
      readonly action: HeldAction;
      readonly caller: PullRequestCaller;
      readonly confirmHeld: boolean;
    },
    landing: Landing,
  ) {
    if (action === "ready" && caller.kind !== "user" && caller.kind !== "server") {
      const refusal = yield* leftDraftRefusal(access);
      if (refusal !== null) return refusal;
    }
    const held = heldBy(landing);
    const decision = decide({
      action,
      caller: caller.kind,
      confirmHeld,
      held,
      runState: held === "self" ? null : yield* readRunState(caller),
    });
    const ending = caller.kind === "workflow" ? "" : GO_ON;
    switch (decision) {
      case "allow":
      case "note":
        return null;
      case "held":
        return `Nothing was changed. This PR belongs to an autonomous run and can't be marked ready or merged until the user has finished its interview.${ending}`;
      case "lands-held": {
        const { lands, into } = landing;
        return lands.length > 0
          ? `Nothing was changed. This would also land ${namesOf(lands)}, ${waits(lands)}${ending}`
          : `Nothing was changed. This would merge into the branch of ${namesOf(into)}, ${waits(into)}${ending}`;
      }
      case "during-run":
        return `Nothing was changed. Nothing is merged or marked ready while this initiative's autonomous run is going.${ending}`;
      case "unread":
        return landing.unreadableDetail === null
          ? RUN_UNREAD
          : `Nothing was changed. ${landing.unreadableDetail} An autonomous run may hold it, so T3 can't tell what this would land. The user can still do it in T3.${ending}`;
      case "confirm-held": {
        const names = yield* Effect.forEach(initiativesOf(touchedBy(landing)), (id) =>
          Effect.map(readName(id).pipe(Effect.orElseSucceed(() => "")), (name) => `"${name}"`),
        );
        return `This pull request waits for the interview${names.length > 1 ? "s" : ""} of ${listOf(names)}. Open it in an up-to-date app to confirm.`;
      }
      case "confirm-unread":
        return `T3 couldn't check whether this belongs to an autonomous run. Open it in an up-to-date app to confirm.`;
    }
  });

  /** The one-way doors that the user approves with these, or why that isn't possible. */
  const passDoors = (
    rows: ReadonlyArray<Row>,
    covers: Covers,
    confirmed?: ReadonlyArray<PullRequestConfirmedDecision>,
  ): Effect.Effect<Pick<Checked, "approved" | "covered" | "refusal">> =>
    readDoors(sql, runs, rows).pipe(
      Effect.map((doors) => {
        const covered = doors.map(({ decision }) => doorKey(decision));
        const approved = doors.filter(({ isOpen }) => isOpen);
        const unseen = approved.filter((door) => !isShown(door, confirmed));
        const later = doors.filter(
          (door) => !door.isOpen && !covers(door.decision, rows) && !isShown(door, confirmed),
        );
        const listed = (some: typeof doors) =>
          listOf(some.map(({ decision }) => `"${decision.question}"`));
        if (unseen.length === 0) {
          const refusal = `Nothing was changed. ${listed(later)} came up meanwhile, and this waits for it. Finish the interview first.`;
          return { approved, covered, refusal: later.length === 0 ? null : refusal };
        }
        const names = listed(unseen);
        return {
          approved: [],
          covered: [],
          refusal: `Nothing was changed. This would approve ${names}, which you haven't answered yet. ${
            confirmed === undefined
              ? "Use the button in an up-to-date app, which shows what you approve, or answer in the interview first."
              : "Try again to look at it, or answer in the interview first."
          }`,
        };
      }),
      Effect.catch((error) =>
        Effect.as(
          Effect.logWarning("could not read an autonomous run's one-way doors", { error }),
          {
            approved: [],
            covered: [],
            refusal: RUN_UNREAD,
          },
        ),
      ),
    );

  /**
   * Saves what the user wants before `send` can change anything, since T3 may stop before the
   * host answers. The earlier marks come back only when nothing was sent, or when the host says
   * that nothing happened.
   */
  const noting = <A, E, R>(
    {
      access,
      operation,
      action,
      checked: { seen, changes },
      covered,
      write,
      isCurrent,
    }: {
      readonly access: PullRequestAccess;
      readonly operation: string;
      readonly action: HeldAction;
      readonly checked: Checked;
      readonly covered: ReadonlySet<string>;
      readonly write: Write;
      readonly isCurrent: Effect.Effect<boolean>;
    },
    send: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | PullRequestOperationError, R> => {
    if (changes.length === 0) return send;
    const rows = changes.map(({ row }) => row);
    const refuse = (detail: string, cause?: unknown) =>
      new PullRequestOperationError({
        operation,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const clicksBefore = rows.map((row) => [nameOf(row), mergeClicks.get(nameOf(row))] as const);
    const begin = Effect.gen(function* () {
      if (!(yield* isCurrent)) {
        write.stopped = "changed";
        return yield* refuse(RUN_UNREAD);
      }
      yield* saveMarks(changes);
    }).pipe(
      sql.withTransaction,
      Effect.tap(() =>
        Effect.sync(() => {
          for (const { row, marks } of changes) {
            acting.set(nameOf(row), [...(acting.get(nameOf(row)) ?? []), covered]);
            if (marks.userMerged != null) mergeClicks.set(nameOf(row), access.number);
          }
        }),
      ),
      marksLock.withPermits(1),
      Effect.mapError((cause) =>
        cause._tag === "PullRequestOperationError"
          ? cause
          : refuse("T3 couldn't save your choice, so nothing was changed. Try again.", cause),
      ),
    );
    const end = Effect.sync(() => {
      for (const name of rows.map(nameOf)) {
        const left = (acting.get(name) ?? []).filter((click) => click !== covered);
        if (left.length > 0) acting.set(name, left);
        else acting.delete(name);
      }
    });
    const putBack = Effect.gen(function* () {
      if (write.isSent || write.stopped === null) {
        const now = yield* access.read.pipe(
          Effect.timeout("30 seconds"),
          Effect.orElseSucceed(() => null),
        );
        if (now !== null && happened(action, seen, now)) return;
      }
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const saved = yield* runs.held();
            yield* saveMarks(
              // One that was let go and held again meanwhile keeps none of what was before.
              rows.flatMap(({ userReadied, userMerged, ...row }) =>
                saved.some(
                  (other) => nameOf(other) === nameOf(row) && other.releasedAt === row.releasedAt,
                )
                  ? { row: { ...row, userReadied, userMerged }, marks: { userReadied, userMerged } }
                  : [],
              ),
            );
          }),
        )
        .pipe(marksLock.withPermits(1));
      for (const [name, clicked] of clicksBefore) {
        if (clicked === undefined) mergeClicks.delete(name);
        else mergeClicks.set(name, clicked);
      }
    });
    const finish = (exit: Exit.Exit<A, E>) =>
      (Exit.isFailure(exit) && !lostContact(exit.cause) ? putBack : Effect.void).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.andThen(noteChanged(rows)),
        Effect.andThen(end),
      );
    return Effect.uninterruptibleMask((restore) =>
      Effect.andThen(begin, restore(send).pipe(Effect.onExit(finish))),
    );
  };

  /** A draft again, or no auto-merge any more: what the user allowed before is used up. */
  const forgetMarks = Effect.fnUntraced(
    function* (
      access: PullRequestAccess,
      action: PullRequestAction,
      stackNumbers: ReadonlyArray<number> | undefined,
    ) {
      if (action !== "draft" && action !== "disable-auto-merge") return;
      const held = yield* readHeld(access);
      const seenAt = DateTime.formatIso(yield* DateTime.now);
      const changes =
        action === "draft"
          ? held
              .filter(({ number }) => number === access.number)
              .map((row) => ({
                row,
                marks: {
                  userReadied: false,
                  notDraft: false,
                  seenDraft: true,
                  seenAt: row.seenAt === null ? null : seenAt,
                },
              }))
          : held.some(({ userMerged }) => userMerged === "auto-merge")
            ? (yield* landingOf(access, {
                action: "enable-auto-merge",
                stackNumbers,
                stopEarly: false,
              })).lands
                .filter(({ userMerged }) => userMerged === "auto-merge")
                .map((row) => ({ row, marks: { userMerged: null } }))
            : [];
      if (changes.length === 0) return;
      yield* saveMarks(changes).pipe(
        Effect.andThen(noteChanged(changes.map(({ row }) => row))),
        marksLock.withPermits(1),
      );
    },
    Effect.ignoreCause({ log: true }),
  );

  const recordUndo: RunPullRequestPolicy["Service"]["recordUndo"] = (
    row,
    undo,
    isDone,
    of = row,
  ) => {
    const isDraft = undo === "draft";
    const { key, failed } = undoProblem(undo, of);
    const done = isDraft
      ? `T3 returned pull request #${of.number} to draft`
      : `T3 turned off auto-merge for pull request #${of.number}`;
    return runs.record({
      threadId: null,
      runId: row.runId,
      source: "t3",
      kind: "problem",
      key,
      question: isDone ? done : failed,
      reason: isDone
        ? "It rests on a one-way door that came up later. Answer that first."
        : isDraft
          ? "It looks ready, but it still waits for the interview."
          : "It may merge itself before you have finished the interview.",
      important: false,
      pullRequestKey: keyOf(row),
    });
  };

  /** Undoes what the host shows of a write that is no longer allowed. Null when there is nothing. */
  const takeBack = Effect.fnUntraced(function* (
    access: PullRequestAccess,
    effects: ReadonlyArray<HeldAction>,
    rows: ReadonlyArray<Row>,
    /** Whether the host took it, or may have. */
    isTaken: boolean,
    /** Whether an earlier request of it was sent, which may have merged it. */
    isPartSent: boolean,
  ) {
    const read = access.read.pipe(
      Effect.timeout("30 seconds"),
      Effect.orElseSucceed(() => null),
    );
    const perRun = [...new Map(rows.map((row) => [row.runId, row])).values()];
    const lands = effects.some((effect) => effect !== "ready");
    const noteMerged = Effect.forEach(
      perRun,
      (row) =>
        runs.record({
          threadId: null,
          runId: row.runId,
          source: "t3",
          kind: "problem",
          ...mergedProblem(access),
          ...(isTaken ? { reason: "A one-way door came up while T3 was merging it." } : {}),
          important: true,
          pullRequestKey: keyOf(row),
        }),
      { discard: true },
    );
    const isLeft = (undo: Undo, seen: ProviderChangeRequestDetail) =>
      isUndoLeft(undo, seen, access.hasAutoMerge);
    const now = yield* read;
    if (now?.state === "merged" && lands && (isTaken || isPartSent)) yield* noteMerged;
    const undos = [
      ...(lands ? (["disable-auto-merge"] as const) : []),
      ...(effects.includes("ready") ? (["draft"] as const) : []),
    ].filter((undo) => now === null || isLeft(undo, now));
    if (undos.length === 0) return null;
    let isDone = true;
    for (const undo of undos) {
      const isSent = yield* access.undo(undo).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.as(Effect.logWarning("could not undo a write to a held change", { error }), false),
        ),
      );
      // Its answer may be lost, and a place in the merge queue can outlast it.
      const after = yield* read;
      if (after?.state === "merged") {
        yield* noteMerged;
        isDone = false;
      } else if (after === null ? !isSent : isLeft(undo, after)) {
        isDone = false;
        for (const row of perRun) yield* recordUndo(row, undo, false, access);
      }
    }
    return isDone ? "T3 undid this." : "T3 couldn't undo this.";
  });

  /**
   * The one way for a write that can show or land held work. A full check decides whether it may
   * go on. Right before the host gets it, and once the host is done with it, what is saved is only
   * compared with what it was before that check. Anything else needs a check again.
   */
  const guarded = Effect.fnUntraced(
    function* <A, E, R>(
      input: {
        readonly access: PullRequestAccess;
        readonly caller: PullRequestCaller;
        readonly operation: string;
        readonly action: HeldAction;
        readonly claim?: Effect.Effect<boolean> | undefined;
        /** What the host may have done once it got this. */
        readonly effects: ReadonlyArray<HeldAction>;
        readonly check: (covers: Covers) => Effect.Effect<Checked>;
      },
      send: (
        checkedHead: string | undefined,
        maySend: Effect.Effect<boolean>,
      ) => Effect.Effect<A, E, R>,
    ) {
      const { access, caller, operation, action, claim } = input;
      const refuse = (detail: string) => new PullRequestOperationError({ operation, detail });
      const read = readFacts(access, caller);
      const look = syncFor(caller).pipe(Effect.ignoreCause({ log: true }), Effect.andThen(read));
      type Facts = Effect.Success<typeof read>;
      /** From before the last full check, so that what changed during it is noticed too. */
      let known = yield* look;
      const first = yield* input.check((decision, rows) =>
        (known?.doors ?? []).some(
          ({ key, isOpen, touched }) =>
            !isOpen &&
            key === doorKey(decision) &&
            rows.some(({ number }) => touched.includes(number)),
        ),
      );
      if (first.refusal !== null) return yield* refuse(first.refusal);
      // What the user agreed to stays what it was at the click.
      const covered = new Set(first.covered);
      const approved = new Set<string>(first.approved.map(({ decision }) => decision.decisionId));
      const asked = new Set(first.rows.map(holdOf));
      const isSame = (one: Facts, other: Facts) => {
        const branch = first.seen?.headBranch;
        const textOf = ({ saved, doors, branches }: NonNullable<Facts>) =>
          JSON.stringify([
            saved,
            // Its own approval is no change.
            doors.map(({ answer, answeredAt, isOpen, ...door }) =>
              approved.has(door.decisionId) && answer !== "change"
                ? door
                : { ...door, isOpen, answer, answeredAt },
            ),
            branches.filter((own) => branch === undefined || own.branch === branch),
          ]);
        return one !== null && other !== null && textOf(one) === textOf(other);
      };
      const isCurrent = Effect.map(read, (now) => isSame(known, now));
      const checkAgain = Effect.map(
        input.check((decision) => covered.has(doorKey(decision))),
        (again): Checked => {
          const unasked = again.rows.filter((row) => !asked.has(holdOf(row)));
          const refusal =
            unasked.length > 0
              ? `Nothing was changed. ${namesOf(unasked)} came to wait for an interview meanwhile. Try again.`
              : again.unreadable
                ? RUN_UNREAD
                : null;
          return { ...again, refusal: again.refusal ?? refusal };
        },
      );
      const write: Write = { isSent: false, isPartSent: false, stopped: null };
      // Local and quick, as it runs while the host's request waits for nothing else.
      const compare: Effect.Effect<Write["stopped"]> = Effect.gen(function* () {
        if (!(yield* isCurrent)) return "changed";
        const within = withinOf(caller);
        if (within !== undefined && !(yield* within.mayGoOn)) return "declined";
        return claim === undefined || write.isSent || (yield* claim) ? null : "declined";
      });
      const maySend = Effect.gen(function* () {
        if (write.stopped !== null) return false;
        write.isPartSent = write.isSent;
        write.stopped = yield* claim === undefined
          ? compare
          : sql
              .withTransaction(compare)
              .pipe(
                Effect.catch((error) =>
                  Effect.as(
                    Effect.logWarning("could not claim a merge", { error }),
                    "declined" as const,
                  ),
                ),
              );
        write.isSent ||= write.stopped === null;
        return write.stopped === null;
      }).pipe(Effect.uninterruptible);
      const attempt = (checked: Checked) => {
        write.stopped = null;
        return noting(
          { access, operation, action, checked, covered, write, isCurrent },
          send(checked.checkedHead ?? first.checkedHead, maySend).pipe(
            Effect.tap(() =>
              checked.approved.length === 0
                ? Effect.void
                : answering(approveDoors(sql, runs, checked.approved)).pipe(
                    Effect.ignoreCause({ log: true }),
                  ),
            ),
          ),
        );
      };
      /** What it would be refused for now that the host got it, or null. */
      const recheck = Effect.gen(function* () {
        const found = new Map(first.rows.map((row) => [holdOf(row), row]));
        for (let looks = 0; ; looks += 1) {
          const now = yield* look;
          if (isSame(known, now)) return null;
          const again =
            now === null || looks === LOOKS ? { refusal: RUN_UNREAD, rows: [] } : yield* checkAgain;
          for (const row of again.rows) found.set(holdOf(row), row);
          if (again.refusal !== null) {
            return { refusal: again.refusal, rows: [...found.values()] };
          }
          known = now;
        }
      });
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let exit = yield* Effect.exit(restore(attempt(first)));
          for (
            let looks = 1;
            write.stopped === "changed" && !write.isSent && Exit.isFailure(exit);
            looks += 1
          ) {
            if (looks === LOOKS) return yield* refuse(RUN_UNREAD);
            known = yield* restore(look);
            const again = yield* restore(checkAgain);
            if (again.refusal !== null) return yield* refuse(again.refusal);
            const head = first.seen?.headSha;
            if (head != null && again.seen != null && again.seen.headSha !== head)
              return yield* refuse(MORE_COMMITS);
            exit = yield* Effect.exit(restore(attempt(again)));
          }
          const found = write.isSent || Exit.isSuccess(exit) ? yield* recheck : null;
          const undone =
            found === null
              ? null
              : yield* takeBack(
                  access,
                  input.effects,
                  found.rows,
                  Exit.isSuccess(exit) || lostContact(exit.cause),
                  write.isPartSent,
                ).pipe(
                  Effect.catchCause((cause) =>
                    Effect.as(Effect.logWarning(cause), "T3 couldn't tell whether it undid this."),
                  ),
                );
          const isHalfDone = write.stopped !== null && write.isSent && Exit.isFailure(exit);
          const halfDone = operation === "runAction" ? HALF_DONE : HALF_POSTED;
          const done = [undone ?? [], isHalfDone ? halfDone : []].flat().join(" ");
          if (found !== null && done !== "") {
            const unchanged =
              /^Nothing was (?:changed|sent)\. |, so nothing was changed\. Try again/u;
            return yield* refuse(`${done} ${found.refusal.replace(unchanged, "")}`);
          }
          if (isHalfDone) return yield* refuse(halfDone);
          return yield* exit;
        }),
      );
    },
    (write, { access }) => exclusively(access, write),
  );

  const authorize: RunPullRequestPolicy["Service"]["authorize"] = Effect.fnUntraced(
    function* (input, send) {
      const { access, caller, confirmHeld, confirmedDecisions, stackNumbers } = input;
      const action = heldAction(input.action);
      if (action === null) {
        const sent = send(undefined, withinOf(caller)?.mayGoOn ?? Effect.succeed(true));
        // The watch saves its own draft in the same look. Marking it changed would discard that look.
        if (input.action === "draft" && caller.kind === "server") return yield* sent;
        return yield* sent.pipe(Effect.tap(() => forgetMarks(access, input.action, stackNumbers)));
      }
      const check = Effect.fnUntraced(function* (covers: Covers) {
        const landing = yield* landingOf(access, {
          action,
          caller,
          stackNumbers,
          stopEarly: caller.kind !== "user" || !confirmHeld,
        });
        const detail = yield* refusalOf({ access, action, caller, confirmHeld }, landing);
        const doors =
          detail === null && caller.kind === "user"
            ? yield* passDoors(landing.lands, covers, confirmedDecisions)
            : { approved: [], covered: [], refusal: detail };
        const marks: Marks =
          action === "ready"
            ? { userReadied: true }
            : { userMerged: action === "merge" ? "merge" : "auto-merge" };
        const changed = action === "ready" ? landing.self : landing.lands;
        return {
          ...doors,
          rows: action === "ready" ? landing.self : touchedBy(landing),
          changes: caller.kind === "user" ? changed.map((row) => ({ row, marks })) : [],
          seen: landing.seen,
          checkedHead: landing.checkedHead,
          unreadable: landing.unreadable,
        };
      });
      return yield* guarded({ ...input, action, effects: [action], check }, send);
    },
  );

  const check: RunPullRequestPolicy["Service"]["check"] = Effect.fnUntraced(function* ({
    access,
    caller,
    operation,
    ...input
  }) {
    const action = heldAction(input.action);
    if (action === null) return;
    const landing = yield* landingOf(access, { action, stopEarly: true });
    const detail = yield* refusalOf({ access, action, caller, confirmHeld: false }, landing);
    if (detail !== null) return yield* new PullRequestOperationError({ operation, detail });
  });

  const authorizeText: RunPullRequestPolicy["Service"]["authorizeText"] = Effect.fnUntraced(
    function* (input, send) {
      const { access, caller, title, operation } = input;
      const commands = textCommandsIn(
        access.kind,
        input.texts.flatMap((text) => text ?? []),
      );
      const { draftTitle } = sourceControlDefinitions.get(access.kind);
      const endsDraft =
        title !== undefined && draftTitle !== undefined && !draftTitle.pattern.test(title);
      if (commands.length === 0 && !endsDraft) return yield* send;
      const merge = commands.find(({ action }) => action === "enable-auto-merge");
      const ready = commands.find(({ action }) => action === "ready");
      const stopEarly = caller.kind !== "user";
      /** Editing the title of one that is ready already marks nothing. Later it may be our own doing. */
      let isReadyAlready: boolean | undefined;
      const isReadyNow = Effect.gen(function* () {
        isReadyAlready ??=
          ready === undefined &&
          (yield* access.read.pipe(Effect.orElseSucceed(() => null)))?.isDraft === false;
        return isReadyAlready;
      });
      const check = Effect.fnUntraced(function* (covers: Covers) {
        const merged =
          merge === undefined
            ? null
            : yield* landingOf(access, { action: "enable-auto-merge", stopEarly });
        const readied =
          ready === undefined && !endsDraft
            ? null
            : yield* landingOf(access, { action: "ready", stopEarly });
        const lands = merged?.lands ?? [];
        const checked = {
          rows: [...(merged === null ? [] : touchedBy(merged)), ...(readied?.self ?? [])],
          approved: [],
          covered: [],
          changes: [],
          seen: merged?.seen ?? null,
          checkedHead: undefined,
          unreadable: merged?.unreadable === true || readied?.unreadable === true,
        };
        if (caller.kind === "user") {
          const isReady = readied !== null && readied.self.length > 0 && (yield* isReadyNow);
          const marked = isReady ? [] : (readied?.self ?? []);
          const rows = distinct([...lands, ...marked]);
          const changes = [...new Map(rows.map((row) => [holdOf(row), row])).values()].map(
            (row) => ({
              row,
              marks: {
                ...(merged === null ? {} : { userMerged: "auto-merge" as const }),
                ...(marked.length > 0 && row.number === access.number ? { userReadied: true } : {}),
              },
            }),
          );
          // Text can't show what it would approve.
          const passed = yield* passDoors(rows, covers);
          return { ...checked, ...passed, rows: [...(merged?.into ?? []), ...rows], changes };
        }
        const refusalFor = (action: HeldAction, landing: Landing) =>
          refusalOf({ access, action, caller, confirmHeld: false }, landing);
        for (const [found, landing] of [
          [merge, merged],
          [ready, readied],
        ] as const) {
          if (found === undefined || landing === null) continue;
          const detail = yield* refusalFor(found.action, landing);
          if (detail === null) continue;
          return {
            ...checked,
            refusal: landing.self.length > 0 ? refusedText(found.command) : detail,
          };
        }
        if (!endsDraft || readied === null) return { ...checked, refusal: null };
        if (readied.self.some(({ userReadied, notDraft }) => !userReadied && !notDraft)) {
          return {
            ...checked,
            refusal: `Nothing was changed. This PR belongs to an autonomous run and stays a draft, so its title has to keep "${draftTitle!.prefix}".`,
          };
        }
        if (readied.self.length > 0) return { ...checked, refusal: null };
        if (readied.unreadable) return { ...checked, refusal: RUN_UNREAD };
        const detail = yield* refusalFor("ready", readied);
        return { ...checked, refusal: detail === null || (yield* isReadyNow) ? null : detail };
      });
      return yield* guarded(
        {
          access,
          caller,
          operation,
          action: merge === undefined ? "ready" : "enable-auto-merge",
          effects: [
            ...(merge === undefined ? [] : (["enable-auto-merge"] as const)),
            ...(ready === undefined && !endsDraft ? [] : (["ready"] as const)),
          ],
          check,
        },
        // Hosts that act on text ask right before each post of it.
        (_, maySend) =>
          Effect.provideService(send, WriteGate.WriteGate, { ask: maySend, at: null }),
      );
    },
  );

  const opening: RunPullRequestPolicy["Service"]["opening"] = Effect.fn(
    "RunPullRequestPolicy.opening",
  )(function* ({ threadId, kind, body, headBranch, openPullRequest }) {
    const refuse = (detail: string, cause?: unknown) =>
      new PullRequestOperationError({
        operation: "create",
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const readAnswer = Effect.gen(function* () {
      const found = yield* runs.forThread(threadId);
      if (found === null || found.run.state === "finished") return "as-asked";
      const others = (yield* runs.pullRequests(found.run.runId)).filter(
        ({ state, userReadied, userMerged }) =>
          state !== "held" || userReadied || userMerged !== null,
      );
      if (others.length === 0) return "held";
      const branch = yield* headBranch;
      const ofBranch = others.filter((row) => row.headBranch !== null && row.headBranch === branch);
      if (branch === null || ofBranch.length === 0) return "held";
      const open = yield* openPullRequest(branch);
      const row = ofBranch.find(
        ({ number, url }) =>
          number === open?.number && url.toLowerCase() === open.url.toLowerCase(),
      );
      if (row === undefined) return "held";
      return row.state === "held" ? "as-it-is" : "as-asked";
    });
    const answer = yield* readAnswer.pipe(
      Effect.mapError((cause) =>
        refuse(
          "T3 couldn't check whether this belongs to an autonomous run, so the PR wasn't created. Try again.",
          cause,
        ),
      ),
    );
    if (answer !== "held") return answer;
    const [found] = textCommandsIn(kind, [body]);
    return found === undefined ? "held" : yield* refuse(refusedText(found.command));
  });

  const heldPullRequest: RunPullRequestPolicy["Service"]["heldPullRequest"] = Effect.fn(
    "RunPullRequestPolicy.heldPullRequest",
  )(function* (access, input) {
    const landing = yield* landingOf(access, { ...input, stopEarly: false });
    const lands = input.action === "ready" ? landing.self : landing.lands;
    const into = input.action === "ready" ? [] : landing.into;
    if (lands.length + into.length === 0 && !landing.unreadable) return null;
    const readInitiatives = Effect.gen(function* () {
      const doors = yield* readOpenDoors(sql, runs, lands);
      const read = Effect.fnUntraced(function* (initiativeId: ThreadId) {
        const run = yield* runs.current(initiativeId);
        const decisions = run === null ? [] : yield* runs.decisions(run.runId);
        return {
          initiativeId,
          name: yield* readName(initiativeId),
          unanswered: decisions
            .filter((decision) => run !== null && needsAnswer(decision, run.round))
            .map(({ question }) => question),
          oneWayDoors: doors.flatMap(({ version, decision }) =>
            decision.coordinatorThreadId === initiativeId
              ? [
                  {
                    id: decision.decisionId,
                    version,
                    kind: decision.kind,
                    question: decision.question,
                    choice: decision.choice,
                    reason: decision.reason,
                    undoable: decision.undoable,
                    changedTo: decision.changedTo,
                    reworkState: decision.reworkState,
                  },
                ]
              : [],
          ),
        };
      });
      return yield* Effect.forEach(initiativesOf([...lands, ...into]), read);
    });
    const initiatives = yield* readInitiatives.pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestOperationError({
            operation: "heldPullRequest",
            detail: "T3 couldn't read the autonomous run's interview. Try again.",
            cause,
          }),
      ),
    );
    const named = (rows: ReadonlyArray<Row>) =>
      [...new Map(rows.map(({ repository, number }) => [number, { repository, number }]))].map(
        ([, name]) => name,
      );
    return { initiatives, lands: named(lands), into: named(into), unchecked: landing.unreadable };
  });

  return RunPullRequestPolicy.of({
    syncHolds,
    syncHoldsOf,
    answering,
    exclusively,
    authorize,
    check,
    authorizeText,
    opening,
    startedFrom,
    hasOpenRun,
    join,
    recordUndo,
    heldPullRequest,
    mergeClickedOn: (row) => mergeClicks.get(nameOf(row)),
    unlessChanged,
  });
});

/** Belongs to the database it is given, so whoever provides that shares the result. */
export const layer = Layer.fresh(Layer.effect(RunPullRequestPolicy, make));
