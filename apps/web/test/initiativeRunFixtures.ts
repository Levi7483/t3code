// The interview of an initiative that ran on its own, for tests that open the app on it. Importing
// the fake environment here does not mock the connection driver: each test file does that itself.
import { finishPreview, isReadyAlready } from "@t3tools/client-runtime/initiative-interview";
import type {
  InitiativeInterview,
  InitiativeRunAnswerInput,
  InitiativeRunDecision,
  InitiativeRunFinishInput,
  InitiativeRunKeepAfterAllInput,
  InitiativeRunPullRequest,
  InitiativeRunRetryReadyInput,
  InitiativeRunStartInput,
} from "@t3tools/contracts/initiativeRun";
import {
  InitiativeRunDecisionId,
  InitiativeRunError,
  InitiativeRunId,
} from "@t3tools/contracts/initiativeRun";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { answerRpc, ENVIRONMENT_ID, liveValue, PROJECT_ID } from "./fakeEnvironment";
import { servePlan, type ServePlanOptions } from "./initiativePlanFixtures";

const AT = "2026-03-17T19:12:28.000Z";
const REPOSITORY = { host: "github.com", repository: "acme/website" } as const;

export const heldPullRequest = (
  number: number,
  fields: Partial<InitiativeRunPullRequest> = {},
): InitiativeRunPullRequest => ({
  ...REPOSITORY,
  number,
  url: `https://github.com/acme/website/pull/${number}`,
  projectId: PROJECT_ID,
  taskId: null,
  threadId: null,
  belowNumber: null,
  belowNumbers: fields.belowNumber == null ? [] : [fields.belowNumber],
  mergedIntoNumber: null,
  state: "held",
  headSha: null,
  notDraft: false,
  userReadied: false,
  userMerged: null,
  readyAt: null,
  readyError: null,
  seenState: "open",
  seenDraft: true,
  ...fields,
});

export const keyOf = (number: number) => ({ ...REPOSITORY, number });

/** An important decision, easy to undo and made with high confidence, that touches `numbers`. */
export const decision = (
  question: string,
  numbers: ReadonlyArray<number>,
  fields: Partial<InitiativeRunDecision> = {},
): InitiativeRunDecision => ({
  id: InitiativeRunDecisionId.make(question),
  round: 1,
  kind: "decision",
  important: true,
  source: "agent",
  threadId: null,
  taskIds: [],
  header: "",
  question,
  options: [],
  choice: "The first option",
  reason: null,
  evidence: null,
  confidence: "high",
  undoable: true,
  answer: null,
  answerText: null,
  answeredAt: null,
  changedTo: null,
  reworkState: null,
  reworkTaskIds: [],
  pullRequests: numbers.map(keyOf),
  pick: null,
  createdAt: AT,
  updatedAt: AT,
  ...fields,
});

/** An action an agent prepared and wasn't allowed to do. */
export const permission = (question: string, fields: Partial<InitiativeRunDecision> = {}) =>
  decision(question, [], {
    kind: "left-for-you",
    awaitsPermission: true,
    choice: `A patch for ${question}`,
    version: "1",
    ...fields,
  });

export const refusedInterview = (reason: InitiativeRunError["reason"], message: string) =>
  Effect.fail(new InitiativeRunError({ reason, message }));

export interface ServeInterviewOptions extends Partial<
  Pick<InitiativeInterview, "decisions" | "pullRequests" | "approvedTasks">
> {
  readonly run?: Partial<InitiativeInterview["run"]>;
  readonly keepAllCount?: number;
  readonly workersWorking?: number;
  /** Nothing has run yet, until the user starts it. */
  readonly neverRan?: boolean;
  readonly plan?: Partial<ServePlanOptions>;
  /** Answers the nth change. `save` does what the server does with it. */
  readonly reply?: (
    save: Effect.Effect<unknown>,
    index: number,
  ) => Effect.Effect<unknown, InitiativeRunError>;
  /** Answers a read of the interview, in place of `live`. */
  readonly readInterview?: (
    live: Stream.Stream<unknown>,
  ) => Stream.Stream<unknown, InitiativeRunError>;
}

