import type { ThreadId } from "@t3tools/contracts/baseSchemas";

/** Who asks for a write to a pull request. `server` is T3 Code itself. */
export type PullRequestCaller =
  | { readonly kind: "user" }
  | { readonly kind: "thread"; readonly threadId: ThreadId }
  | { readonly kind: "client" }
  | { readonly kind: "workflow" }
  | { readonly kind: "unknown" }
  | { readonly kind: "server" };
