import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell } from "~/state/entities";
import { environmentThreadShells } from "~/state/threads";
import type { AskingThread } from "./useOpenRequest";

interface Request {
  readonly worker: AskingThread;
  /** The worker, or a thread below it. */
  readonly askingRef: ScopedThreadRef;
  /** What that thread waited on. */
  readonly requestId: RuntimeRequestId;
  readonly isQuestion: boolean;
}

/** By coordinator. The overview unmounts while its panel shows something else. */
const requests = new Map<string, Request>();

const pendingRequest = (ref: ScopedThreadRef) =>
  readThreadShell(ref)?.source.pendingRuntimeRequest ?? null;

export function rememberOpenRequest(
  coordinatorRef: ScopedThreadRef,
  worker: AskingThread,
  askingRef: ScopedThreadRef,
  requestId: RuntimeRequestId,
  isQuestion = true,
): void {
  requests.set(scopedThreadKey(coordinatorRef), { worker, askingRef, requestId, isQuestion });
}

/** Null once it is answered, which would otherwise be reported as answered somewhere else. */
export function openRequestToReturnTo(coordinatorRef: ScopedThreadRef): AskingThread | null {
  const request = requests.get(scopedThreadKey(coordinatorRef));
  if (request === undefined) return null;
  const pending = pendingRequest(request.askingRef);
  // A thread's shell names an open approval before an open question, which can still wait behind it.
  return pending !== null &&
    (pending.id === request.requestId || (request.isQuestion && pending.kind !== "user_input"))
    ? request.worker
    : null;
}

/** The user opened this worker's request, so it is the one to return to. */
export function pickOpenRequest(coordinatorRef: ScopedThreadRef, worker: AskingThread): void {
  const workerRef = scopeThreadRef(coordinatorRef.environmentId, worker.id);
  const below = appAtomRegistry.get(environmentThreadShells.childThreadInputsAtom(workerRef));
  for (const askingRef of [
    workerRef,
    ...below.map(({ environmentId, id }) => scopeThreadRef(environmentId, id)),
  ]) {
    const pending = pendingRequest(askingRef);
    if (pending !== null) {
      rememberOpenRequest(
        coordinatorRef,
        worker,
        askingRef,
        pending.id,
        pending.kind === "user_input",
      );
      return;
    }
  }
  requests.delete(scopedThreadKey(coordinatorRef));
}
