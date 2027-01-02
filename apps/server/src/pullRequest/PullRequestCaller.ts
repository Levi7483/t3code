import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Effect from "effect/Effect";

/** Who asks for a write to a pull request. `server` is T3 Code itself. */
export type PullRequestCaller =
  | { readonly kind: "user" }
  | { readonly kind: "thread"; readonly threadId: ThreadId }
  | { readonly kind: "client" }
  | { readonly kind: "workflow" }
  | { readonly kind: "unknown" }
  | {
      readonly kind: "server";
      /** On behalf of this initiative alone, so that it changes nothing of another one. */
      readonly within?: {
        readonly initiativeId: ThreadId;
        /** Asked last before the host gets it, as the user can have paused the initiative. */
        readonly mayGoOn: Effect.Effect<boolean>;
      };
    };