/** A server with one initiative that ran on its own. `calls` gets every change it is asked for. */
export function serveInterview(id: string, options: ServeInterviewOptions) {
  const stack = new DisposableStack();
  const server = stack.use(servePlan(id, { tasks: [], ...options.plan, runs: true }));
  const input = { initiativeId: server.initiative.id };
  stack.defer(() => {
    const target = { environmentId: ENVIRONMENT_ID, input };
    appAtomRegistry.refresh(serverEnvironment.initiativeRunLive(target));
    appAtomRegistry.refresh(serverEnvironment.initiativeInterviewLive(target));
  });
  const interview = liveValue<InitiativeInterview>({
    run: {
      id: InitiativeRunId.make(`${id}-run`),
      initiativeId: server.initiative.id,
      goal: "Relaunch the website",
      state: "ended",
      round: 1,
      revision: 1,
      startedAt: AT,
      questionsUntil: null,
      endsAt: null,
      ended: { at: AT, reason: "goal-reached", detail: null },
      review: { threadId: null, state: "done" },
      ...options.run,
    },
    fingerprint: "seen-1",
    ...(options.keepAllCount === undefined ? {} : { keepAllCount: options.keepAllCount }),
    decisions: options.decisions ?? [],
    pullRequests: options.pullRequests ?? [],
    approvedTasks: options.approvedTasks ?? [],
  });
  let version = 1;
  const change = (next: (current: InitiativeInterview) => Partial<InitiativeInterview>) => {
    version += 1;
    interview.update((current) => ({
      ...current,
      fingerprint: `seen-${version}`,
      ...next(current),
    }));
    return {};
  };
  const setRun = (run: Partial<InitiativeInterview["run"]>) =>
    change((current) => ({ run: { ...current.run, ...run } }));
  const setDecision = (question: string, fields: Partial<InitiativeRunDecision>) =>
    change(({ decisions }) => ({
      decisions: decisions.map((entry) =>
        entry.id === question ? { ...entry, ...fields } : entry,
      ),
    }));

  const setPullRequest = (number: number, fields: Partial<InitiativeRunPullRequest>) =>
    change(({ pullRequests }) => ({
      pullRequests: pullRequests.map((pr) => (pr.number === number ? { ...pr, ...fields } : pr)),
    }));

  const calls: Array<{ readonly method: string; readonly input: unknown }> = [];
  const answer = <Input extends object>(method: string, save: (input: Input) => unknown) =>
    stack.use(
      answerRpc(method, (sent: Input) =>
        Effect.suspend(() => {
          const index = calls.push({ method, input: sent }) - 1;
          const saved = Effect.sync(() => save(sent));
          return options.reply?.(saved, index) ?? saved;
        }),
      ),
    );
  answer(WS_METHODS.initiativeRunAnswer, (sent: InitiativeRunAnswerInput) => {
    const answeredAt = DateTime.formatIso(
      DateTime.add(DateTime.makeUnsafe(sent.answeredAt ?? AT), { seconds: 1 }),
    );
    setDecision(sent.decisionId, {
      answer: sent.answer,
      answerText: sent.text ?? null,
      answeredAt,
      ...(sent.pick === undefined
        ? {}
        : { pick: { ...sent.pick, undecided: [] }, pullRequests: sent.pick.hold }),
    });
    return { answeredAt };
  });
  answer(WS_METHODS.initiativeRunKeepAll, (_sent: InitiativeRunFinishInput) =>
    change(({ decisions }) => ({
      keepAllCount: 0,
      decisions: decisions.map((entry) => ({ ...entry, answer: "keep", answeredAt: AT })),
    })),
  );
  answer(WS_METHODS.initiativeRunFinish, (_sent: InitiativeRunFinishInput) =>
    setRun({ state: "finished" }),
  );
  answer(WS_METHODS.initiativeRunKeepAfterAll, (sent: InitiativeRunKeepAfterAllInput) =>
    setDecision(sent.decisionId, { reworkState: "kept" }),
  );
  answer(WS_METHODS.initiativeRunRetryReady, (sent: InitiativeRunRetryReadyInput) =>
    setPullRequest(sent.number, { readyError: null, readyAt: AT }),
  );
  answer(WS_METHODS.initiativeRunClose, () => setRun({ state: "closed" }));
  answer(WS_METHODS.initiativeRunReopen, () => setRun({ state: "ended" }));
  let hasRun = options.neverRan !== true;
  answer(WS_METHODS.initiativeRunStart, (sent: InitiativeRunStartInput) => {
    hasRun = true;
    const { runId: runningId, goal, endsAt, supervised = false } = sent;
    const state = supervised ? "running" : "first-questions";
    return setRun({ id: runningId, goal, endsAt, supervised, state, ended: null });
  });
  answer(WS_METHODS.initiativeRunSkipQuestions, () => setRun({ state: "running" }));
  answer(WS_METHODS.initiativeRunStop, () =>
    setRun({ state: "ended", ended: { at: AT, reason: "user", detail: null } }),
  );
  stack.use(
    answerRpc(
      WS_METHODS.initiativeRunSubscribeInterview,
      () => options.readInterview?.(interview.subscribe()) ?? interview.subscribe(),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.initiativeRunSubscribe, () =>
      Stream.map(interview.subscribe(), (current) => {
        const { run, decisions, pullRequests } = current;
        return {
          run: hasRun ? run : null,
          interviewReady:
            hasRun &&
            (run.state === "ended" ||
              (run.state === "rework" && !finishPreview(current).onlyWaits)),
          heldPullRequests: pullRequests.filter((pr) => pr.state === "held" && !isReadyAlready(pr))
            .length,
          notReadied: pullRequests.filter(({ readyError }) => readyError !== null).length,
          unanswered: finishPreview(current).unanswered.length,
          awaitingRework: decisions.filter(({ reworkState }) => reworkState === "waiting").length,
          workersWorking: options.workersWorking ?? 0,
          goalCheck: { enabled: false, modelSelection: null },
        };
      }),
    ),
  );
  return {
    initiative: server.initiative,
    calls,
    planCalls: server.calls,
    changeTask: server.change,
    setRun,
    setDecision,
    setPullRequest,
    addDecision: (added: InitiativeRunDecision) =>
      void change(({ decisions }) => ({ decisions: [...decisions, added] })),
    [Symbol.dispose]: () => stack.dispose(),
  };
}
