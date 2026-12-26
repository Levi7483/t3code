import { expect, it } from "@effect/vitest";
import type { InitiativeTaskProposal } from "@t3tools/contracts/initiativePlan";
import type {
  InitiativeTaskError,
  InitiativeTaskPlan,
  InitiativeTaskWait,
} from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  BILLING,
  type InitiativeLinearKit,
  issueUrl,
  LINEAR,
  type LinkedInitiative,
  started,
  taskId,
  WEBSITE,
  withServer,
} from "../../testkit/InitiativeLinearHarness.ts";

const NOW = "1970-01-01T00:00:00.000Z";
const LATER = "1970-01-01T01:00:00.000Z";
const done = { name: "Done", type: "completed" };
const canceled = { name: "Canceled", type: "canceled" };
const modelOf = (model: string, options?: ModelSelection["options"]): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model,
  ...(options === undefined ? {} : { options }),
});
/** What the fixtures' coordinators run. */
const COORDINATORS = modelOf("gpt-5");
const issue = (key: string) => ({ tracker: LINEAR, key, url: issueUrl(key) });

const alone = (kit: InitiativeLinearKit, name = "website") =>
  Effect.flatMap(kit.createProject(name, `github.com/acme/${name}`), (projectId) =>
    kit.createInitiative(name, projectId),
  );
const proposal = (
  id: string,
  {
    waitsFor,
    ...input
  }: { waitsFor?: ReadonlyArray<string> } & Partial<
    Omit<InitiativeTaskProposal, "id" | "waitsFor">
  > = {},
): InitiativeTaskProposal => ({
  id: taskId(id),
  title: id,
  ...input,
  ...(waitsFor === undefined ? {} : { waitsFor: waitsFor.map(taskId) }),
});
const refusal = <A>(call: Effect.Effect<A, InitiativeTaskError>) =>
  Effect.map(Effect.flip(call), ({ reason, message }) => ({ reason, message }));

const plansOf = (
  tasks: ReadonlyArray<{ readonly id: string; readonly plan?: InitiativeTaskPlan }>,
) => Object.fromEntries(tasks.map(({ id, plan }) => [id, plan!]));
const plans = ({ planned }: LinkedInitiative) => Effect.map(planned, ({ tasks }) => plansOf(tasks));
const approvals = (initiative: LinkedInitiative) =>
  Effect.map(plans(initiative), (all) =>
    Object.fromEntries(Object.entries(all).map(([id, plan]) => [id, plan.approval])),
  );
/** The plans in each list that a client which stays is sent. */
const follow = Effect.fn("follow")(function* ({ followPlanned }: LinkedInitiative) {
  const sent = yield* Queue.unbounded<ReturnType<typeof plansOf>>();
  yield* followPlanned.pipe(
    Stream.runForEach(({ tasks }) => Queue.offer(sent, plansOf(tasks))),
    Effect.forkScoped,
  );
  return Queue.take(sent);
});
/** Approves the tasks as they are now. */
const approve = Effect.fn("approve")(function* (
  initiative: LinkedInitiative,
  ids: ReadonlyArray<string>,
) {
  const shown = yield* plans(initiative);
  const { results } = yield* initiative.approve(
    ids.map((id) => ({ id: taskId(id), fingerprint: shown[id]!.fingerprint! })),
  );
  expect(results).toEqual(ids.map((id) => ({ id, refused: null })));
});
/** Saves what only starting workers will save. */
const savePlan = (
  { sql }: InitiativeLinearKit,
  id: string,
  values: Partial<Record<"start_command_id" | "problem" | "retry_at", string>>,
) => sql`UPDATE initiative_task_plans SET ${sql.update(values)} WHERE task_id = ${id}`;

