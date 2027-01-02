import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { InitiativeTaskProposal } from "@t3tools/contracts/initiativePlan";
import type {
  InitiativeTaskError,
  InitiativeTaskPlan,
  InitiativeTaskWait,
} from "@t3tools/contracts/initiativeTask";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestState } from "@t3tools/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { outOfDateWaits } from "@t3tools/shared/initiativeHolds";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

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
import { makeProviderThread } from "../../testkit/PersistenceFixtures.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";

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
        C: plan({ waitsFor: [taskId("A")], openWaits: [taskId("A")] }),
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
      expect((yield* plans(website)).A).toEqual({
        ...saved.A,
        waitsFor: ["B"],
        openWaits: ["B"],
      });

      // What it returns can be approved, also after it ended an earlier approval.
      yield* approve(website, ["A"]);
      const changed = plansOf(yield* website.propose([{ id: taskId("A"), waitsFor: [] }]));
      expect(changed.A!.approval).toBe("changed");
      expect(changed.A).toEqual((yield* plans(website)).A);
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

      const failures = [
        ["initiative_task_plans", "ABORT"],
        // As SQLite does by itself when the disk is full: it ends the whole transaction.
        ["initiative_task_plans", "ROLLBACK"],
        ["initiative_tasks", "ROLLBACK"],
      ] as const;
      for (const [table, action] of failures) {
        yield* kit.sql.unsafe(`
          CREATE TRIGGER refuse_last BEFORE INSERT ON ${table} WHEN NEW.task_id = 'C'
          BEGIN SELECT RAISE(${action}, 'disk full'); END
        `);
        const call = website.propose([
          proposal("A"),
          proposal("Base", { title: "B" }),
          proposal("C"),
        ]);
        expect(yield* Effect.flip(call), `${action} in ${table}`).toMatchObject({
          reason: "failed",
          message: "Could not save the proposal. Nothing was saved.",
          cause: expect.anything(),
        });
        expect(yield* kit.saved).toEqual(before);
        yield* kit.sql`DROP TRIGGER refuse_last`;
      }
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
      const byHand = ["By hand", "Gone", "Untouched", "Reopened", "Taken off"];
      for (const id of byHand) yield* website.create(id);
      const seen = yield* plans(website);
      expect(yield* website.opened("Same")).toEqual({
        id: "Same",
        description: "",
        fingerprint: seen.Same!.fingerprint,
        updatedAt: expect.any(String),
      });
      yield* website.update("Edited", { description: "Drop the table" });
      yield* website.update("Busy", { worker: worker.id });
      yield* website.update("Finished", { resolution: "canceled" });
      // Decided on in the meantime, though nobody proposed or approved them.
      yield* website.update("Reopened", { resolution: "done" });
      yield* website.update("Reopened", { resolution: null });
      yield* website.update("Taken off", { worker: worker.id });
      yield* website.update("Taken off", { worker: null });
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
        send("Reopened"),
        send("Taken off"),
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
        ["Reopened", "changed", changed],
        ["Taken off", "changed", changed],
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
        ["Reopened", "none", false],
        ["Taken off", "none", false],
      ]);

      // An approved task keeps the model it was approved with; another follows the coordinator's.
      const next = modelOf("gpt-6");
      yield* website.switchModel(next);
      const after = yield* plans(website);
      expect(after["By hand"]).toMatchObject({
        approval: "approved",
        modelSelection: COORDINATORS,
      });
      for (const id of ["Untouched", "Reopened", "Taken off"]) {
        expect(after[id]!.modelSelection, id).toEqual(next);
      }
      const stale = yield* website.approve([send("Untouched")]);
      expect(stale.results[0]!.refused?.reason).toBe("changed");

      // Approving again is how the user tries again.
      yield* savePlan(kit, "Same", { problem: "Branch exists", retry_at: LATER });
      expect((yield* plans(website)).Same!.waiting).toEqual({
        kind: "retry",
        at: LATER,
        message: "Branch exists",
        cause: "start-failed",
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
      const proposed = ["Proposed", "Edited", "Starting", "Starting, edited", "Busy"];
      yield* website.propose(proposed.map((id) => proposal(id)));
      yield* approve(website, ["By hand", ...proposed]);
      yield* website.update("Edited", { title: "Changed" });
      for (const id of ["Starting", "Starting, edited", "Busy"]) {
        yield* savePlan(kit, id, { start_command_id: "start-1" });
      }
      yield* website.update("Starting, edited", { title: "Changed" });
      yield* website.update("Busy", { worker: worker.id });

      for (const id of ["By hand", "Proposed", "Edited"]) yield* website.withdraw(id);
      const isStarting = "A worker is already being started for this task.";
      expect(yield* refusal(website.withdraw("Starting"))).toEqual({
        reason: "wrong-status",
        message: isStarting,
      });
      expect(yield* refusal(website.withdraw("Busy"))).toEqual({
        reason: "wrong-status",
        message: "This task already has a worker.",
      });
      // Nor can anything else about the approval change under a running start.
      expect((yield* refusal(website.sendBack(["Starting, edited"]))).reason).toBe("wrong-status");
      const shown = yield* plans(website);
      const { results } = yield* website.approve(
        ["Starting", "Starting, edited"].map((id) => ({
          id: taskId(id),
          fingerprint: shown[id]!.fingerprint!,
        })),
      );
      const refused = { reason: "has-worker", message: isStarting };
      expect(results.map((result) => result.refused)).toEqual([refused, refused]);

      // Linking the worker ended the start: it isn't shown again once that worker is gone.
      yield* kit.saveThread("thread.deleted", { ...worker, deletedAt: worker.createdAt });
      expect(
        Object.entries(yield* plans(website)).map(([id, plan]) => [
          id,
          plan.approval,
          plan.queued,
          plan.starting,
        ]),
      ).toEqual([
        ["By hand", "none", false, false],
        ["Proposed", "proposed", false, false],
        ["Edited", "proposed", false, false],
        ["Starting", "approved", true, true],
        ["Starting, edited", "changed", false, true],
        ["Busy", "none", false, false],
      ]);
    }),
  ),
);

