import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LinearWritePolicy from "../src/initiatives/LinearWritePolicy.ts";

type Policy = LinearWritePolicy.LinearWritePolicy["Service"];

/** Keeps who asked to write, and allows it unless `refusal` says why not. */
export const makeLinearWritePolicyFake = (refusal?: string) => {
  const callers: Array<Parameters<Policy["authorize"]>[0]["caller"]> = [];
  const layer = Layer.succeed(
    LinearWritePolicy.LinearWritePolicy,
    LinearWritePolicy.LinearWritePolicy.of({
      authorize: ({ caller }) =>
        Effect.suspend(() => {
          callers.push(caller);
          return refusal === undefined
            ? Effect.void
            : Effect.fail(new IssueTrackerHost.IssueTrackerWriteRefusedError({ message: refusal }));
        }),
    }),
  );
  return { callers, layer };
};