it.effect("a proposal saves all of its tasks at once, each with what it needs", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      yield* website.create("Existing", { description: "Kept" });
      const next = yield* follow(website);
      expect(Object.keys(yield* next)).toEqual(["Existing"]);

      const own = modelOf("gpt-5-mini", [{ id: "reasoningEffort", value: "high" }]);
      const proposed = yield* website.propose([
        proposal("A", { expectedFiles: ["src/a.ts", "docs"] }),
        proposal("B", { modelSelection: own }),
        proposal("C", { waitsFor: ["A"] }),
        { id: taskId("Existing") },
      ]);
      const plan = (change: Partial<InitiativeTaskPlan> = {}) => ({
        approval: "proposed",
        fingerprint: expect.any(String),
        waitsFor: [],
        expectedFiles: [],
        modelSelection: COORDINATORS,
        queued: false,
        starting: false,
        ...change,
      });
      const saved = {
        A: plan({ expectedFiles: ["src/a.ts", "docs"] }),
        B: plan({ modelSelection: own }),
        C: plan({ waitsFor: [taskId("A")] }),
        Existing: plan(),
      };
      expect(proposed.map(({ id }) => id)).toEqual(["A", "B", "C", "Existing"]);
      expect(plansOf(proposed)).toEqual(saved);
      expect(yield* plans(website)).toEqual(saved);
      // The open list is sent the whole proposal, never a part of it.
      expect(yield* next).toEqual(saved);
      expect(yield* website.tasks).toMatchObject([
        { id: "Existing", title: "Existing", description: "Kept" },
        { id: "A" },
        { id: "B" },
        { id: "C" },
      ]);

      yield* website.propose([{ id: taskId("A"), waitsFor: [taskId("B")] }]);
      expect((yield* plans(website)).A).toEqual({ ...saved.A, waitsFor: ["B"] });
    }),
  ),
);