it.effect("only a task that was proposed or put on hold keeps its model without its approval", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      const edited = ["Sent back", "Held", "Lifted"];
      for (const id of ["Withdrawn", "Reopened", ...edited]) yield* website.create(id);
      yield* website.propose([proposal("Proposed")]);
      yield* approve(website, ["Withdrawn", "Reopened", ...edited, "Proposed"]);
      for (const id of ["Withdrawn", "Proposed"]) yield* website.withdraw(id);
      for (const id of edited) yield* website.update(id, { description: "More" });
      yield* website.sendBack(["Sent back"]);
      yield* website.putOnHold(["Held", "Lifted"]);
      yield* website.update("Reopened", { resolution: "done" });
      yield* website.update("Reopened", { resolution: null });
      yield* website.switchModel(modelOf("gpt-6"));
      yield* website.takeOffHold("Lifted");
      const models = Object.entries(yield* plans(website)).map(([id, { modelSelection }]) => [
        id,
        modelSelection.model,
      ]);
      expect(models).toEqual([
        ["Withdrawn", "gpt-6"],
        ["Reopened", "gpt-6"],
        ["Sent back", "gpt-6"],
        ["Held", "gpt-5"],
        ["Lifted", "gpt-5"],
        ["Proposed", "gpt-5"],
      ]);
    }),
  ),
);

it.effect("two initiatives that follow one Linear project keep their own approvals", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      for (const number of [1, 2, 3, 4]) kit.linear.issue(number);
      const website = yield* alone(kit);
      const other = yield* alone(kit, "other");
      yield* website.link(WEBSITE);
      yield* other.link(WEBSITE);
      const ids = (yield* website.tasks).map(({ id }) => id);
      expect((yield* other.tasks).map(({ id }) => id)).toEqual(ids);
      const [finished, edited, proposed] = [ids[0]!, ids[1]!, ids[2]!];

      yield* approve(website, ids);
      expect(Object.values(yield* approvals(other))).toEqual(Array(4).fill("none"));
      yield* approve(other, ids);
      const others = Effect.map(kit.saved, (saved) =>
        saved.plans.filter((row) => row.coordinator_thread_id === other.initiativeId),
      );
      const before = yield* others;
      expect(before).toHaveLength(4);
      yield* website.update(finished, { resolution: "done" });
      yield* website.update(edited, { title: "Mine" }, "user");
      yield* website.propose([proposal(proposed, { waitsFor: [edited] })]);
      yield* website.withdraw(edited);
      expect(yield* others).toEqual(before);
      expect(Object.values(yield* approvals(other))).toEqual(Array(4).fill("approved"));
    }),
  ),
);

it.effect("an archived initiative takes no change to its plan or its limit", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      yield* website.propose(["Proposed", "Approved", "On hold"].map((id) => proposal(id)));
      yield* approve(website, ["Approved"]);
      yield* website.putOnHold(["On hold"]);
      const { fingerprint } = (yield* plans(website)).Proposed!;
      yield* website.archive;
      const before = yield* kit.saved;
      const calls = [
        Effect.asVoid(website.propose([proposal("New")])),
        Effect.asVoid(website.approve([{ id: taskId("Proposed"), fingerprint: fingerprint! }])),
        website.withdraw("Approved"),
        website.sendBack(["Proposed"]),
        website.putOnHold(["Proposed"]),
        website.takeOffHold("On hold"),
        website.setWorkerLimit(5),
        website.continueQueue(NOW),
      ];
      for (const call of calls) {
        expect(yield* refusal(call)).toEqual({
          reason: "wrong-status",
          message: "This initiative is archived. Unarchive it to continue.",
        });
      }
      expect(yield* kit.saved).toEqual(before);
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

      const seen = yield* plans(website);
      const longest = "n".repeat(2_000);
      yield* website.sendBack(["A", "Edited"], longest);
      yield* website.sendBack(["B"]);
      // Another window still shows them as they were proposed.
      const { results } = yield* website.approve(
        ["A", "B"].map((id) => ({ id: taskId(id), fingerprint: seen[id]!.fingerprint! })),
      );
      expect(results.map(({ refused }) => refused?.reason)).toEqual(["changed", "changed"]);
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

it.effect("the user puts proposals on hold together or not at all, and takes each off again", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      const own = modelOf("gpt-5-mini");
      yield* website.propose([
        ...["A", "B", "C", "Edited", "Approved"].map((id) => proposal(id)),
        proposal("After", { waitsFor: ["A"], modelSelection: own, expectedFiles: ["src"] }),
      ]);
      yield* approve(website, ["Edited", "Approved"]);
      yield* website.update("Edited", { title: "Changed" });
      const before = yield* kit.saved;
      const seen = yield* plans(website);
      const notWaiting = (id: string) => ({
        reason: "wrong-status",
        message: `"${id}" isn't waiting for your approval.`,
      });
      expect(yield* refusal(website.putOnHold(["A", "Approved"], "Not yet"))).toEqual(
        notWaiting("Approved"),
      );
      expect(yield* refusal(website.putOnHold(["A"], "n".repeat(2_001)))).toEqual({
        reason: "too-long",
        message: "The note can be at most 2,000 characters.",
      });
      expect(yield* kit.saved).toEqual(before);
      yield* kit.sql`
        CREATE TRIGGER refuse_plans BEFORE UPDATE ON initiative_task_plans
        WHEN old.task_id = 'After' BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      expect((yield* refusal(website.putOnHold(["A", "After"]))).message).toBe(
        "T3 Code couldn't put the tasks on hold. Nothing was changed. Try again.",
      );
      expect(yield* kit.saved).toEqual(before);
      yield* kit.sql`DROP TRIGGER refuse_plans`;

      yield* TestClock.setTime(1_000);
      yield* website.putOnHold(["After"]);
      yield* website.putOnHold(["A", "Edited"], "  Not yet\n");
      const at = "1970-01-01T00:00:01.000Z";
      const held = yield* plans(website);
      expect(
        Object.entries(held).map(([id, plan]) => [id, plan.approval, plan.onHold, plan.sentBack]),
      ).toEqual([
        ["A", "none", { at, note: "Not yet" }, undefined],
        ["B", "proposed", undefined, undefined],
        ["C", "proposed", undefined, undefined],
        ["Edited", "none", { at, note: "Not yet" }, undefined],
        ["Approved", "approved", undefined, undefined],
        ["After", "none", { at, note: "" }, undefined],
      ]);
      expect([held.B, held.C, held.Approved]).toEqual([seen.B, seen.C, seen.Approved]);
      // Another window still shows it as it was proposed.
      expect(yield* refusal(website.putOnHold(["B", "A"]))).toEqual(notWaiting("A"));
      const { results } = yield* website.approve([
        { id: taskId("After"), fingerprint: seen.After!.fingerprint! },
      ]);
      expect(results[0]!.refused?.reason).toBe("changed");
      expect(yield* plans(website)).toEqual(held);

      yield* website.switchModel(modelOf("gpt-6"));
      yield* kit.sql`
        CREATE TRIGGER refuse_plans BEFORE UPDATE ON initiative_task_plans
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      expect((yield* refusal(website.takeOffHold("After"))).message).toBe(
        "T3 Code couldn't take the task off hold. Try again.",
      );
      yield* kit.sql`DROP TRIGGER refuse_plans`;
      yield* website.takeOffHold("After");
      // Only the fingerprint is new, so that nothing sent before the hold approves it.
      expect((yield* plans(website)).After).toEqual({
        ...seen.After,
        fingerprint: expect.any(String),
      });
      expect((yield* plans(website)).After!.fingerprint).not.toBe(seen.After!.fingerprint);
      yield* website.takeOffHold("Edited");
      expect((yield* plans(website)).Edited).toMatchObject({ approval: "proposed" });
      const lifted = yield* kit.saved;
      for (const id of ["After", "B", "Approved"]) yield* website.takeOffHold(id);
      expect(yield* kit.saved).toEqual(lifted);
      expect(yield* refusal(website.takeOffHold("Gone"))).toEqual({
        reason: "not-found",
        message: "Task not found.",
      });

      // Approving one on hold ends the hold for good, also once that is withdrawn.
      yield* approve(website, ["A"]);
      expect((yield* plans(website)).A).toMatchObject({ approval: "approved", queued: true });
      expect((yield* plans(website)).A).not.toHaveProperty("onHold");
      yield* website.withdraw("A");
      expect((yield* plans(website)).A).toMatchObject({
        approval: "proposed",
        modelSelection: COORDINATORS,
      });
      expect((yield* plans(website)).A).not.toHaveProperty("onHold");
    }),
  ),
);

