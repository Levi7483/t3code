import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class WriteNotSentError extends Schema.TaggedError<WriteNotSentError>()(
  "WriteNotSentError",
  {},
) {
  readonly detail = "Nothing was merged. This may no longer be sent.";
  override get message() {
    return this.detail;
  }
}

/**
 * Whether a request that merges, arms a merge or prepares one may still leave. `ask` is quick and
 * local, so the transport asks it as the last step before sending: after its slot and credential.
 * `at` is what asks, and null where nothing does, as for a read.
 */
export const WriteGate = Context.Reference<{
  readonly ask: Effect.Effect<boolean>;
  readonly at: "request" | "process" | null;
}>("source-control/WriteGate", {
  defaultValue: () => ({ ask: Effect.succeed(true), at: null }),
});

/** Marks the one call that merges, or prepares it. */
export const gated = <A, E, R>(write: Effect.Effect<A, E, R>) =>
  Effect.updateService(write, WriteGate, (gate) => ({ ...gate, at: "request" as const }));

/** For a CLI: only the process that this starts is the request, not one before it for a token. */
export const byProcess = <A, E, R>(run: Effect.Effect<A, E, R>) =>
  Effect.updateService(run, WriteGate, (gate) =>
    gate.at === null ? gate : { ...gate, at: "process" as const },
  );

/** Goes right before sending. Shares the span of the request, of which every one passes here. */
export const askBefore = Effect.fnUntraced(function* (at: "request" | "process") {
  const gate = yield* WriteGate;
  if (gate.at === at && !(yield* gate.ask)) return yield* new WriteNotSentError();
});