it.effect("a proposal with one refused task saves nothing", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      const other = yield* alone(kit, "other");
      yield* other.create("Elsewhere");
      const worker = yield* kit.createThread("worker", website.projectId, website.initiativeId);
      yield* website.create("Busy", { worker: worker.id });
      yield* website.create("Finished");
      yield* website.update("Finished", { resolution: "done" });
      yield* website.propose([
        proposal("Base"),
        proposal("Older", { waitsFor: ["Base"] }),
        proposal("Starting"),
      ]);
      yield* approve(website, ["Starting"]);
      yield* savePlan(kit, "Starting", { start_command_id: "start-1" });
      const before = yield* kit.saved;

      const loop = (names: string) => `These tasks wait for each other in a loop: ${names}.`;
      const refused: ReadonlyArray<
        readonly [ReadonlyArray<InitiativeTaskProposal>, string, string]
      > = [
        [[proposal("A", { waitsFor: ["A"] })], "invalid", `"A" can't wait for itself.`],
        [
          [
            proposal("Outside", { waitsFor: ["A"] }),
            proposal("A", { waitsFor: ["B"] }),
            proposal("B", { waitsFor: ["C"] }),
            proposal("C", { waitsFor: ["A"] }),
          ],
          "invalid",
          loop('"A", "B", "C"'),
        ],
        [
          [proposal("Base", { waitsFor: ["New"] }), proposal("New", { waitsFor: ["Older"] })],
          "invalid",
          loop('"Base", "New", "Older"'),
        ],
        [
          [proposal("A", { waitsFor: ["Base", "Elsewhere"] })],
          "invalid",
          `"A" waits for "Elsewhere", which isn't a task of this initiative.`,
        ],
        [[{ id: taskId("A") }], "invalid", 'Task "A": Enter a title for the task.'],
        [[proposal("A"), proposal("A")], "invalid", 'Task "A" is in the proposal more than once.'],
        [[proposal("Busy")], "wrong-status", '"Busy" already has a worker.'],
        [
          [proposal("Starting")],
          "wrong-status",
          'A worker is already being started for "Starting".',
        ],
        [[proposal("Finished")], "wrong-status", '"Finished" is already finished.'],
      ];
      for (const [tasks, reason, message] of refused) {
        const call = website.propose([proposal("Fine"), ...tasks]);
        expect(yield* refusal(call), message).toEqual({ reason, message });
        expect(yield* kit.saved, message).toEqual(before);
      }

      yield* kit.sql`
        CREATE TRIGGER refuse_last BEFORE INSERT ON initiative_task_plans WHEN NEW.task_id = 'C'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      const call = website.propose([
        proposal("A"),
        proposal("Base", { title: "B" }),
        proposal("C"),
      ]);
      expect(yield* refusal(call)).toEqual({
        reason: "failed",
        message: "Could not save the proposal. Nothing was saved.",
      });
      expect(yield* kit.saved).toEqual(before);
    }),
  ),
);

it.effect("approving takes only the tasks that are still what the user saw", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      const worker = yield* kit.createThread("worker", website.projectId, website.initiativeId);
      yield* website.propose(
        ["Same", "Edited", "Busy", "Finished", "Misplaced"].map((id) => proposal(id)),
      );
      for (const id of ["By hand", "Gone", "Untouched"]) yield* website.create(id);
      const seen = yield* plans(website);
      expect(yield* website.opened("Same")).toEqual({
        id: "Same",
        description: "",
        fingerprint: seen.Same!.fingerprint,
      });
      yield* website.update("Edited", { description: "Drop the table" });
      yield* website.update("Busy", { worker: worker.id });
      yield* website.update("Finished", { resolution: "canceled" });
      yield* kit.sql`DELETE FROM initiative_tasks WHERE task_id = 'Gone'`;

      const send = (id: string, after?: string | null) => ({
        id: taskId(id),
        fingerprint: seen[id]!.fingerprint!,
        ...(after === undefined ? {} : { after: after === null ? null : taskId(after) }),
      });
      const { results } = yield* website.approve([
        send("Edited", null),
        send("Busy"),
        send("Finished"),
        send("Gone"),
        send("Misplaced", "Gone"),
        send("Same"),
        send("By hand", "Same"),
      ]);
      const changed = "This task changed since you last saw it. Check it and approve it again.";
      expect(results.map(({ id, refused }) => [id, refused?.reason, refused?.message])).toEqual([
        ["Edited", "changed", changed],
        ["Busy", "has-worker", "This task already has a worker."],
        ["Finished", "finished", "This task is already finished."],
        ["Gone", "not-found", "This task no longer exists."],
        ["Misplaced", "not-found", "The task to place this one after no longer exists."],
        ["Same", undefined, undefined],
        ["By hand", undefined, undefined],
      ]);
      // In the order of the list.
      expect(
        Object.entries(yield* plans(website)).map(([id, plan]) => [id, plan.approval, plan.queued]),
      ).toEqual([
        ["Same", "approved", true],
        ["By hand", "approved", true],
        ["Edited", "proposed", false],
        ["Busy", "none", false],
        ["Finished", "none", false],
        ["Misplaced", "proposed", false],
        ["Untouched", "none", false],
      ]);

      // An approved task keeps the model it was approved with; another follows the coordinator's.
      const next = modelOf("gpt-6");
      yield* website.switchModel(next);
      const after = yield* plans(website);
      expect(after["By hand"]).toMatchObject({
        approval: "approved",
        modelSelection: COORDINATORS,
      });
      expect(after.Untouched!.modelSelection).toEqual(next);
      const stale = yield* website.approve([send("Untouched")]);
      expect(stale.results[0]!.refused?.reason).toBe("changed");

      // Approving again is how the user tries again.
      yield* savePlan(kit, "Same", { problem: "Branch exists", retry_at: LATER });
      expect((yield* plans(website)).Same!.waiting).toEqual({
        kind: "retry",
        at: LATER,
        message: "Branch exists",
      });
      yield* approve(website, ["Same"]);
      expect((yield* plans(website)).Same).toEqual(after.Same);
    }),
  ),
);

it.effect("an approval can be withdrawn until the task's start has begun", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      const worker = yield* kit.createThread("worker", website.projectId, website.initiativeId);
      yield* website.create("By hand");
      const proposed = ["Proposed", "Edited", "Starting", "Busy"];
      yield* website.propose(proposed.map((id) => proposal(id)));
      yield* approve(website, ["By hand", ...proposed]);
      yield* website.update("Edited", { title: "Changed" });
      yield* savePlan(kit, "Starting", { start_command_id: "start-1" });
      yield* website.update("Busy", { worker: worker.id });

      for (const id of ["By hand", "Proposed", "Edited"]) yield* website.withdraw(id);
      expect(yield* refusal(website.withdraw("Starting"))).toEqual({
        reason: "wrong-status",
        message: "A worker is already being started for this task.",
      });
      expect(yield* refusal(website.withdraw("Busy"))).toEqual({
        reason: "wrong-status",
        message: "This task already has a worker.",
      });
      const after = yield* plans(website);
      expect(
        Object.entries(after).map(([id, plan]) => [id, plan.approval, plan.queued, plan.starting]),
      ).toEqual([
        ["By hand", "none", false, false],
        ["Proposed", "proposed", false, false],
        ["Edited", "proposed", false, false],
        ["Starting", "approved", true, true],
        ["Busy", "none", false, false],
      ]);
    }),
  ),
);

it.effect("proposals are sent back together or not at all, with the user's note", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      yield* website.propose(["A", "B", "Edited", "Approved"].map((id) => proposal(id)));
      yield* approve(website, ["Edited", "Approved"]);
      yield* website.update("Edited", { title: "Changed" });
      const before = yield* kit.saved;
      expect(yield* refusal(website.sendBack(["A", "Approved"], "Split it"))).toEqual({
        reason: "wrong-status",
        message: `"Approved" isn't waiting for your approval.`,
      });
      expect(yield* refusal(website.sendBack(["A"], "n".repeat(2_001)))).toEqual({
        reason: "too-long",
        message: "The note can be at most 2,000 characters.",
      });
      expect(yield* kit.saved).toEqual(before);

      const longest = "n".repeat(2_000);
      yield* website.sendBack(["A", "Edited"], longest);
      yield* website.sendBack(["B"]);
      expect(yield* approvals(website)).toEqual({
        A: "none",
        B: "none",
        Edited: "none",
        Approved: "approved",
      });
      const after = yield* plans(website);
      expect(["A", "Edited", "B", "Approved"].map((id) => after[id]!.sentBack)).toEqual([
        { at: NOW, note: longest },
        { at: NOW, note: longest },
        { at: NOW, note: "" },
        undefined,
      ]);
    }),
  ),
);