it.effect("nothing is put on hold together with a task that was finished in Linear", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      kit.linear.issue(1, { title: "From Linear", state: started });
      yield* website.link(WEBSITE);
      const { id } = (yield* website.planned).tasks[0]!;
      yield* website.propose([proposal("Open"), proposal(id, { title: "From Linear" })]);
      kit.linear.issue(1, { title: "From Linear", state: done });
      yield* website.refresh("button");
      const before = yield* kit.saved;
      expect(yield* refusal(website.putOnHold(["Open", id], "Not yet"))).toEqual({
        reason: "wrong-status",
        message: `"From Linear" isn't waiting for your approval.`,
      });
      expect(yield* kit.saved).toEqual(before);
    }),
  ),
);

it.effect("a task on hold is proposed again only once the user has brought it up", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const thread = ThreadId.make("somewhere");
      const run = RunId.make("run:somewhere");
      const fromUser = {};
      // What is saved after the hold, if anything, and whether that lets the coordinator go on.
      const messages = {
        none: [null, false],
        "the user, web": [fromUser, true],
        "the user, mobile": [{ creationSource: "mobile" }, true],
        "the user, in another chat": [{ threadId: thread }, false],
        "the app, compacting when the user returns": [
          { text: "/compact", idleCompaction: "onReturn" },
          false,
        ],
        "an answer of the coordinator": [{ role: "assistant", createdBy: "agent" }, false],
        "an agent": [{ createdBy: "agent", creationSource: "mcp" }, false],
        "another thread": [{ senderThreadId: thread }, false],
        "a linked environment": [
          { linkedSender: { environmentId: "environment", threadId: thread, title: "Else" } },
          false,
        ],
        "T3 Code": [{ createdBy: "system", creationSource: "server" }, false],
        "T3 Code for the user": [{ creationSource: "server" }, false],
        "a schedule": [{ scheduledTaskId: "scheduled" }, false],
        "a guest": [
          {
            context: {
              version: 1,
              guest: { guestMessageId: "guest", name: "Gus", text: "Go on" },
              records: [],
            },
          },
          false,
        ],
        "a notification": [
          {
            notification: {
              source: { kind: "delegated_task", taskIds: [] },
              outcome: "completed",
              summary: "Done",
            },
          },
          false,
        ],
        "a worker's result": [
          { delegatedCompletion: { parentRunId: run, generation: 1, taskIds: [] } },
          false,
        ],
        "a workflow": [{ workflowScript: true }, false],
      } as const;
      const say = (initiative: LinkedInitiative, at: number, change: object) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(at);
          const now = yield* DateTime.now;
          const payload = {
            id: MessageId.make(`message:${initiative.initiativeId}:${at}`),
            threadId: initiative.initiativeId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Go on with Held.",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            ...change,
          } as OrchestrationV2ConversationMessage;
          yield* kit.record({ type: "message.updated", threadId: payload.threadId, payload });
        });
      yield* kit.createThread(thread, yield* kit.createProject("else", null));
      const cases = Object.entries(messages).flatMap(([name, [change, isUsers]]) =>
        ([undefined, false, true] as const).map(
          (userRaised) => [name, change, userRaised, isUsers && userRaised === true] as const,
        ),
      );
      const outcomes: Array<readonly [string, boolean | undefined, boolean]> = [];
      for (const [index, [name, change, userRaised, allowed]] of cases.entries()) {
        const website = yield* alone(kit, `website-${index}`);
        const start = index * 10_000;
        yield* website.propose([proposal("Held"), proposal("Waiting")]);
        // What the user wrote before the hold doesn't count.
        yield* say(website, start + 1_000, fromUser);
        yield* TestClock.setTime(start + 2_000);
        yield* website.putOnHold(["Held"], "Not yet");
        if (change !== null) yield* say(website, start + 3_000, change);
        yield* TestClock.setTime(start + 4_000);
        const raised = userRaised === undefined ? {} : { userRaised };
        // Nothing of it matters for a task that isn't on hold.
        yield* website.propose([proposal("Waiting", { title: "Renamed", ...raised })]);
        const before = yield* website.planned;
        const again = website.propose([
          proposal("New"),
          proposal("Held", { title: "Other words", ...raised }),
        ]);
        if (allowed) {
          yield* again;
          const { Held } = yield* plans(website);
          expect.soft(Held, name).toMatchObject({ approval: "proposed" });
          expect.soft(Held, name).not.toHaveProperty("onHold");
        } else {
          expect.soft(yield* Effect.flip(again), name).toMatchObject({
            reason: "wrong-status",
            message:
              'The user put these tasks on hold: "Held" (Held). Nothing was saved. Leave them alone and propose the other tasks without them. Once the user has written here after the hold and brought one up, propose it again with userRaised set to true.',
          });
          expect.soft(yield* website.planned, name).toEqual(before);
        }
        outcomes.push([name, userRaised, (yield* plans(website)).Held!.onHold === undefined]);
      }
      expect(outcomes).toEqual(cases.map(([name, , raised, allowed]) => [name, raised, allowed]));

      // Each one goes by its own hold.
      const website = yield* alone(kit, "several");
      const start = cases.length * 10_000;
      yield* website.propose(["A", "B", "C"].map((id) => proposal(id)));
      yield* website.putOnHold(["A"]);
      yield* say(website, start, fromUser);
      yield* TestClock.setTime(start + 1_000);
      yield* website.putOnHold(["B", "C"]);
      const userRaised = true;
      const all = ["A", "B", "C"].map((id) => proposal(id, { userRaised }));
      expect((yield* refusal(website.propose(all))).message).toMatch(
        /^The user put these tasks on hold: "B" \(B\), "C" \(C\)\. Nothing was saved\./,
      );
      expect(yield* approvals(website)).toEqual({ A: "none", B: "none", C: "none" });
      yield* website.propose(all.slice(0, 1));
      expect(yield* approvals(website)).toEqual({ A: "proposed", B: "none", C: "none" });

      // A message that a turn ended without reading is saved again, with the time of that.
      const unread = { id: MessageId.make("message:unread") };
      yield* website.takeOffHold("B");
      yield* say(website, start + 2_000, unread);
      yield* TestClock.setTime(start + 3_000);
      yield* website.putOnHold(["B"]);
      yield* say(website, start + 4_000, unread);
      expect((yield* refusal(website.propose(all.slice(1, 2)))).reason).toBe("wrong-status");
    }),
  ),
);

