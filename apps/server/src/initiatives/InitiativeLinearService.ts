import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  InitiativeLinearError,
  type InitiativeLinearSetAgentWritesInput,
  type InitiativeLinearStatus,
} from "@t3tools/contracts/initiativeLinear";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

/** What an initiative has to do with Linear: whether its agents may change it. */
export class InitiativeLinearService extends Context.Service<
  InitiativeLinearService,
  {
    readonly status: (input: {
      readonly initiativeId: ThreadId;
    }) => Stream.Stream<typeof InitiativeLinearStatus.Type, InitiativeLinearError>;
    readonly setAgentWrites: (
      input: InitiativeLinearSetAgentWritesInput,
    ) => Effect.Effect<void, InitiativeLinearError>;
  }
>()("t3/initiatives/InitiativeLinearService") {}

const isInitiativeLinearError = Schema.is(InitiativeLinearError);

/** Keeps a refusal as it is and gives any other failure `message`. */
const failed = (message: string) => (error: unknown) =>
  isInitiativeLinearError(error)
    ? error
    : new InitiativeLinearError({ reason: "failed", message, cause: error });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Subscribers re-read, so a slow one needs only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);

  const readInitiative = Effect.fnUntraced(function* (id: ThreadId) {
    const [row] = yield* sql<{ readonly agentWrites: number }>`
      SELECT COALESCE(l.agent_writes, 0) AS "agentWrites"
      FROM initiatives i
      JOIN orchestration_v2_projection_threads t ON t.thread_id = i.coordinator_thread_id
      LEFT JOIN initiative_linear l ON l.coordinator_thread_id = i.coordinator_thread_id
      WHERE i.coordinator_thread_id = ${id} AND t.deleted_at IS NULL
    `;
    return (
      row ??
      (yield* new InitiativeLinearError({
        reason: "not-found",
        message: "Initiative not found.",
      }))
    );
  });

  const status: InitiativeLinearService["Service"]["status"] = ({ initiativeId }) => {
    const read = readInitiative(initiativeId).pipe(
      NodeSqliteClient.readOnly,
      Effect.map(({ agentWrites }) => ({ agentWritesAllowed: agentWrites === 1, project: null })),
      Effect.mapError(failed("T3 Code couldn't read this initiative. Try again.")),
    );
    return Stream.unwrap(
      Effect.gen(function* () {
        // Starts before the first read, so a change between the two is not lost.
        const saved = Stream.fromSubscription(yield* PubSub.subscribe(changes));
        return Stream.concat(
          Stream.fromEffect(read),
          Stream.mapEffect(saved, () => read),
        ).pipe(Stream.changes);
      }),
    );
  };

  const setAgentWrites: InitiativeLinearService["Service"]["setAgentWrites"] = Effect.fn(
    "InitiativeLinearService.setAgentWrites",
  )(function* ({ initiativeId, allowed }) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* readInitiative(initiativeId).pipe(
      Effect.andThen(sql`
        INSERT INTO initiative_linear (coordinator_thread_id, agent_writes, created_at, updated_at)
        VALUES (${initiativeId}, ${allowed ? 1 : 0}, ${now}, ${now})
        ON CONFLICT (coordinator_thread_id)
        DO UPDATE SET agent_writes = excluded.agent_writes, updated_at = excluded.updated_at
        WHERE agent_writes <> excluded.agent_writes
      `),
      sql.withTransaction,
      Effect.mapError(failed("Couldn't save this setting. Try again.")),
      Effect.andThen(PubSub.publish(changes, undefined)),
      Effect.uninterruptible,
    );
  });

  return InitiativeLinearService.of({ status, setAgentWrites });
});

export const layer = Layer.effect(InitiativeLinearService, make);
