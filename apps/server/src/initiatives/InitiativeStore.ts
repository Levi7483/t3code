import { ProjectId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type Initiative,
  type InitiativeDetails,
  InitiativeError,
  type InitiativeListResult,
  INITIATIVE_INSTRUCTIONS_MAX_CHARS,
  INITIATIVE_MEMORY_MAX_CHARS,
} from "@t3tools/contracts/initiative";
import type { InitiativeWorkPhase } from "@t3tools/contracts/initiativeUsage";
import type { InitiativeWorkerStage } from "@t3tools/contracts/initiativeWorkerStage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { buildCoordinatorContext, buildWorkerContext } from "./initiativeContext.ts";
import { hasOtherRunMode } from "./initiativeRunRules.ts";
import { InitiativePlanApproval } from "./InitiativePlanApproval.ts";

export type InitiativeHalt = "paused" | "archived";

export interface InitiativeMembership {
  readonly initiativeId: ThreadId;
  readonly role: "coordinator" | "worker";
  readonly halt: InitiativeHalt | null;
}

export const INITIATIVE_HALT_MESSAGES = {
  paused: "This initiative is paused. Resume it to continue.",
  archived: "This initiative is archived. Unarchive it to continue.",
} satisfies Record<InitiativeHalt, string>;

export class InitiativeStore extends Context.Service<
  InitiativeStore,
  {
    /** Whether a coordinator's new work waits for the user's approval, and then starts by itself. */
    readonly planApproval: boolean;
    /** The initiative a thread belongs to, through any chain of delegated parents. */
    readonly membershipOf: (
      threadId: ThreadId,
    ) => Effect.Effect<InitiativeMembership | null, InitiativeError>;
    /** Whether a supervised run is on, in which only the user answers this thread's questions. */
    readonly isSupervised: (threadId: ThreadId) => Effect.Effect<boolean, InitiativeError>;
    /**
     * What a session of this thread is told. A worker keeps the text of its first call, unless a
     * run has since changed who answers its questions.
     */
    readonly contextFor: (threadId: ThreadId) => Effect.Effect<
      {
        readonly role: "coordinator" | "worker";
        readonly text: string;
        readonly noNativeAgents?: true;
      } | null,
      InitiativeError
    >;
    readonly list: () => Effect.Effect<InitiativeListResult, InitiativeError>;
    readonly details: (id: ThreadId) => Effect.Effect<InitiativeDetails, InitiativeError>;
    /** Replaces the goal a failed create left behind. */
    readonly insert: (input: {
      readonly id: ThreadId;
      readonly goal: string;
    }) => Effect.Effect<void, InitiativeError>;
    readonly setInstructions: (id: ThreadId, text: string) => Effect.Effect<void, InitiativeError>;
    readonly setPaused: (id: ThreadId, paused: boolean) => Effect.Effect<void, InitiativeError>;
    /** Refuses new work while an archive waits for the running work to stop. */
    readonly setArchiving: (
      id: ThreadId,
      archiving: boolean,
    ) => Effect.Effect<void, InitiativeError>;
    /** The user's whole-file save, refused when the file changed since they read it. */
    readonly saveMemory: (input: {
      readonly id: ThreadId;
      readonly text: string;
      readonly expectedRevision: string;
    }) => Effect.Effect<void, InitiativeError>;
    /** An agent's note: adds `text`, or puts it where the exact passage `replaces` is. */
    readonly writeMemory: (input: {
      readonly id: ThreadId;
      readonly text: string;
      readonly replaces?: string | undefined;
    }) => Effect.Effect<{ readonly characters: number }, InitiativeError>;
    /**
     * Saves what kind of work a worker's run does, and since when. Repeating the last kind keeps its
     * time, and going back to an earlier one starts anew. A run with two kinds is mixed.
     */
    readonly markWork: (input: {
      readonly id: ThreadId;
      readonly workerId: ThreadId;
      readonly runId: RunId;
      readonly phase: InitiativeWorkPhase;
    }) => Effect.Effect<void, InitiativeError>;
    /** What each unfinished run reported last, and again whenever one reports something else. */
    readonly workerStages: (id: ThreadId) => Stream.Stream<ReadonlyArray<InitiativeWorkerStage>>;
    /** Removes what is saved for a deleted coordinator or worker. Safe to repeat. */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, InitiativeError>;
    /** Signals every change from when this is run, so read after it and nothing is missed. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/initiatives/InitiativeStore") {}

interface StoredInitiative {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly goal: string;
  readonly instructions: string;
  readonly pausedAt: string | null;
  readonly archiveStartedAt: string | null;
  readonly archivedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const failed = (message: string) => (cause: unknown) =>
  new InitiativeError({ reason: "failed", message, cause });

const readFailed = failed("Could not read the initiative.");
const saveFailed = failed("Could not save the initiative.");

const notFound = () =>
  new InitiativeError({ reason: "not-found", message: "Initiative not found." });

const haltOf = (
  row: Pick<StoredInitiative, "pausedAt" | "archiveStartedAt" | "archivedAt">,
): InitiativeHalt | null =>
  row.archivedAt !== null || row.archiveStartedAt !== null
    ? "archived"
    : row.pausedAt !== null
      ? "paused"
      : null;

const toInitiative = (row: StoredInitiative): Initiative => ({
  id: ThreadId.make(row.id),
  projectId: ProjectId.make(row.projectId),
  name: row.name,
  goal: row.goal,
  status: row.archivedAt !== null ? "archived" : row.pausedAt !== null ? "paused" : "active",
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const planApproval = yield* InitiativePlanApproval;
  const memoryLock = yield* KeyedLock.make<ThreadId>();
  // Subscribers re-read, so a slow one needs only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);
  const workMarks = yield* PubSub.sliding<void>(1);
  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  // Only an archive that a crash cut short is still marked when the server starts.
  yield* sql`
    UPDATE initiatives SET archive_started_at = NULL WHERE archive_started_at IS NOT NULL
  `.pipe(Effect.orDie);

  const now = Effect.map(DateTime.now, DateTime.formatIso);
  // A name of only dots, which the encoding keeps, would be another folder.
  const memoryFolder = (id: ThreadId) =>
    path.join(
      stateDir,
      "initiatives",
      /^\.+$/.test(id) ? id.replaceAll(".", "%2E") : encodeURIComponent(id),
    );
  const memoryFile = (id: ThreadId) => path.join(memoryFolder(id), "MEMORY.md");

  const readRows = (id?: ThreadId) =>
    sql<StoredInitiative>`
      SELECT i.coordinator_thread_id AS "id", t.project_id AS "projectId", t.title AS "name",
        i.goal, i.instructions, i.paused_at AS "pausedAt",
        i.archive_started_at AS "archiveStartedAt", t.archived_at AS "archivedAt",
        i.created_at AS "createdAt", i.updated_at AS "updatedAt"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      WHERE t.deleted_at IS NULL ${id === undefined ? sql`` : sql`AND t.thread_id = ${id}`}
      ORDER BY i.created_at DESC, i.coordinator_thread_id
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed));

  const readRow = Effect.fn("InitiativeStore.readRow")(function* (id: ThreadId) {
    const [row] = yield* readRows(id);
    return row ?? (yield* notFound());
  });

  const readMemory = (id: ThreadId) =>
    fileSystem.readFileString(memoryFile(id)).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(""),
      ),
      Effect.mapError(failed("Could not read MEMORY.md.")),
    );

  const revisionOf = (memory: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(memory))
      .pipe(Effect.map(Hex.encode), Effect.mapError(readFailed));

  const membershipOf: InitiativeStore["Service"]["membershipOf"] = Effect.fn(
    "InitiativeStore.membershipOf",
  )(function* (threadId) {
    // Every message send asks this, so without initiatives it stops at the first step.
    const [row] = yield* sql<
      Pick<StoredInitiative, "id" | "pausedAt" | "archiveStartedAt" | "archivedAt">
    >`
      WITH RECURSIVE family(thread_id) AS (
        SELECT ${threadId} WHERE EXISTS (SELECT 1 FROM initiatives)
        UNION
        SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
        FROM family
        JOIN orchestration_v2_projection_threads t ON t.thread_id = family.thread_id
        WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
      )
      SELECT i.coordinator_thread_id AS "id", i.paused_at AS "pausedAt",
        i.archive_started_at AS "archiveStartedAt", t.archived_at AS "archivedAt"
      FROM family
      JOIN initiatives i ON i.coordinator_thread_id = family.thread_id
      LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(readFailed));
    if (row === undefined) return null;
    const initiativeId = ThreadId.make(row.id);
    return {
      initiativeId,
      role: initiativeId === threadId ? "coordinator" : "worker",
      halt: haltOf(row),
    };
  });

  /** The autonomous run that is on, null without one. */
  const readRunMode = (id: ThreadId) =>
    sql<{ readonly goal: string; readonly supervised: number }>`
      SELECT goal, supervised FROM initiative_runs
      WHERE coordinator_thread_id = ${id} AND state IN ('first-questions', 'running')
    `.pipe(
      Effect.mapBoth({
        onFailure: readFailed,
        onSuccess: ([run]) =>
          run === undefined ? null : { goal: run.goal, supervised: run.supervised === 1 },
      }),
    );

  const isSupervised: InitiativeStore["Service"]["isSupervised"] = Effect.fn(
    "InitiativeStore.isSupervised",
  )(function* (threadId) {
    const membership = yield* membershipOf(threadId);
    if (membership === null) return false;
    return (yield* readRunMode(membership.initiativeId))?.supervised === true;
  });

  const contextFor: InitiativeStore["Service"]["contextFor"] = Effect.fn(
    "InitiativeStore.contextFor",
  )(function* (threadId) {
    const membership = yield* membershipOf(threadId);
    if (membership === null) return null;
    const { initiativeId, role } = membership;
    const input = Effect.all([readRow(initiativeId), readMemory(initiativeId)]).pipe(
      Effect.map(([row, memory]) => ({ ...row, memory })),
    );
    const run = yield* readRunMode(initiativeId);
    if (role === "coordinator") {
      const text = buildCoordinatorContext({ ...(yield* input), planApproval, run });
      return planApproval ? { role, text, noNativeAgents: true } : { role, text };
    }
    const saved = sql<{ readonly context: string }>`
      SELECT context FROM initiative_workers WHERE thread_id = ${threadId}
    `.pipe(Effect.mapError(readFailed));
    const [existing] = yield* saved;
    const isStale =
      existing !== undefined && run !== null && hasOtherRunMode(existing.context, run);
    if (existing !== undefined && !isStale) return { role, text: existing.context };
    const text = buildWorkerContext({ ...(yield* input), run });
    yield* (
      isStale
        ? sql`UPDATE initiative_workers SET context = ${text} WHERE thread_id = ${threadId}`
        : sql`
            INSERT OR IGNORE INTO initiative_workers
              (thread_id, coordinator_thread_id, context, created_at)
            VALUES (${threadId}, ${initiativeId}, ${text}, ${yield* now})
          `
    ).pipe(Effect.mapError(saveFailed));
    const [stored] = yield* saved;
    return stored === undefined ? yield* notFound() : { role, text: stored.context };
  });

  const list = Effect.fn("InitiativeStore.list")(function* () {
    return { initiatives: (yield* readRows()).map(toInitiative) };
  });

  const details = Effect.fn("InitiativeStore.details")(function* (id: ThreadId) {
    const { instructions } = yield* readRow(id);
    const memory = yield* readMemory(id);
    return { id, instructions, memory, memoryRevision: yield* revisionOf(memory) };
  });

  const insert: InitiativeStore["Service"]["insert"] = Effect.fn("InitiativeStore.insert")(
    function* ({ id, goal }) {
      const at = yield* now;
      yield* sql`
        INSERT INTO initiatives (coordinator_thread_id, goal, created_at, updated_at)
        VALUES (${id}, ${goal}, ${at}, ${at})
        ON CONFLICT (coordinator_thread_id)
        DO UPDATE SET goal = excluded.goal, updated_at = excluded.updated_at
      `.pipe(Effect.mapError(saveFailed), Effect.andThen(notifyChanged), Effect.uninterruptible);
    },
  );

  const update = Effect.fn("InitiativeStore.update")(function* (
    id: ThreadId,
    values: Record<string, string | null>,
  ) {
    const updated = yield* sql`
      UPDATE initiatives SET ${sql.update({ ...values, updated_at: yield* now })}
      WHERE coordinator_thread_id = ${id} RETURNING coordinator_thread_id
    `.pipe(
      Effect.mapError(saveFailed),
      Effect.tap((rows) => (rows.length === 0 ? Effect.void : notifyChanged)),
      Effect.uninterruptible,
    );
    if (updated.length === 0) return yield* notFound();
  });

  const setInstructions: InitiativeStore["Service"]["setInstructions"] = Effect.fn(
    "InitiativeStore.setInstructions",
  )(function* (id, text) {
    if (text.length > INITIATIVE_INSTRUCTIONS_MAX_CHARS) {
      return yield* new InitiativeError({
        reason: "too-long",
        message: "Instructions can be at most 16,000 characters.",
      });
    }
    yield* update(id, { instructions: text });
  });

  const setPaused: InitiativeStore["Service"]["setPaused"] = Effect.fn("InitiativeStore.setPaused")(
    function* (id, paused) {
      yield* update(id, { paused_at: paused ? yield* now : null });
    },
  );

  const setArchiving: InitiativeStore["Service"]["setArchiving"] = Effect.fn(
    "InitiativeStore.setArchiving",
  )(function* (id, archiving) {
    yield* update(id, { archive_started_at: archiving ? yield* now : null });
  });

  /** Reads and replaces MEMORY.md with no other write between the two. */
  const changeMemory = Effect.fn("InitiativeStore.changeMemory")(function* (
    id: ThreadId,
    change: (current: string) => Effect.Effect<string, InitiativeError>,
  ) {
    return yield* memoryLock.withLock(
      id,
      Effect.gen(function* () {
        yield* readRow(id);
        const next = yield* change(yield* readMemory(id));
        if (next.length > INITIATIVE_MEMORY_MAX_CHARS) {
          return yield* new InitiativeError({
            reason: "too-long",
            message: "MEMORY.md can be at most 100,000 characters.",
          });
        }
        yield* writeFileStringAtomically({ filePath: memoryFile(id), contents: next }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.mapError(failed("Could not save MEMORY.md.")),
          Effect.andThen(update(id, {})),
          Effect.uninterruptible,
        );
        return next;
      }),
    );
  });

  const saveMemory: InitiativeStore["Service"]["saveMemory"] = Effect.fn(
    "InitiativeStore.saveMemory",
  )(function* ({ id, text, expectedRevision }) {
    yield* changeMemory(id, (current) =>
      revisionOf(current).pipe(
        Effect.flatMap((revision) =>
          revision === expectedRevision
            ? Effect.succeed(text)
            : Effect.fail(
                new InitiativeError({
                  reason: "memory-changed",
                  message: "MEMORY.md changed since you opened it. Reload it and try again.",
                }),
              ),
        ),
      ),
    );
  });

  const writeMemory: InitiativeStore["Service"]["writeMemory"] = Effect.fn(
    "InitiativeStore.writeMemory",
  )(function* ({ id, text, replaces }) {
    const refuse = (message: string) =>
      Effect.fail(new InitiativeError({ reason: "invalid", message }));
    const next = yield* changeMemory(id, (current) => {
      if (replaces === undefined) {
        return text.trim() === ""
          ? refuse("Pass the text to save.")
          : Effect.succeed(
              current === "" || current.endsWith("\n") ? current + text : `${current}\n${text}`,
            );
      }
      const at = replaces === "" ? -1 : current.indexOf(replaces);
      if (at === -1) return refuse("MEMORY.md does not contain the passage in `replaces`.");
      if (current.lastIndexOf(replaces) !== at) {
        return refuse("The passage in `replaces` occurs more than once. Pass a longer one.");
      }
      return Effect.succeed(current.slice(0, at) + text + current.slice(at + replaces.length));
    });
    return { characters: next.length };
  });

  const markWork: InitiativeStore["Service"]["markWork"] = Effect.fn("InitiativeStore.markWork")(
    function* ({ id, workerId, runId, phase }) {
      // A provider's own helper calls T3's tools as its parent. One that outlived its turn would
      // name the kind of work of a later one, so nobody's word is taken while it runs.
      const older = yield* sql`
        WITH RECURSIVE helper(thread_id, run_id, status) AS (
          SELECT child_thread_id, run_id, status FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${workerId} AND origin = 'provider_native'
          UNION
          SELECT nested.child_thread_id, helper.run_id, nested.status
          FROM helper JOIN orchestration_v2_projection_subagents AS nested
            ON nested.thread_id = helper.thread_id AND nested.origin = 'provider_native'
        )
        SELECT 1 FROM helper
        WHERE run_id IS NOT ${runId} AND status IN ('pending', 'starting', 'running', 'waiting')
        LIMIT 1
      `.pipe(Effect.mapError(saveFailed));
      if (older.length > 0) {
        return yield* new InitiativeError({
          reason: "wrong-status",
          message:
            "A subagent from an earlier turn is still running, and T3 Code can't tell its calls from yours. No phase was saved. Go on with your work.",
        });
      }
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const [latest] = yield* sql<{ readonly phase: string; readonly startedAt: string }>`
              SELECT kind AS phase, created_at AS "startedAt" FROM initiative_work_marks
              WHERE run_id = ${runId} ORDER BY created_at DESC, rowid DESC LIMIT 1
            `;
            if (latest?.phase === phase) return;
            // Always later than the one before, as only the time tells which phase is the newest.
            const now = yield* DateTime.now;
            const startedAt =
              latest === undefined
                ? now
                : DateTime.max(
                    now,
                    DateTime.add(DateTime.makeUnsafe(latest.startedAt), { milliseconds: 1 }),
                  );
            yield* sql`
              INSERT INTO initiative_work_marks (run_id, kind, coordinator_thread_id, created_at)
              VALUES (${runId}, ${phase}, ${id}, ${DateTime.formatIso(startedAt)})
              ON CONFLICT (run_id, kind) DO UPDATE SET created_at = excluded.created_at
            `;
          }),
        )
        .pipe(
          Effect.mapError(saveFailed),
          Effect.andThen(PubSub.publish(workMarks, undefined)),
          // A call that is cut off must not keep a saved phase from the clients.
          Effect.uninterruptible,
        );
    },
  );

  const readWorkerStages = Effect.fn("InitiativeStore.readWorkerStages")(
    function* (id: ThreadId) {
      const marks = yield* sql<InitiativeWorkerStage>`
        SELECT mark.run_id AS "runId", mark.kind AS phase, mark.created_at AS "startedAt"
        FROM initiative_work_marks AS mark
        JOIN orchestration_v2_projection_runs AS run ON run.run_id = mark.run_id
        WHERE mark.coordinator_thread_id = ${id}
          AND run.status IN ('preparing', 'starting', 'running', 'waiting')
        ORDER BY mark.created_at, mark.rowid
      `;
      const latest = new Map(marks.map((mark) => [mark.runId, mark]));
      return marks.filter((mark) => latest.get(mark.runId) === mark);
    },
    // No stage is better than an old one, and the next report reads again.
    Effect.catch((cause) =>
      Effect.as(Effect.logWarning("Could not read what an initiative's workers do", { cause }), []),
    ),
  );

  // A run's end needs no signal: clients use only the stage of the run that a worker has now.
  const workerStages: InitiativeStore["Service"]["workerStages"] = (id) =>
    Stream.unwrap(
      Effect.map(PubSub.subscribe(workMarks), (marked) =>
        Stream.concat(
          Stream.fromEffect(readWorkerStages(id)),
          Stream.mapEffect(Stream.fromSubscription(marked), () => readWorkerStages(id)),
        ).pipe(Stream.changes),
      ),
    );

  const deleteForThread: InitiativeStore["Service"]["deleteForThread"] = Effect.fn(
    "InitiativeStore.deleteForThread",
  )(function* (threadId) {
    yield* memoryLock.withLock(
      threadId,
      Effect.gen(function* () {
        const rows = yield* sql`
          SELECT 1 FROM initiatives WHERE coordinator_thread_id = ${threadId}
        `;
        if (rows.length > 0) {
          // The row goes last: a failure before it leaves the row, so the retry finds it again.
          yield* fileSystem.remove(memoryFolder(threadId), { recursive: true, force: true });
          yield* sql`DELETE FROM initiative_last_seen WHERE coordinator_thread_id = ${threadId}`;
          yield* sql`DELETE FROM initiative_work_marks WHERE coordinator_thread_id = ${threadId}`;
          yield* sql`DELETE FROM initiative_turn_sources WHERE coordinator_thread_id = ${threadId}`;
          yield* sql`DELETE FROM initiative_tasks WHERE coordinator_thread_id = ${threadId}`;
          yield* sql`
            DELETE FROM initiative_linear_issues WHERE coordinator_thread_id = ${threadId}
          `;
          yield* sql`DELETE FROM initiative_task_plans WHERE coordinator_thread_id = ${threadId}`;
          yield* sql`DELETE FROM initiative_queues WHERE coordinator_thread_id = ${threadId}`;
          yield* sql`
            DELETE FROM initiative_worker_starts WHERE coordinator_thread_id = ${threadId}
          `;
          yield* sql`DELETE FROM initiative_linear WHERE coordinator_thread_id = ${threadId}`;
          yield* sql`
            DELETE FROM initiative_linear_suggestions WHERE coordinator_thread_id = ${threadId}
          `;
          // Together, so no decision or pull request is left for another run with the same id.
          yield* Effect.forEach(
            ["initiative_runs", "initiative_run_decisions", "initiative_run_pull_requests"],
            (table) => sql`DELETE FROM ${sql(table)} WHERE coordinator_thread_id = ${threadId}`,
          ).pipe(sql.withTransaction);
          yield* sql`DELETE FROM initiatives WHERE coordinator_thread_id = ${threadId}`;
          yield* notifyChanged;
        }
        yield* sql`
          DELETE FROM initiative_workers
          WHERE thread_id = ${threadId} OR coordinator_thread_id = ${threadId}
        `;
      }).pipe(
        Effect.mapError(failed("Could not delete what was saved for the initiative.")),
        Effect.uninterruptible,
      ),
    );
  });

  return InitiativeStore.of({
    planApproval,
    membershipOf,
    isSupervised,
    contextFor,
    list,
    details,
    insert,
    setInstructions,
    setPaused,
    setArchiving,
    saveMemory,
    writeMemory,
    markWork,
    workerStages,
    deleteForThread,
    subscribeChanges: Effect.map(PubSub.subscribe(changes), Stream.fromSubscription),
  });
});

export const layer = Layer.effect(InitiativeStore, make);