it.effect("only the user ends a hold, whatever else happens to the task", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      type Update = Parameters<typeof website.update>[1];
      const agent = (input: Update) => (id: string) => website.update(id, input);
      const user = (input: Update) => (id: string) => website.update(id, input, "user");
      const worker = (id: string) => kit.createThread(id, website.projectId, website.initiativeId);
      const link = (id: string) =>
        Effect.flatMap(worker(id), (thread) => website.update(id, { worker: thread.id }));
      const linkAndDelete = (id: string) =>
        Effect.gen(function* () {
          const thread = yield* worker(id);
          yield* website.update(id, { worker: thread.id });
          yield* kit.saveThread("thread.deleted", { ...thread, deletedAt: thread.createdAt });
        });
      const rows = [
        ["nothing", [], true],
        ["agent: title and description", [agent({ title: "Else", description: "More" })], true],
        ["agent: issue", [agent({ issue: issue("WEB-1") })], true],
        ["agent: order", [agent({ after: null })], true],
        ["user: title", [user({ title: "Mine" })], true],
        ["agent: worker", [link], false],
        ["agent: worker and off again", [link, agent({ worker: null })], true],
        ["worker deleted", [linkAndDelete], true],
        ["agent: done", [agent({ resolution: "done" })], false],
        [
          "agent: canceled and back",
          [agent({ resolution: "canceled" }), agent({ resolution: null })],
          true,
        ],
        ["user: done and back", [user({ resolution: "done" }), user({ resolution: null })], true],
        ["withdrawn", [(id: string) => website.withdraw(id)], true],
      ] as const;
      yield* website.propose(rows.map(([name]) => proposal(name)));
      yield* website.putOnHold(
        rows.map(([name]) => name),
        "Not yet",
      );
      for (const [name, changes] of rows) for (const change of changes) yield* change(name);
      yield* website.pause;
      yield* website.resume;
      yield* website.archive;
      yield* website.unarchive;
      const after = yield* plans(website);
      expect(rows.map(([name]) => [name, after[name]!.approval, after[name]!.onHold])).toEqual(
        rows.map(([name, , shown]) => [
          name,
          "none",
          shown ? { at: NOW, note: "Not yet" } : undefined,
        ]),
      );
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
      const agentRestores = (id: string, number: number) =>
        website.update(id, { title: `Issue ${number}` });
      const userRestores = (id: string, number: number) =>
        website.update(id, { title: `Issue ${number}` }, "user");
      const linearRestores = (id: string, number: number) =>
        inLinear({ title: `Issue ${number}` })(id, number);
      const issueAgain =
        (change: { key?: string; address?: string; externalId?: string } = {}) =>
        (id: string, number: number) => {
          const { key = "ENG", address = "", ...rest } = change;
          const url = `${issueUrl(`ENG-${number}`)}${address}`;
          return website.update(id, { issue: { ...issue(`${key}-${number}`), url, ...rest } });
        };

      // The approval, whether it is queued, whether another fingerprint is shown, or none, and why
      // the request that first approved it is refused when it arrives again.
      const ended = ["changed", false, "new", "changed"] as const;
      const kept = ["approved", true, "same", undefined] as const;
      const keptAsEdited = ["approved", true, "new", "changed"] as const;
      const hasWorker = ["none", false, null, "has-worker"] as const;
      const finished = ["none", false, null, "finished"] as const;
      const gone = ["none", false, "new", "changed"] as const;
      const highEffort = modelOf("gpt-5", [{ id: "reasoningEffort", value: "high" }]);
      const otherAccount = { ...COORDINATORS, instanceId: ProviderInstanceId.make("codex-work") };
      const rows = [
        ["nothing", [], kept],
        ["withdrawn", [(id: string) => website.withdraw(id)], gone],
        [
          "sent back, title and back",
          [
            agent({ title: "Changed" }),
            (id: string) => website.sendBack([id], "Split it"),
            agentRestores,
          ],
          gone,
        ],
        ["agent: title", [agent({ title: "Changed" })], ended],
        ["agent: description", [agent({ description: "Changed" })], ended],
        ["agent: waits for", [propose({ waitsFor: [taskId("Base")] })], ended],
        ["agent: model", [propose({ modelSelection: modelOf("gpt-6") })], ended],
        ["agent: model options", [propose({ modelSelection: highEffort })], ended],
        ["agent: model account", [propose({ modelSelection: otherAccount })], ended],
        ["agent: issue", [agent({ issue: issue("WEB-1") })], ended],
        ["agent: only the issue's permanent id", [issueAgain({ externalId: "another-id" })], ended],
        ["agent: the same issue", [issueAgain()], kept],
        ["agent: the same issue, titled", [issueAgain({ address: "/its-title" })], kept],
        ["agent: the same issue, queried", [issueAgain({ address: "?view=board" })], kept],
        ["agent: the same issue, lower case", [issueAgain({ key: "eng" })], kept],
        ["user: issue", [user({ issue: issue("WEB-2") })], keptAsEdited],
        [
          "closed in Linear, user: other issue",
          [inLinear({ state: done }), user({ issue: issue("WEB-3") })],
          ended,
        ],
        [
          "closed in Linear, user: no issue",
          [inLinear({ state: canceled }), user({ issue: null })],
          ended,
        ],
        [
          "moved in Linear, user: no issue",
          [inLinear({ project: { id: BILLING } }), user({ issue: null })],
          ended,
        ],
        ["agent: title and back", [agent({ title: "Changed" }), agentRestores], ended],
        [
          "agent: waits for and back",
          [propose({ waitsFor: [taskId("Base")] }), propose({ waitsFor: [] })],
          ended,
        ],
        [
          "agent: model and back",
          [
            propose({ modelSelection: modelOf("gpt-6") }),
            propose({ modelSelection: COORDINATORS }),
          ],
          ended,
        ],
        ["Linear: title and back", [inLinear({ title: "Changed" }), linearRestores], ended],
        ["agent: title, user: back", [agent({ title: "Changed" }), userRestores], ended],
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
        ["agent: worker", [link("agent")], hasWorker],
        ["user: worker", [link("user")], hasWorker],
        ["worker taken off", [link("agent"), user({ worker: null })], gone],
        ["worker deleted", [linkAndDelete], gone],
        ["worker deleted, approved again", [linkAndDelete, again], keptAsEdited],
        ["agent: done", [agent({ resolution: "done" })], finished],
        ["user: canceled", [user({ resolution: "canceled" })], finished],
        ["reopened", [user({ resolution: "done" }), user({ resolution: null })], gone],
        ["closed in Linear", [inLinear({ state: done })], ["approved", false, null, "finished"]],
        ["reopened in Linear", [inLinear({ state: done }), inLinear({ state: started })], kept],
        [
          "closed in Linear, reopened in T3",
          [inLinear({ state: canceled }), user({ resolution: null })],
          gone,
        ],
      ] as const;
      yield* website.create("Base");
      for (const index of rows.keys()) linear.issue(index + 1);
      yield* website.link(WEBSITE);
      const ids = new Map((yield* website.tasks).map((task) => [task.issue?.key, task.id]));
      const idOf = (index: number) => ids.get(`ENG-${index + 1}`)!;
      yield* approve(website, [...rows.keys()].map(idOf));

      // Not proposed, and without its issue's permanent id until a refresh adds it.
      yield* website.create("By hand", { issue: issue("ENG-100") });
      yield* approve(website, ["By hand"]);
      const byHand = (yield* plans(website))["By hand"];
      linear.issue(100);
      yield* website.refresh();
      expect((yield* website.tasks).at(-1)!.issue).toMatchObject({ externalId: "issue-100" });
      expect((yield* plans(website))["By hand"]).toEqual(byHand);

      const outcomes: Record<string, ReadonlyArray<unknown>> = {};
      for (const [index, [name, changes]] of rows.entries()) {
        const id = idOf(index);
        const read = Effect.map(plans(website), (all) => all[id]!);
        const before = yield* read;
        expect([before.approval, before.queued], name).toEqual(["approved", true]);
        for (const change of changes) yield* change(id, index + 1);
        const plan = yield* read;
        const { approval, queued, fingerprint } = plan;
        const shown = fingerprint === before.fingerprint ? "same" : fingerprint && "new";
        const { results } = yield* website.approve([{ id, fingerprint: before.fingerprint! }]);
        outcomes[name] = [approval, queued, shown, results[0]!.refused?.reason];
        // Also what the request arrives at: a note stays, and nothing is queued by it.
        expect.soft(yield* read, name).toEqual(plan);
      }
      expect(outcomes).toEqual(Object.fromEntries(rows.map(([name, , after]) => [name, after])));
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
      linear.issue(6, { state: canceled });
      yield* website.create("Dropped issue", { issue: issue("ENG-6") });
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
        proposal("After issue", { waitsFor: ["Dropped issue", "Open"] }),
      ]);
      const marks = Object.fromEntries(outOfDateWaits(yield* website.planned));
      expect(marks["After issue"]).toEqual(["Open"]);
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
        Retry: waits({
          kind: "retry",
          at: LATER,
          message: "Codex is busy",
          cause: "start-failed",
        }),
        "Retry over": waits(last),
        Starting: waits(),
        Ready: waits(last),
        "Not approved": [false, undefined, undefined],
      });
      const queue = Effect.map(website.planned, (list) => list.queue);
      expect(yield* queue).toEqual({ limit: 3, stopped, halted: "archived" });
      expect(yield* shown).toEqual(expected({ kind: "archived" }));
      yield* website.unarchive;
      expect(yield* queue).toEqual({ limit: 3, stopped, halted: "paused" });
      expect(yield* shown).toEqual(expected({ kind: "paused" }));
      yield* website.resume;
      expect(yield* queue).toEqual({ limit: 3, stopped });
      expect(yield* shown).toEqual(expected({ kind: "queue-stopped" }));
      yield* sql`UPDATE initiative_queues SET stopped_reason = NULL, stopped_at = NULL`;
      expect(yield* shown).toEqual(expected());
    }),
  ),
);

