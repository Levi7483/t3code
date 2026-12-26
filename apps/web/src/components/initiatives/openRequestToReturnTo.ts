import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { readThreadShell } from "~/state/entities";
import type { AskingThread } from "./useOpenRequest";

interface Request {
  readonly worker: AskingThread;
  /** The worker, or a thread below it. */
  readonly askingRef: ScopedThreadRef;
}

/** By coordinator. The overview unmounts while its panel shows the explanation of a question. */
const requests = new Map<string, Request>();

export const rememberOpenRequest = (coordinatorRef: ScopedThreadRef, request: Request): void =>
  void requests.set(scopedThreadKey(coordinatorRef), request);

/** Null once it is answered, which would otherwise be reported as answered somewhere else. */
export function openRequestToReturnTo(coordinatorRef: ScopedThreadRef): AskingThread | null {
  const request = requests.get(scopedThreadKey(coordinatorRef));
  return request !== undefined && readThreadShell(request.askingRef)?.hasPendingUserInput === true
    ? request.worker
    : null;
}

export const forgetOpenRequest = (coordinatorRef: ScopedThreadRef): void =>
  void requests.delete(scopedThreadKey(coordinatorRef));