it.effect("each kind of change either ends an approval or leaves it", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* alone(kit);
      type Update = Parameters<typeof website.update>[1];
      const agent = (input: Update) => (id: string) => website.update(id, input);
      const user = (input: Update) => (id: string) => website.update(id, input, "user");
      const propose = (input: Partial<InitiativeTaskProposal>) => (id: string) =>
        website.propose([{ id: taskId(id), ...input }]);
      const inLinear =
        (change: Parameters<typeof linear.issue>[1]) => (_: string, number: number) =>
          Effect.suspend(() => {
            linear.issue(number, change);
            return website.refresh();
          });
      const worker = (id: string) => kit.createThread(id, website.projectId, website.initiativeId);
      const link = (by: "user" | "agent") => (id: string) =>
        Effect.flatMap(worker(id), (thread) => website.update(id, { worker: thread.id }, by));
      const linkAndDelete = (id: string) =>
        Effect.gen(function* () {
          const thread = yield* worker(id);
          yield* website.update(id, { worker: thread.id });
          yield* kit.saveThread("thread.deleted", { ...thread, deletedAt: thread.createdAt });
        });
      const again = (id: string) => approve(website, [id]);
      const sameProposal = (id: string, number: number) =>
        propose({
          title: `Issue ${number}`,
          description: `Details ${number}`,
          waitsFor: [],
          modelSelection: COORDINATORS,
        })(id);

      // The approval, whether it is queued, and whether another fingerprint is shown, or none.
      const ended = ["changed", false, "new"] as const;
      const kept = ["approved", true, "same"] as const;
      const keptAsEdited = ["approved", true, "new"] as const;
      const usedUp = ["none", false, null] as const;
      const usedUpAndOpen = ["none", false, "same"] as const;
      const highEffort = modelOf("gpt-5", [{ id: "reasoningEffort", value: "high" }]);
      const rows = [
        ["agent: title", [agent({ title: "Changed" })], ended],
        ["agent: description", [agent({ description: "Changed" })], ended],
        ["agent: waits for", [propose({ waitsFor: [taskId("Base")] })], ended],
        ["agent: model", [propose({ modelSelection: modelOf("gpt-6") })], ended],
        ["agent: model options", [propose({ modelSelection: highEffort })], ended],
        ["agent: issue", [agent({ issue: issue("WEB-1") })], ended],
        ["Linear: title", [inLinear({ title: "Changed" })], ended],
        ["Linear: description", [inLinear({ description: "Changed" })], ended],
        [
          "Use Linear's text",
          [
            user({ title: "Mine" }),
            inLinear({ title: "Changed" }),
            (id: string) => website.useText(id),
          ],
          ended,
        ],
        ["user: title", [user({ title: "Mine" })], keptAsEdited],
        ["user: description", [user({ description: "Mine" })], keptAsEdited],
        ["user, once changed", [agent({ title: "Changed" }), user({ description: "Mine" })], ended],
        ["agent: order", [agent({ after: null })], kept],
        ["user: order", [user({ after: null })], kept],
        ["agent: expected files", [propose({ expectedFiles: ["src"] })], kept],
        ["agent: the same proposal", [sameProposal], kept],
        ["agent: worker", [link("agent")], usedUp],
        ["user: worker", [link("user")], usedUp],
        ["worker taken off", [link("agent"), user({ worker: null })], usedUpAndOpen],
        ["worker deleted", [linkAndDelete], usedUpAndOpen],
        ["worker deleted, approved again", [linkAndDelete, again], kept],
        ["agent: done", [agent({ resolution: "done" })], usedUp],
        ["user: canceled", [user({ resolution: "canceled" })], usedUp],
        ["reopened", [user({ resolution: "done" }), user({ resolution: null })], usedUpAndOpen],
        ["closed in Linear", [inLinear({ state: done })], ["approved", false, null]],
        ["reopened in Linear", [inLinear({ state: done }), inLinear({ state: started })], kept],
        [
          "closed in Linear, reopened in T3",
          [inLinear({ state: canceled }), user({ resolution: null })],
          usedUpAndOpen,
        ],
      ] as const;
      yield* website.create("Base");
      for (const index of rows.keys()) linear.issue(index + 1);
      yield* website.link(WEBSITE);
      const ids = new Map((yield* website.tasks).map((task) => [task.issue?.key, task.id]));
      const idOf = (index: number) => ids.get(`ENG-${index + 1}`)!;
      yield* approve(website, [...rows.keys()].map(idOf));

      for (const [index, [name, changes, after]] of rows.entries()) {
        const id = idOf(index);
        const before = (yield* plans(website))[id]!;
        expect([before.approval, before.queued], name).toEqual(["approved", true]);
        for (const change of changes) yield* change(id, index + 1);
        const { approval, queued, fingerprint } = (yield* plans(website))[id]!;
        const shown = fingerprint === before.fingerprint ? "same" : fingerprint && "new";
        expect([approval, queued, shown], name).toEqual(after);
      }
    }),
  ),
);

