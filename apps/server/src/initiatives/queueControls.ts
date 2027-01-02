import { INITIATIVE_WORKER_LIMIT_DEFAULT } from "@t3tools/contracts/initiativePlan";
import type {
  InitiativeQueueAction,
  InitiativeQueueControls,
} from "@t3tools/contracts/initiativeQueue";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

export const CONTROL_REASON_MAX_CHARS = 500;

/**
 * The newest hold and the newest limit of each coordinator that neither it nor the user has ended
 * since. A hold whose time has passed is still among them. A limit that isn't below the user's
 * is none.
 */
export const unliftedControls = (sql: SqlClient.SqlClient) => sql<{
  readonly initiativeId: string;
  readonly action: "hold" | "set-limit";
  readonly value: number | null;
  readonly until: string | null;
  readonly reason: string;
  readonly at: string;
}>`
  SELECT a.coordinator_thread_id AS "initiativeId", a.action, a.worker_limit AS "value",
    a.hold_until AS "until", a.reason, a.created_at AS "at"
  FROM initiative_queue_actions a
  WHERE a.actor = 'coordinator' AND a.refusal IS NULL AND a.action IN ('hold', 'set-limit')
    AND NOT EXISTS (
      SELECT 1 FROM initiative_queue_actions later
      WHERE later.coordinator_thread_id = a.coordinator_thread_id AND later.seq > a.seq
        AND later.refusal IS NULL
        AND (
          later.actor = 'user' OR later.action = a.action
          OR (a.action = 'hold' AND later.action = 'resume')
        )
    )
    AND (
      a.action = 'hold' OR a.worker_limit < COALESCE(
        (
          SELECT q.worker_limit FROM initiative_queues q
          WHERE q.coordinator_thread_id = a.coordinator_thread_id
        ),
        ${INITIATIVE_WORKER_LIMIT_DEFAULT}
      )
    )
`;

/** What was in force at that time, unless it has been lifted since. */
export const controlsInForce = (sql: SqlClient.SqlClient, initiativeId: string, at: string) => sql<{
  readonly action: "hold" | "set-limit";
  readonly value: number;
  readonly until: string | null;
  readonly reason: string;
  readonly at: string;
}>`
  SELECT * FROM (${unliftedControls(sql)})
  WHERE "initiativeId" = ${initiativeId} AND ("until" IS NULL OR "until" > ${at})
`;

/** The coordinator's part of the queue, or undefined while it never did anything to it. */
export const readControls = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  initiativeId: string,
  now: string,
): Effect.fn.Return<InitiativeQueueControls | undefined, SqlErrorOf> {
  const [newest] = yield* sql<{ readonly seq: number | null }>`
    SELECT MAX(seq) AS "seq" FROM initiative_queue_actions
    WHERE coordinator_thread_id = ${initiativeId}
  `;
  const seq = newest?.seq ?? null;
  if (seq === null) return undefined;
  const inForce = yield* controlsInForce(sql, initiativeId, now);
  const limit = inForce.find(({ action }) => action === "set-limit");
  const hold = inForce.find(({ action }) => action === "hold");
  return {
    seq,
    limit: limit === undefined ? null : { value: limit.value, reason: limit.reason, at: limit.at },
    hold: hold === undefined ? null : { reason: hold.reason, at: hold.at, until: hold.until },
  };
});
type SqlErrorOf = Effect.Error<ReturnType<typeof controlsInForce>>;

/**
 * Saves what the user did, which lifts the coordinator's hold and limit. Call it in the
 * transaction of a change that took effect. Does nothing where no coordinator acted.
 */
export const recordUserAction = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  {
    initiativeId,
    action,
    workerLimit = null,
  }: {
    readonly initiativeId: string;
    readonly action: "set-limit" | "resume" | "continue" | "lift";
    readonly workerLimit?: number | null;
  },
) {
  yield* sql`
    INSERT INTO initiative_queue_actions
      (coordinator_thread_id, actor, action, worker_limit, created_at)
    SELECT ${initiativeId}, 'user', ${action}, ${workerLimit},
      ${DateTime.formatIso(yield* DateTime.now)}
    WHERE EXISTS (
      SELECT 1 FROM initiative_queue_actions WHERE coordinator_thread_id = ${initiativeId}
    )
  `;
});