const needsCode = (id: string, why = `Uses what ${id} builds.`) =>
  ({ taskId: taskId(id), kind: "needs-code", why }) as const;
const sameFiles = (id: string, ...files: ReadonlyArray<string>) =>
  ({ taskId: taskId(id), kind: "same-files", files }) as const;

it.effect("only the user removes a dependency, from exactly the task they were shown", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      const others = ["R", "S"];
      const waiting = ["A", "Batch", "Plain first", "Withdrawn", "Sent back", "Again", "Lost"];
      for (const id of others) yield* website.create(id);
      const waits = { waitsFor: others, waitReasons: [needsCode("R"), needsCode("S")] };
      yield* website.propose(waiting.map((id) => proposal(id, waits)));
      yield* approve(
        website,
        waiting.filter((id) => id !== "Sent back"),
      );
      /** The menu as it is open now: what it shows, and what it sends for each dependency. */
      const open = Effect.fnUntraced(function* (id: string) {
        const { fingerprint } = (yield* plans(website))[id]!;
        return (other: string) => ({
          id: taskId(id),
          fingerprint: fingerprint!,
          withoutWaitingFor: taskId(other),
        });
      });
      const send = (...clicks: Parameters<LinkedInitiative["approve"]>[0]) =>
        Effect.map(website.approve(clicks), ({ results }) =>
          results.map(({ refused }) => refused?.reason ?? null),
        );
      const shown = Effect.fnUntraced(function* (id: string) {
        const { approval, waitsFor, waitReasons } = (yield* plans(website))[id]!;
        return { approval, waitsFor, waitReasons };
      });
      const onlyS = { approval: "approved", waitsFor: ["S"], waitReasons: [needsCode("S")] };
      const untouched = { approval: "approved", ...waits };

      // Two devices show the same task. The second one is told that it changed.
      const onBoth = yield* open("A");
      expect(yield* send(onBoth("R"))).toEqual([null]);
      expect(yield* send(onBoth("S"))).toEqual(["changed"]);
      expect(yield* send(onBoth("R"))).toEqual(["changed"]);
      expect(yield* shown("A")).toEqual(onlyS);

      const batch = yield* open("Batch");
      expect(yield* send(batch("R"), batch("S"))).toEqual([null, "changed"]);
      expect(yield* shown("Batch")).toEqual(onlyS);
      const plainFirst = (yield* open("Plain first"))("R");
      const { withoutWaitingFor: _, ...plain } = plainFirst;
      expect(yield* send(plain, plainFirst)).toEqual([null, "changed"]);
      expect(yield* shown("Plain first")).toEqual(untouched);

      const withdrawn = yield* open("Withdrawn");
      yield* website.withdraw("Withdrawn");
      expect(yield* send(withdrawn("R"))).toEqual(["changed"]);
      expect(yield* shown("Withdrawn")).toEqual({ ...untouched, approval: "proposed" });
      const sentBack = yield* open("Sent back");
      yield* website.sendBack(["Sent back"]);
      expect(yield* send(sentBack("R"))).toEqual(["changed"]);
      expect(yield* shown("Sent back")).toEqual({ ...untouched, approval: "none" });

      // R was removed and is back, so the first click is about another decision.
      const first = (yield* open("Again"))("R");
      expect(yield* send(first)).toEqual([null]);
      yield* website.propose([proposal("Again", { waitsFor: others })]);
      yield* approve(website, ["Again"]);
      expect(yield* send(first)).toEqual(["changed"]);
      expect((yield* shown("Again")).waitsFor).toEqual(others);
      const second = (yield* open("Again"))("R");
      expect(yield* send(second)).toEqual([null]);
      expect(yield* shown("Again")).toEqual(onlyS);
      const gone = (yield* open("Again"))("R");
      const before = yield* kit.saved;
      expect(yield* send(gone)).toEqual(["changed"]);
      expect(yield* kit.saved).toEqual(before);

      const lost = (yield* open("Lost"))("R");
      yield* kit.sql`
        CREATE TRIGGER refuse_approval BEFORE UPDATE OF approved_fingerprint
        ON initiative_task_plans WHEN NEW.task_id = 'Lost'
          AND NEW.approved_fingerprint IS NOT OLD.approved_fingerprint
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      expect(yield* Effect.flip(website.approve([lost]))).toMatchObject({ reason: "failed" });
      expect(yield* kit.saved).toEqual(before);
      yield* kit.sql`DROP TRIGGER refuse_approval`;
      expect(yield* send(lost)).toEqual([null]);
      expect(yield* send(lost)).toEqual(["changed"]);
      expect(yield* shown("Lost")).toEqual(onlyS);
    }),
  ),
);

it.effect("a menu from before a dependency went and came back removes nothing", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      yield* website.create("R");
      const ids = ["Changed", "Proposed"];
      const waits = { waitsFor: ["R"] };
      yield* website.propose(ids.map((id) => proposal(id, waits)));
      yield* approve(website, ["Changed"]);
      yield* website.propose([proposal("Changed", { description: "More" })]);
      const shown = yield* plans(website);
      expect(shown.Changed!.approval).toBe("changed");
      yield* website.propose(ids.map((id) => proposal(id, { waitsFor: [] })));
      yield* website.propose(ids.map((id) => proposal(id, waits)));
      yield* approve(website, ids);

      const before = yield* kit.saved;
      const { results } = yield* website.approve(
        ids.map((id) => ({
          id: taskId(id),
          fingerprint: shown[id]!.fingerprint!,
          withoutWaitingFor: taskId("R"),
        })),
      );
      expect(results.map(({ refused }) => refused?.reason)).toEqual(["changed", "changed"]);
      expect(yield* kit.saved).toEqual(before);

      // The same dependencies again are no change.
      yield* website.propose(ids.map((id) => proposal(id, { waitsFor: ["R", "R"] })));
      expect(yield* approvals(website)).toMatchObject({
        Changed: "approved",
        Proposed: "approved",
      });
    }),
  ),
);

it.effect("why a task waits is saved with the dependency, and an approval doesn't cover it", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      for (const id of ["R", "S", "Unrelated"]) yield* website.create(id);
      const files = sameFiles("S", "src/a.ts");
      const waitsFor = ["R", "S"];
      yield* website.propose([proposal("A", { waitsFor, waitReasons: [needsCode("R"), files] })]);
      yield* approve(website, ["A"]);
      const reasons = Effect.map(plans(website), ({ A }) => A!.waitReasons);
      expect(yield* reasons).toEqual([needsCode("R"), files]);

      const valid = needsCode("R", "Another reason.");
      const before = yield* kit.saved;
      for (const wrong of [
        [valid, needsCode("R")],
        [valid, needsCode("Unrelated")],
        [valid, sameFiles("S", " ")],
        [valid, needsCode("S", " \n")],
        [valid, needsCode("S", "x".repeat(501))],
      ]) {
        const call = website.propose([proposal("New"), proposal("A", { waitReasons: wrong })]);
        yield* Effect.flip(call);
        expect(yield* kit.saved).toEqual(before);
      }

      yield* website.propose([proposal("A", { waitReasons: [needsCode("R", " Its parser. ")] })]);
      expect(yield* reasons).toEqual([needsCode("R", "Its parser."), files]);
      expect((yield* approvals(website)).A).toBe("approved");

      yield* website.propose([proposal("A", { waitsFor: ["S"] })]);
      yield* website.propose([proposal("A", { waitsFor })]);
      expect(yield* reasons).toEqual([files]);
      yield* kit.sql`UPDATE initiative_task_plans SET wait_details_json = '[{' WHERE task_id = 'A'`;
      const { waitReasons, waitsFor: kept } = (yield* plans(website)).A!;
      expect({ waitReasons, kept }).toEqual({ waitReasons: undefined, kept: waitsFor });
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
      const { purgeDeletedThread: purge } = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      type Facts = Partial<OrchestrationV2AppThread>;
      const workers: ReadonlyArray<
        readonly [string, Facts, OrchestrationV2Run["status"], isDone: boolean]
      > = [
        ["turn finished", {}, "completed", false],
        ["turn finished, archived", archived, "completed", false],
        ["turn finished, deleted", deleted, "completed", false],
        ["settled", settled, "completed", true],
        ["settled, preparing", settled, "preparing", false],
        ["settled, starting", settled, "starting", false],
        ["settled, running", settled, "running", false],
        ["settled, waiting", settled, "waiting", false],
        ["settled, failed", settled, "failed", false],
        ["settled, running, archived", { ...settled, ...archived }, "running", true],
        ["settled, archived", { ...settled, ...archived }, "completed", true],
        ["settled, deleted", { ...settled, ...deleted }, "completed", true],
        ["settled, stopped, archived", { ...settled, ...archived }, "interrupted", true],
        ["settled, failed, archived", { ...settled, ...archived }, "failed", false],
        ["settled, failed, deleted", { ...settled, ...deleted }, "failed", false],
        ["merged", merged, "completed", true],
        ["merged and open", partly("open"), "completed", false],
        ["merged and closed", partly("closed"), "completed", false],
        ["merged and unknown", partly(null), "completed", false],
        ["merged, running", merged, "running", false],
        ["merged, failed", merged, "failed", false],
        ["merged, reopened", { ...merged, ...reopened }, "completed", false],
        ["merged, failed, archived", { ...merged, ...archived }, "failed", true],
        ["merged, failed, deleted", { ...merged, ...deleted }, "failed", true],
        [
          "merged, settled, failed, archived",
          { ...merged, ...settled, ...archived },
          "failed",
          true,
        ],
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
        if ("deletedAt" in facts) yield* purge(worker.id);
      }
      const failedAndArchived = "settled, failed, archived, marked done";
      const failedWorker = yield* kit.createThread(
        failedAndArchived,
        website.projectId,
        website.initiativeId,
      );
      yield* kit.createRun(failedWorker, "failed");
      yield* website.create(failedAndArchived, { worker: failedWorker.id });
      yield* kit.saveThread("thread.archived", { ...failedWorker, ...settled, ...archived });
      yield* website.update(failedAndArchived, { resolution: "done" });
      for (const id of ["nothing", "marked done", "marked canceled"]) yield* website.create(id);
      yield* website.update("marked done", { resolution: "done" });
      yield* website.update("marked canceled", { resolution: "canceled" });
      const inLinear = ["Linear completed", "Linear canceled", "Linear completed, worker at work"];
      for (const [index, id] of inLinear.entries()) {
        linear.issue(index + 1);
        yield* website.create(id, { issue: issue(`ENG-${index + 1}`) });
      }
      const deletedInLinear: ReadonlyArray<
        readonly [string, Facts, OrchestrationV2Run["status"], isDone: boolean]
      > = [
        ["Linear completed, settled, failed, deleted", settled, "failed", false],
        ["Linear completed, failed, deleted", {}, "failed", false],
        ["Linear completed, failed, deleted, marked done", settled, "failed", true],
        ["Linear completed, merged, failed, deleted", merged, "failed", true],
        ["Linear completed, finished, deleted", {}, "completed", true],
        ["Linear completed, stopped, deleted", {}, "interrupted", true],
      ];
      for (const [index, [id, facts, lastTurn]] of deletedInLinear.entries()) {
        linear.issue(index + 4);
        const gone = yield* kit.createThread(id, website.projectId, website.initiativeId);
        yield* kit.createRun(gone, lastTurn);
        yield* website.create(id, { issue: issue(`ENG-${index + 4}`), worker: gone.id });
        yield* kit.saveThread("thread.deleted", { ...gone, ...facts, ...deleted });
        yield* purge(gone.id);
      }
      const worker = yield* kit.createThread("at-work", website.projectId, website.initiativeId);
      yield* kit.createRun(worker, "completed");
      yield* website.update("Linear completed, worker at work", { worker: worker.id });
      yield* website.link(WEBSITE);
      for (const number of [1, 3, 4, 5, 6, 7, 8, 9]) linear.issue(number, { state: done });
      linear.issue(2, { state: canceled });
      yield* website.refresh();

      yield* website.update("Linear completed, failed, deleted, marked done", {
        resolution: "done",
      });

      const outcomes: ReadonlyArray<readonly [string, "done" | "canceled" | "not done"]> = [
        ...deletedInLinear.map(([id, , , isDone]) => [id, isDone ? "done" : "not done"] as const),
        ...workers.map(([id, , , isDone]) => [id, isDone ? "done" : "not done"] as const),
        [failedAndArchived, "done"],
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
    }).pipe(
      Effect.provide(ProjectionMaintenance.layer),
      Effect.provideService(SqlClient.SqlClient, kit.sql),
    ),
  ),
);

it.effect.each([false, true])(
  "what a deleted worker's last turn came to is fixed when it is deleted (offline=%s)",
  (offline) =>
    withServer((kit) =>
      Effect.gen(function* () {
        const { sql } = kit;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const website = yield* alone(kit);
        const now = yield* DateTime.now;
        const workers = [
          { id: "failed last", older: "completed", last: "failed", isDone: false },
          { id: "succeeded last", older: "failed", last: "completed", isDone: true },
          // Deleting it cancels the turn that had not started, so the failed one was its last.
          { id: "failed, then preparing", older: "completed", last: "failed", isDone: false },
        ] as const;
        const threads: Array<OrchestrationV2AppThread> = [];
        for (const { id, older, last } of workers) {
          const thread = yield* kit.createThread(id, website.projectId, website.initiativeId, {
            settledOverride: "settled",
            settledAt: now,
          });
          threads.push(thread);
          // One more than a purge deletes at a time. The run that ended last goes in the first batch.
          for (let ordinal = 1; ordinal <= 51; ordinal++) {
            yield* kit.createRun(thread, ordinal === 1 ? last : older, {
              id: RunId.make(`run:${id}:${ordinal}`),
              ordinal,
              ...(ordinal === 1
                ? { completedAt: DateTime.add(now, { minutes: 1 }) }
                : { providerInstanceId: ProviderInstanceId.make("other") }),
            });
          }
          yield* website.create(id, { worker: thread.id });
        }
        const [failed, , preparing] = threads;
        const next = yield* kit.createRun(preparing!, "preparing", {
          id: RunId.make("run:preparing"),
          ordinal: 52,
          startedAt: null,
        });
        yield* website.propose(
          workers.map(({ id }) => proposal(`after: ${id}`, { waitsFor: [id] })),
        );
        yield* approve(
          website,
          workers.map(({ id }) => `after: ${id}`),
        );
        const expectFixed = Effect.fn("expectFixed")(function* (when: string) {
          const all = yield* plans(website);
          expect(
            workers.map(({ id }) => all[`after: ${id}`]!.waiting),
            when,
          ).toEqual(
            workers.map(({ id, isDone }) =>
              isDone ? undefined : { kind: "tasks", taskIds: [id] },
            ),
          );
        });
        const deleteAll = Effect.forEach(threads, (thread) =>
          kit.saveThread("thread.deleted", { ...thread, deletedAt: now }),
        );

        yield* deleteAll;
        yield* kit.record({
          type: "run.updated",
          threadId: preparing!.id,
          runId: next.id,
          payload: { ...next, status: "cancelled", completedAt: now },
        });
        yield* kit.record({
          type: "provider-thread.updated",
          threadId: failed!.id,
          driver: ProviderDriverKind.make("codex"),
          payload: makeProviderThread(failed!.id, ProviderThreadId.make("provider-thread"), now),
        });
        yield* expectFixed("deleted");

        for (const thread of threads) {
          let batches = 0;
          const stopAfterFirstBatch: Statement.Transformer = (statement) =>
            statement.compile()[0].includes('DELETE FROM "orchestration_v2_projection_runs"') &&
            ++batches > 1
              ? Effect.die("interrupted")
              : Effect.succeed(statement);
          yield* maintenance
            .purgeDeletedThread(thread.id)
            .pipe(
              Effect.provideService(Statement.CurrentTransformer, stopAfterFirstBatch),
              Effect.exit,
            );
        }
        const left = yield* sql`
          SELECT thread_id AS "id", status AS "older" FROM orchestration_v2_projection_runs
          WHERE status <> 'cancelled'
        `;
        expect(left).toEqual(
          expect.arrayContaining(workers.map(({ id, older }) => ({ id, older }))),
        );
        yield* expectFixed("purge interrupted");

        yield* deleteAll;
        yield* expectFixed("deleted again");

        yield* offline
          ? maintenance.pruneEventStore(Effect.void, { offline })
          : Effect.forEach(threads, ({ id }) => maintenance.purgeDeletedThread(id));
        expect(yield* sql`SELECT run_id FROM orchestration_v2_projection_runs`).toEqual([]);
        yield* expectFixed("purge resumed");

        yield* deleteAll;
        yield* expectFixed("deleted once more");
      }).pipe(
        Effect.provide(ProjectionMaintenance.layer),
        Effect.provideService(SqlClient.SqlClient, kit.sql),
      ),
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

it.effect("Continue lifts only the stop that the user saw", () =>
  withServer(
    (kit) =>
      Effect.gen(function* () {
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const website = yield* alone(kit);
        yield* website.propose([proposal("A")]);
        yield* approve(website, ["A"]);
        const stop = Effect.fnUntraced(function* (commandId: string) {
          yield* TestClock.adjust("1 second");
          const acceptedAt = yield* DateTime.now;
          yield* receipts.insertIfAbsent({
            commandId: CommandId.make(commandId),
            threadId: website.initiativeId,
            commandType: "thread.stop",
            acceptedAt,
            resultSequence: 0,
            status: "accepted",
            error: null,
          });
          return DateTime.formatIso(acceptedAt);
        });
        const shown = Effect.map(website.planned, ({ queue }) => queue!.stopped?.at ?? null);
        const running = yield* kit.saved;
        yield* website.continueQueue(NOW);
        expect(yield* kit.saved).toEqual(running);

        const first = yield* stop("0b8e2a52-1");
        yield* website.setWorkerLimit(4);
        expect(yield* shown).toBe(first);
        const older = {
          reason: "wrong-status",
          message:
            "The queue stopped again since you last looked. Check the new reason, then continue.",
        };
        // Nothing has looked at the second one yet.
        const second = yield* stop("0b8e2a52-2");
        expect(yield* refusal(website.continueQueue(first))).toEqual(older);
        yield* website.setWorkerLimit(5);
        expect(yield* shown).toBe(second);
        expect(yield* refusal(website.continueQueue(first))).toEqual(older);

        yield* kit.sql`
          CREATE TRIGGER refuse_continue BEFORE UPDATE ON initiative_queues
          BEGIN SELECT RAISE(ABORT, 'disk full'); END
        `;
        expect((yield* refusal(website.continueQueue(second))).message).toBe(
          "T3 Code couldn't continue the queue. Try again.",
        );
        yield* kit.sql`DROP TRIGGER refuse_continue`;
        expect(yield* shown).toBe(second);
        yield* website.pause;
        yield* website.continueQueue(second);
        expect(yield* shown).toBeNull();
        yield* website.continueQueue(second);
        expect(yield* shown).toBeNull();
        expect((yield* plans(website)).A!.waiting).toEqual({ kind: "paused" });
      }),
    { planApproval: true },
  ),
);