it.effect("a queued task shows the first reason it waits for", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, sql } = kit;
      const website = yield* alone(kit);
      for (const id of ["Open", "Done", "Dropped", "Dropped too", "Gone"])
        yield* website.create(id);
      yield* website.update("Done", { resolution: "done" });
      for (const id of ["Dropped", "Dropped too"]) {
        yield* website.update(id, { resolution: "canceled" });
      }
      const withIssue = ["Problem", "Moved", "Archived", "Deleted", "Hidden"];
      for (const [index, id] of withIssue.entries()) {
        linear.issue(index + 1);
        yield* website.create(id, { issue: issue(`ENG-${index + 1}`) });
      }
      yield* website.link(WEBSITE);
      const everyTask = ["Open", "Gone", "Dropped too", "Dropped"];
      yield* website.propose([
        ...withIssue.map((id) => proposal(id, { waitsFor: everyTask })),
        proposal("After canceled", { waitsFor: everyTask }),
        proposal("After open", { waitsFor: ["Done", "Open", "Gone"] }),
        proposal("Retry", { waitsFor: ["Done"] }),
        proposal("Retry over", { waitsFor: ["Done"] }),
        proposal("Starting", { waitsFor: everyTask }),
        proposal("Ready", { waitsFor: ["Done"] }),
        proposal("Not approved", { waitsFor: everyTask }),
      ]);
      const others = ["After canceled", "After open", "Retry", "Retry over", "Starting", "Ready"];
      const queued = [...withIssue, ...others];
      yield* approve(website, queued);
      linear.issue(1, { project: { id: BILLING } });
      linear.issue(2, { project: { id: BILLING } });
      linear.issue(3, { archivedAt: LATER });
      linear.issue(4, { trashed: true });
      linear.hide(5);
      yield* website.refresh();
      yield* sql`DELETE FROM initiative_tasks WHERE task_id = 'Gone'`;
      yield* savePlan(kit, "Problem", { problem: "Sign in to Codex" });
      const waitsToRetry = [...withIssue.slice(1), "After canceled", "After open", "Retry"];
      for (const id of waitsToRetry) {
        yield* savePlan(kit, id, { problem: "Codex is busy", retry_at: LATER });
      }
      yield* savePlan(kit, "Retry over", { problem: "Codex is busy", retry_at: NOW });
      yield* savePlan(kit, "Starting", { start_command_id: "start-1" });
      const stopped = { reason: "Codex failed three times", at: NOW };
      yield* sql`INSERT INTO initiative_queues ${sql.insert({
        coordinator_thread_id: website.initiativeId,
        stopped_reason: stopped.reason,
        stopped_at: stopped.at,
        created_at: NOW,
        updated_at: NOW,
      })}`;
      yield* website.pause;
      yield* website.archive;

      const shown = Effect.map(plans(website), (all) =>
        Object.fromEntries(
          [...queued, "Not approved"].map((id) => [
            id,
            [all[id]!.queued, all[id]!.problem, all[id]!.waiting],
          ]),
        ),
      );
      const waits = (waiting?: InitiativeTaskWait) => [true, undefined, waiting];
      const expected = (last?: InitiativeTaskWait) => ({
        Problem: [true, "Sign in to Codex", undefined],
        Moved: waits({ kind: "issue", mark: "moved" }),
        Archived: waits({ kind: "issue", mark: "archived" }),
        Deleted: waits({ kind: "issue", mark: "deleted" }),
        Hidden: waits({ kind: "issue", mark: "not-visible" }),
        "After canceled": waits({ kind: "canceled-task", taskId: taskId("Dropped too") }),
        "After open": waits({ kind: "tasks", taskIds: [taskId("Open"), taskId("Gone")] }),
        Retry: waits({ kind: "retry", at: LATER, message: "Codex is busy" }),
        "Retry over": waits(last),
        Starting: waits(),
        Ready: waits(last),
        "Not approved": [false, undefined, undefined],
      });
      expect((yield* website.planned).queue).toEqual({ limit: 3, stopped });
      expect(yield* shown).toEqual(expected({ kind: "archived" }));
      yield* website.unarchive;
      expect(yield* shown).toEqual(expected({ kind: "paused" }));
      yield* website.resume;
      expect(yield* shown).toEqual(expected({ kind: "queue-stopped" }));
      yield* sql`UPDATE initiative_queues SET stopped_reason = NULL, stopped_at = NULL`;
      expect(yield* shown).toEqual(expected());
    }),
  ),
);