/** Lets a stopped queue go on. What workers did before counts no more, also if one fails later. */
export const liftStop = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  initiativeId: string,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE initiative_queues SET ${sql.update({
      stopped_reason: null,
      stopped_at: null,
      stop_notice: null,
      updated_at: now,
    })}
    WHERE coordinator_thread_id = ${initiativeId}
  `;
  yield* sql`
    UPDATE initiative_worker_starts
    SET first_turn = 'ended', first_turn_at = COALESCE(first_turn_at, ${now})
    WHERE coordinator_thread_id = ${initiativeId}
  `;
});

export interface ControlRequest {
  readonly action: Exclude<NonNullable<InitiativeQueueAction["action"]>, "lift">;
  readonly reason: string;
  readonly limit?: number | undefined;
  readonly until?: string | undefined;
  /** The stop that the coordinator read. */
  readonly stoppedAt?: string | undefined;
}

export interface ControlFacts {
  readonly halt: "paused" | "archived" | null;
  /** Anything but two failed workers counts as the user's, also what isn't known. */
  readonly stop: {
    readonly kind: "user" | "two-failures";
    readonly reason: string | null;
    readonly at: string;
  } | null;
  readonly userLimit: number;
  readonly controls: Pick<InitiativeQueueControls, "limit" | "hold">;
  /** The coordinator continued, and the user hasn't since. */
  readonly isContinueUsed: boolean;
  readonly isRunWorking: boolean;
  readonly isAtFirstQuestions: boolean;
  readonly now: string;
}

type Who = "user" | "coordinator" | "t3";
export interface QueueHolder {
  readonly kind:
    | "archived"
    | "paused"
    | "stopped"
    | "two-failures"
    | "limit-0"
    | "coordinator-hold"
    | "first-questions";
  readonly by: Who;
  readonly clearedBy: ReadonlyArray<Who>;
  readonly reason: string;
  readonly since?: string;
}

/** Who can clear a holder now, by the same rules that decide about the change itself. */
const clearedWith = (facts: ControlFacts, action: "resume" | "continue"): ReadonlyArray<Who> =>
  decideControl(facts, { action, reason: action, stoppedAt: facts.stop?.at }) === null
    ? ["coordinator", "user"]
    : ["user"];

/** What keeps every queued task from starting, with who set it and who can clear it. */
export const queueHolders = (facts: ControlFacts): ReadonlyArray<QueueHolder> => {
  const {
    halt,
    stop,
    userLimit,
    controls: { hold },
    isAtFirstQuestions,
  } = facts;
  const user = { by: "user", clearedBy: ["user"] } as const;
  const holders: ReadonlyArray<QueueHolder | null> = [
    halt === "archived"
      ? { kind: "archived", ...user, reason: "The initiative is archived." }
      : null,
    halt === "paused"
      ? { kind: "paused", ...user, reason: "The user paused this initiative." }
      : null,
    stop?.kind === "user"
      ? {
          kind: "stopped",
          ...user,
          reason: stop.reason ?? "The queue was stopped.",
          since: stop.at,
        }
      : null,
    stop?.kind === "two-failures"
      ? {
          kind: "two-failures",
          by: "t3",
          clearedBy: clearedWith(facts, "continue"),
          reason: stop.reason ?? "Two workers in a row failed.",
          since: stop.at,
        }
      : null,
    userLimit === 0
      ? { kind: "limit-0", ...user, reason: "The user set the worker limit to 0." }
      : null,
    hold === null
      ? null
      : {
          kind: "coordinator-hold",
          by: "coordinator",
          clearedBy: clearedWith(facts, "resume"),
          reason: `You hold the queue${hold.until === null ? "" : ` until ${hold.until}`}: ${hold.reason}`,
          since: hold.at,
        },
    isAtFirstQuestions
      ? {
          kind: "first-questions",
          by: "t3",
          clearedBy: ["t3"],
          reason: "The autonomous run is still at its first questions.",
        }
      : null,
  ];
  return holders.filter((holder) => holder !== null);
};

const isoOf = (text: string) =>
  Option.getOrNull(Option.map(DateTime.make(text), DateTime.formatIso));

/** The time as T3 saves it, or null for what isn't a time with its zone. */
export const parseUntil = (text: string) => {
  const day = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i.exec(
    text,
  )?.[1];
  // A day that doesn't exist, like February 29 in most years, would be read as a later one.
  return day !== undefined && isoOf(`${day}T00:00:00Z`)?.startsWith(day) ? isoOf(text) : null;
};

/**
 * Why the coordinator may not make this change, or null when it may. It can only slow the queue
 * down, end its own hold or limit, and continue once after two failures: whatever the user set
 * stays. The request itself comes first, so that nothing else can let a wrong one through.
 */
export const decideControl = (facts: ControlFacts, request: ControlRequest): string | null => {
  const { halt, stop, userLimit, controls, isContinueUsed, isRunWorking, now } = facts;
  const { action, limit, until, stoppedAt } = request;
  const reason = request.reason.trim();
  if (reason === "" || reason.length > CONTROL_REASON_MAX_CHARS) {
    return "Say why in reason, in 1 to 500 characters.";
  }
  if (action === "set-limit" && !(Number.isInteger(limit) && limit! >= 1)) {
    return "limit must be a whole number of at least 1. To start nothing, use hold.";
  }
  if (action === "hold") {
    if (until === undefined) {
      if (isRunWorking) return "Pass until: during an autonomous run, a hold needs an end time.";
    } else if (!((parseUntil(until) ?? "") > now)) {
      return `until must be a future time with a time zone, like 2027-01-01T18:00:00Z. It is now ${now}.`;
    }
  }
  if (halt === "archived") {
    return "The initiative is archived. Only the user can unarchive it and continue the queue.";
  }
  if (halt === "paused") return "The user paused this initiative. Only the user can resume it.";
  if (action === "hold") return null;
  if (action !== "set-limit" && stop?.kind === "user") {
    return `${stop.reason ?? "The queue was stopped."} Only the user can continue the queue.`;
  }
  if (userLimit === 0) return "The user set the worker limit to 0. Only the user can raise it.";
  switch (action) {
    case "set-limit":
      return limit! > userLimit
        ? `The user's limit is ${userLimit}. Choose a whole number from 1 to ${userLimit}.`
        : null;
    case "resume": {
      if (controls.hold !== null) return null;
      const others = queueHolders(facts).map((holder) => holder.reason);
      return others.length === 0
        ? "You have no hold in force, and nothing else holds the whole queue. A queued task can still wait for a reason of its own."
        : `You have no hold in force. What holds the queue: ${others.join(" ")}`;
    }
    case "continue":
      if (stop === null) return "The queue isn't stopped, so there is nothing to continue.";
      if (stoppedAt !== stop.at) {
        return "stoppedAt doesn't name the stop that holds the queue now. Read the queue again, then pass its stoppedAt.";
      }
      if (isRunWorking) {
        return "An autonomous run is under way, and it ends because of these failures. The queue can't be continued during it.";
      }
      return isContinueUsed
        ? "You already continued after two failures once, and the user hasn't continued since. Only the user can now."
        : null;
  }
};
