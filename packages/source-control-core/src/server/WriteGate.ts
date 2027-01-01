import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * Whether a request that merges, arms a merge or prepares one may still leave. `ask` is quick and
 * local, so the transport asks it as the last step before sending: after its slot and credential.
 * `at` is what asks, and null where nothing does: reads, and what undoes a write.
 */
export const WriteGate = Context.Reference<{
  readonly ask: Effect.Effect<boolean>;
  readonly at: "request" | "process" | null;
}>("source-control/WriteGate", {
  defaultValue: () => ({ ask: Effect.succeed(true), at: null }),
});

/** Marks the requests of `write`, whose last step is asked about. */
export const gated = <A, E, R>(write: Effect.Effect<A, E, R>) =>
  Effect.updateService(write, WriteGate, (gate) => ({ ...gate, at: "request" as const }));

/** For a CLI: only the process that this starts is the request, not one before it for a token. */
export const byProcess = <A, E, R>(run: Effect.Effect<A, E, R>) =>
  Effect.updateService(run, WriteGate, (gate) =>
    gate.at === null ? gate : { ...gate, at: "process" as const },
  );

/** Goes right before sending. */
export const askBefore = <E>(
  at: "request" | "process",
  refused: (detail: string) => E,
): Effect.Effect<void, E> =>
  Effect.flatMap(WriteGate, (gate) =>
    gate.at !== at
      ? Effect.void
      : Effect.flatMap(gate.ask, (isAllowed) =>
          isAllowed
            ? Effect.void
            : Effect.fail(refused("Nothing was merged. This may no longer be sent.")),
        ),
  );