const pullRequest = (number: number, state: PullRequestState | null): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "acme/website",
  number,
  url: `https://github.com/acme/website/pull/${number}`,
  source: "agent",
  linkedAt: NOW,
  snapshot:
    state === null
      ? null
      : {
          state,
          title: "Change",
          headBranch: `change-${number}`,
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: NOW,
        },
  stack: null,
});

it.effect("a task is done for the ones that wait for it once its work is", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* alone(kit);
      const now = yield* DateTime.now;
      const settled = { settledOverride: "settled", settledAt: now } as const;
      const reopened = { settledOverride: "active" } as const;
      const merged = { pullRequests: [pullRequest(1, "merged"), pullRequest(2, "merged")] };
      const partly = (state: PullRequestState | null) => ({
        pullRequests: [pullRequest(1, "merged"), pullRequest(2, state)],
      });
      const archived = { archivedAt: now };
      const deleted = { deletedAt: now };
      type Facts = Partial<OrchestrationV2AppThread>;
      const workers: ReadonlyArray<
        readonly [string, Facts, OrchestrationV2Run["status"], isDone: boolean]
      > = [
        ["turn finished", {}, "completed", false],
        ["turn finished, archived", archived, "completed", false],
        ["turn finished, deleted", deleted, "completed", false],
        ["settled", settled, "completed", true],
        ["settled, running", settled, "running", false],
        ["settled, failed", settled, "failed", false],
        ["settled, running, archived", { ...settled, ...archived }, "running", true],
        ["settled, failed, deleted", { ...settled, ...deleted }, "failed", true],
        ["merged", merged, "completed", true],
        ["merged and open", partly("open"), "completed", false],
        ["merged and closed", partly("closed"), "completed", false],
        ["merged and unknown", partly(null), "completed", false],
        ["merged, running", merged, "running", false],
        ["merged, failed", merged, "failed", false],
        ["merged, reopened", { ...merged, ...reopened }, "completed", false],
        ["merged, failed, archived", { ...merged, ...archived }, "failed", true],
        ["merged, reopened, archived", { ...merged, ...reopened, ...archived }, "completed", true],
        ["merged, reopened, deleted", { ...merged, ...reopened, ...deleted }, "completed", true],
      ];
      for (const [id, facts, lastTurn] of workers) {
        const worker = yield* kit.createThread(id, website.projectId, website.initiativeId);
        yield* kit.createRun(worker, lastTurn);
        yield* website.create(id, { worker: worker.id });
        const type =
          "deletedAt" in facts
            ? "thread.deleted"
            : "archivedAt" in facts
              ? "thread.archived"
              : "thread.metadata-updated";
        yield* kit.saveThread(type, { ...worker, ...facts });
      }
      for (const id of ["nothing", "marked done", "marked canceled"]) yield* website.create(id);
      yield* website.update("marked done", { resolution: "done" });
      yield* website.update("marked canceled", { resolution: "canceled" });
      const inLinear = ["Linear completed", "Linear canceled", "Linear completed, worker at work"];
      for (const [index, id] of inLinear.entries()) {
        linear.issue(index + 1);
        yield* website.create(id, { issue: issue(`ENG-${index + 1}`) });
      }
      const worker = yield* kit.createThread("at-work", website.projectId, website.initiativeId);
      yield* kit.createRun(worker, "completed");
      yield* website.update("Linear completed, worker at work", { worker: worker.id });
      yield* website.link(WEBSITE);
      for (const number of [1, 3]) linear.issue(number, { state: done });
      linear.issue(2, { state: canceled });
      yield* website.refresh();

      const outcomes: ReadonlyArray<readonly [string, "done" | "canceled" | "not done"]> = [
        ...workers.map(([id, , , isDone]) => [id, isDone ? "done" : "not done"] as const),
        ["nothing", "not done"],
        ["marked done", "done"],
        ["marked canceled", "canceled"],
        ["Linear completed", "done"],
        ["Linear canceled", "canceled"],
        ["Linear completed, worker at work", "not done"],
      ];
      const after = (id: string) => `after: ${id}`;
      yield* website.propose(outcomes.map(([id]) => proposal(after(id), { waitsFor: [id] })));
      yield* approve(
        website,
        outcomes.map(([id]) => after(id)),
      );
      const all = yield* plans(website);
      expect(Object.fromEntries(outcomes.map(([id]) => [id, all[after(id)]!.waiting]))).toEqual(
        Object.fromEntries(
          outcomes.map(([id, outcome]) => [
            id,
            {
              done: undefined,
              canceled: { kind: "canceled-task", taskId: id },
              "not done": { kind: "tasks", taskIds: [id] },
            }[outcome],
          ]),
        ),
      );
    }),
  ),
);

it.effect("an open list follows a pause, a resume and the coordinator's model", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      yield* website.create("Approved");
      yield* website.create("Not proposed");
      yield* approve(website, ["Approved"]);
      const next = Effect.map(yield* follow(website), (all) => [
        all.Approved!.waiting,
        all["Not proposed"]!.modelSelection.model,
      ]);
      expect(yield* next).toEqual([undefined, "gpt-5"]);
      yield* website.pause;
      expect(yield* next).toEqual([{ kind: "paused" }, "gpt-5"]);
      yield* website.resume;
      expect(yield* next).toEqual([undefined, "gpt-5"]);
      yield* website.switchModel(modelOf("gpt-6"));
      expect(yield* next).toEqual([undefined, "gpt-6"]);
    }),
  ),
);

it.effect("the worker limit is 3 until the user sets a whole number from 0 to 10", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      const other = yield* alone(kit, "other");
      yield* website.create("Untouched");
      const queue = Effect.map(website.planned, (list) => list.queue);
      expect(yield* queue).toEqual({ limit: 3, stopped: null });
      expect(yield* approvals(website)).toEqual({ Untouched: "none" });
      for (const limit of [0, 10, 7]) {
        yield* website.setWorkerLimit(limit);
        expect(yield* queue).toEqual({ limit, stopped: null });
      }
      for (const limit of [-1, 11, 1.5, Number.NaN]) {
        expect(yield* refusal(website.setWorkerLimit(limit))).toEqual({
          reason: "invalid",
          message: "Choose a whole number from 0 to 10.",
        });
      }
      expect(yield* queue).toEqual({ limit: 7, stopped: null });
      expect((yield* other.planned).queue).toEqual({ limit: 3, stopped: null });
    }),
  ),
);
