import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { InitiativeLinearError } from "@t3tools/contracts/initiativeLinear";
import type { InitiativeTask } from "@t3tools/contracts/initiativeTask";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  BILLING,
  type FakeLinearIssue,
  fileDatabase,
  FIRST_KEY,
  gitConfig,
  type InitiativeLinearKit,
  issueUrl,
  LINEAR,
  type LinkedInitiative,
  linearAnswers,
  type LinearRequest,
  makeFakeLinear,
  makeFolder,
  SECOND_ACCOUNT,
  SECOND_KEY,
  started,
  taskId,
  WEBSITE,
  withServer,
} from "../../testkit/InitiativeLinearHarness.ts";
import * as LinearWritePolicy from "./LinearWritePolicy.ts";

const WEB = "github.com/acme/web";
const DOCS = "github.com/acme/docs";
const NEW = "github.com/acme/new";
const LATER = "2026-07-09T00:00:00.000Z";
const done = { name: "Done", type: "completed" };
const canceled = { name: "Canceled", type: "canceled" };
const duplicate = { name: "Duplicate", type: "duplicate" };
const open = { state: started, mark: null, outcome: null };
const minutes = (count: number) =>
  Effect.replicateEffect(TestClock.adjust("1 minute"), count, { discard: true });
const isoOf = (value: string | number) => DateTime.formatIso(DateTime.makeUnsafe(value));

const refusal = <A>(call: Effect.Effect<A, InitiativeLinearError>) =>
  Effect.map(Effect.flip(call), ({ reason, message }) => ({ reason, message }));

type Task = InitiativeTask & { readonly description: string };
const brief = ({ title, description, issue, linear }: Task) => ({
  title,
  description,
  key: issue?.key ?? null,
  linear,
});
const imported = (
  number: number,
  change: Partial<Record<keyof ReturnType<typeof brief>, unknown>> = {},
) => ({
  title: `Issue ${number}`,
  description: `Details ${number}`,
  key: `ENG-${number}`,
  linear: open,
  ...change,
});
const byHand = (title: string) => ({ title, description: "", key: null, linear: undefined });

/** An initiative in a repository of its own. */
const alone = (kit: InitiativeLinearKit, name = "Website") =>
  Effect.flatMap(kit.createProject(name.toLowerCase(), `github.com/acme/${name}`), (projectId) =>
    kit.createInitiative(name, projectId),
  );
/** The same, linked to the website project, with the ids its tasks got by their issue's number. */
const linked = Effect.fn("linked")(function* (kit: InitiativeLinearKit, name?: string) {
  const initiative = yield* alone(kit, name);
  yield* initiative.link(WEBSITE);
  const ids = new Map(
    (yield* initiative.tasks).map(({ id, issue }) => [issue?.key.split("-")[1], id]),
  );
  return { ...initiative, taskOf: (number: number) => ids.get(String(number))! };
});

it.effect("linking adds every open issue in the project after the tasks already there", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      linear.pageSize = 2;
      linear.issue(1);
      linear.issue(2, { parent: { id: "issue-1" }, state: { name: "Todo", type: "unstarted" } });
      linear.issue(3, { state: done });
      linear.issue(4, { state: canceled, canceledAt: LATER });
      linear.issue(5, { state: duplicate });
      linear.issue(6, { archivedAt: LATER });
      linear.issue(7, { trashed: true });
      linear.issue(8, { parent: { id: "issue-1" }, project: { id: BILLING } });
      linear.issue(9, { state: { name: "Odd", type: "brand-new-type" } });
      // Its key is older than its creation says, as after a move between teams.
      linear.issue(10, { identifier: "OPS-2", url: issueUrl("OPS-2"), description: null });
      linear.issue(11, { identifier: "ENG-0", createdAt: "2025-01-01T00:00:00.000Z" });
      const website = yield* alone(kit);
      yield* website.create("Pick a name");

      expect(yield* website.link(WEBSITE)).toEqual({ added: 5, notAdded: 0 });
      const tasks = yield* website.tasks;
      expect(tasks.map(brief)).toEqual([
        byHand("Pick a name"),
        imported(11, { key: "ENG-0" }),
        imported(1),
        imported(2, { linear: { ...open, state: { name: "Todo", type: "unstarted" } } }),
        imported(9, { linear: { ...open, state: { name: "Odd", type: "brand-new-type" } } }),
        imported(10, { key: "OPS-2", description: "" }),
      ]);
      expect(tasks.at(-1)).toMatchObject({
        issue: { tracker: LINEAR, key: "OPS-2", url: issueUrl("OPS-2"), externalId: "issue-10" },
        worker: null,
        resolution: null,
      });
      const { linkId, ...project } = (yield* website.status).project!;
      expect(linkId).not.toBe("");
      expect(project).toEqual({
        id: WEBSITE,
        name: "Website relaunch",
        url: `https://linear.app/acme/project/${WEBSITE}`,
        accountId: null,
        issueCount: 5,
        notAdded: 0,
        lastReadAt: "1970-01-01T00:00:00.000Z",
        refreshing: false,
        failure: null,
        flagged: [],
        flaggedCount: 0,
        removes: 5,
        keeps: 1,
        reopens: 0,
      });
      // A closed issue that reopens is new to T3, and goes last.
      linear.issue(3, { state: started });
      yield* website.refresh();
      expect((yield* website.tasks).map(brief).at(-1)).toEqual(imported(3));

      const empty = yield* alone(kit, "Billing");
      expect(yield* empty.link(BILLING)).toEqual({ added: 1, notAdded: 0 });
      linear.hide(8);
      const nothing = yield* alone(kit, "Empty");
      expect(yield* nothing.link(BILLING)).toEqual({ added: 0, notAdded: 0 });
      expect((yield* nothing.status).project).toMatchObject({ id: BILLING, issueCount: 0 });
      expect(yield* nothing.tasks).toEqual([]);
      expect(linear.mutations()).toEqual([]);
    }),
  ),
);

it.effect("a link that fails partway saves neither the link nor a task", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, sql } = kit;
      linear.pageSize = 1;
      linear.issue(1);
      linear.issue(2);
      const website = yield* alone(kit);
      yield* website.create("Pick a name");
      const before = yield* kit.saved;
      const failsAt = (operation: string, after: unknown, response: () => Response) => {
        linear.intercept = (request) =>
          request.operation === operation && (request.variables.after ?? null) === after
            ? response()
            : undefined;
      };
      const failures = [
        ["T3Project", null, () => linearAnswers.refused("No", "FORBIDDEN", 403), "no-access"],
        ["T3ProjectIssues", null, () => new Response("<html>", { status: 502 }), "unavailable"],
        ["T3ProjectIssues", "1", () => linearAnswers.data({ project: null }), "unexpected"],
        ["T3ProjectIssues", "1", () => linearAnswers.rateLimited(), "rate-limited"],
      ] as const;
      for (const [operation, after, response, kind] of failures) {
        failsAt(operation, after, response);
        const error = yield* Effect.flip(website.link(WEBSITE));
        expect([error.reason, error.kind]).toEqual(["linear", kind]);
        expect(yield* kit.saved).toEqual(before);
      }
      linear.intercept = () => undefined;
      yield* minutes(10);

      yield* sql`
        CREATE TRIGGER refuse_second BEFORE INSERT ON initiative_tasks WHEN NEW.title = 'Issue 2'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      expect((yield* refusal(website.link(WEBSITE))).message).toBe(
        "Couldn't save the link. Nothing was added. Try again.",
      );
      expect(yield* kit.saved).toEqual(before);
      expect((yield* website.status).project).toBeNull();
      yield* sql`DROP TRIGGER refuse_second`;
      expect(yield* website.link(WEBSITE)).toEqual({ added: 2, notAdded: 0 });
    }),
  ),
);

it.effect("one repository follows one project, whichever clone or initiative links it", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, outside } = kit;
      linear.issue(1);
      const web = yield* kit.createProject("web", WEB);
      const website = yield* kit.createInitiative("Website", web);
      yield* website.link(WEBSITE);
      const taken = {
        reason: "repo-linked",
        message:
          "This repository is already linked to Website relaunch by the initiative Website. Unlink it there first, or link this initiative to Website relaunch too.",
      };
      const clone = yield* kit.createProject("web-clone", WEB);
      const fork = yield* kit.createProject("fork", "github.com/me/web");
      const forkClone = yield* kit.createProject("fork-clone", "github.com/me/web");
      const notes = yield* kit.createProject("notes", null);
      const scratch = yield* kit.createProject("scratch", null);
      const same = yield* kit.createInitiative("Same project", web);
      const cloned = yield* kit.createInitiative("Clone", clone);
      expect(yield* refusal(same.link(BILLING))).toEqual(taken);
      expect(yield* refusal(cloned.link(BILLING))).toEqual(taken);
      expect(yield* cloned.tasks).toEqual([]);
      const forked = yield* kit.createInitiative("Fork", fork);
      yield* forked.link(BILLING);
      expect(
        (yield* refusal((yield* kit.createInitiative("Fork clone", forkClone)).link(WEBSITE)))
          .reason,
      ).toBe("repo-linked");
      expect(yield* cloned.link(WEBSITE)).toEqual({ added: 1, notAdded: 0 });

      const plain = yield* kit.createInitiative("Notes", notes);
      yield* plain.link(WEBSITE);
      expect(
        (yield* refusal((yield* kit.createInitiative("Notes too", notes)).link(BILLING))).reason,
      ).toBe("repo-linked");
      yield* (yield* kit.createInitiative("Scratch", scratch)).link(BILLING);

      const { linkId } = (yield* website.status).project!;
      expect(yield* refusal(website.link(BILLING))).toEqual({
        reason: "already-linked",
        message: "This initiative is linked to Website relaunch. Unlink it first.",
      });
      // What a client does whose answer was lost.
      yield* website.link(WEBSITE);
      expect((yield* website.status).project).toMatchObject({ id: WEBSITE, linkId });
      expect((yield* website.tasks).map(brief)).toEqual([imported(1)]);

      yield* cloned.unlink((yield* cloned.status).project!.linkId);
      yield* website.archive;
      expect(yield* refusal(same.link(BILLING))).toEqual({
        reason: "repo-linked",
        message:
          "This repository is already linked to Website relaunch by the archived initiative Website. Unarchive it and unlink it there first, or link this initiative to Website relaunch too.",
      });
      expect(yield* refusal(website.link(WEBSITE))).toEqual({
        reason: "archived",
        message: "This initiative is archived. Unarchive it to continue.",
      });
      outside.origins.set("/w/web-clone", "unreadable");
      expect((yield* refusal(cloned.link(BILLING))).message).toBe(
        "T3 Code couldn't tell which repository this project is in. Check the address of its origin remote, then try again.",
      );
      expect((yield* cloned.status).project).toBeNull();
      outside.origins.set("/w/web-clone", WEB);
      yield* website.unlink(linkId);
      yield* cloned.link(BILLING);
      expect((yield* cloned.status).project).toMatchObject({ id: BILLING, name: "Billing" });
    }),
  ),
);

/** An initiative in a folder of its own that Git is asked about. */
const inFolder = Effect.fn("inFolder")(function* (
  kit: InitiativeLinearKit,
  name: string,
  config: string,
) {
  const { folder, configure } = yield* makeFolder(config);
  const initiative = yield* kit.createInitiative(
    name,
    yield* kit.createProject(name, null, folder),
  );
  return { ...initiative, configure };
});

it.effect("only the same origin makes two folders one repository, on this computer too", () =>
  withServer(
    (kit) =>
      Effect.gen(function* () {
        const upstream = "https://github.com/acme/web.git";
        const fork = { origin: "https://github.com/me/web.git", upstream };
        const source = yield* makeFolder(gitConfig.noRemote);
        const local = gitConfig.remotes({ origin: source.folder });
        for (const [name, config, projectId, told] of [
          ["web", gitConfig.origin, WEBSITE, "linked"],
          ["clone of web", gitConfig.origin, BILLING, "repo-linked"],
          ["fork of web", gitConfig.remotes(fork), BILLING, "linked"],
          ["clone of the fork", gitConfig.originOf("me/web"), WEBSITE, "repo-linked"],
          ["only an upstream", gitConfig.remotes({ upstream }), BILLING, "linked"],
          ["clone of a folder", local, WEBSITE, "linked"],
          ["another clone of it", local, BILLING, "repo-linked"],
        ] as const) {
          const initiative = yield* inFolder(kit, name, config);
          const answer = yield* Effect.match(initiative.link(projectId), {
            onSuccess: () => "linked",
            onFailure: ({ reason }) => reason,
          });
          expect([name, answer]).toEqual([name, told]);
        }
      }),
    { realGit: true },
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a link is checked against the repository the other initiatives are in by now", () =>
  Effect.gen(function* () {
    const sources = [
      yield* makeFolder(gitConfig.noRemote),
      yield* makeFolder(gitConfig.noRemote),
    ] as const;
    const pairs = [
      [gitConfig.origin, gitConfig.originOf("acme/docs")],
      [
        gitConfig.remotes({ origin: sources[0].folder }),
        gitConfig.remotes({ origin: sources[1].folder }),
      ],
    ] as const;
    for (const [before, now] of pairs) {
      yield* withServer(
        (kit) =>
          Effect.gen(function* () {
            const website = yield* inFolder(kit, "Website", before);
            yield* website.link(WEBSITE);
            const same = yield* inFolder(kit, "Same", now);
            const earlier = yield* inFolder(kit, "Earlier", before);
            yield* website.configure(now);
            const taken = Exit.succeed({
              reason: "repo-linked",
              message:
                "This repository is already linked to Website relaunch by the initiative Website. Unlink it there first, or link this initiative to Website relaunch too.",
            });
            expect(yield* Effect.exit(refusal(same.link(BILLING)))).toEqual(taken);
            expect((yield* same.status).project).toBeNull();
            // What was read above is what counts once Git can't tell.
            yield* website.configure(gitConfig.broken);
            expect(yield* Effect.exit(refusal(same.link(BILLING)))).toEqual(taken);
            expect(yield* earlier.link(BILLING)).toEqual({ added: 0, notAdded: 0 });
          }),
        { realGit: true },
      );
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("of two initiatives linking one repository to different projects at once, one wins", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      linear.issue(1);
      linear.issue(2, { project: { id: BILLING } });
      const web = yield* kit.createProject("web", WEB);
      const clone = yield* kit.createProject("web-clone", WEB);
      const first = yield* kit.createInitiative("First", web);
      const second = yield* kit.createInitiative("Second", clone);
      const holds = [
        yield* linear.hold("T3ProjectIssues", WEBSITE),
        yield* linear.hold("T3ProjectIssues", BILLING),
      ];
      const linking = yield* Effect.all([
        Effect.forkChild(Effect.exit(first.link(WEBSITE))),
        Effect.forkChild(Effect.exit(refusal(second.link(BILLING)))),
      ]);
      // Both have passed the check that is made before Linear is read.
      yield* Effect.forEach(holds, ({ reached }) => reached);
      yield* holds[0]!.release;
      expect(Exit.isSuccess(yield* Fiber.join(linking[0]))).toBe(true);
      yield* holds[1]!.release;
      expect(yield* Fiber.join(linking[1])).toEqual(
        Exit.succeed({
          reason: "repo-linked",
          message:
            "This repository is already linked to Website relaunch by the initiative First. Unlink it there first, or link this initiative to Website relaunch too.",
        }),
      );
      expect((yield* first.tasks).map(brief)).toEqual([imported(1)]);
      expect((yield* second.status).project).toBeNull();
      expect(yield* second.tasks).toEqual([]);
    }),
  ),
);

const websiteTakesRepository = {
  reason: "repo-linked",
  message:
    "This repository is already linked to Website relaunch by the initiative Website. Unlink it there first, or link this initiative to Website relaunch too.",
};
const repositoryUnknown = {
  reason: "failed",
  message:
    "T3 Code couldn't tell which repository this project is in. Check the address of its origin remote, then try again.",
};
const told = <A>(call: Effect.Effect<A, InitiativeLinearError>) =>
  Effect.match(call, {
    onSuccess: () => null,
    onFailure: ({ reason, message }) => ({ reason, message }),
  });

type Change = Effect.Effect<unknown, { readonly _tag: string }>;
/** What can happen to an initiative while something else waits. `clone` is a T3 project. */
const changesOf = (
  initiative: LinkedInitiative,
  clone: LinkedInitiative["projectId"],
  linkId: string,
): Record<"moves" | "is archived" | "is deleted" | "is unlinked", Change> => ({
  moves: initiative.moveTo(clone),
  "is archived": initiative.archive,
  "is deleted": initiative.delete,
  "is unlinked": initiative.unlink(linkId),
});

/** Starts `call`, and is done when that waits for something, or has ended. */
const untilItWaits = Effect.fnUntraced(function* <A, E>(call: Effect.Effect<A, E>) {
  const calling = yield* Effect.forkChild(Effect.andThen(Effect.sleep("1 second"), call));
  // The clock goes on once everything it woke has nothing left to do.
  yield* TestClock.adjust("1 second");
  return calling;
});

/** What a call that checks a repository waits for: another check, Git, Linear, Git once more. */
type Wait = "its turn" | "Git" | "Linear" | "Git again";
/** Makes `change` while `call` waits for this. `asked` happens as soon as Linear is asked. */
const during = Effect.fnUntraced(function* <A, E>(
  kit: InitiativeLinearKit,
  wait: Wait,
  call: Effect.Effect<A, E>,
  input: {
    readonly folder: string;
    readonly projectId: string;
    readonly change: Change;
    readonly asked?: () => void;
  },
) {
  const { linear, outside } = kit;
  if (wait === "its turn") {
    const name = `holder of ${input.folder}`;
    const holder = yield* kit.createInitiative(name, yield* kit.createProject(name, `own/${name}`));
    yield* holder.link(BILLING);
    const asking = yield* outside.holdGit(`/w/${name}`);
    const holding = yield* Effect.forkChild(holder.refresh());
    yield* asking.reached;
    const calling = yield* untilItWaits(Effect.exit(call));
    yield* Effect.orDie(input.change);
    yield* asking.release;
    yield* Fiber.join(holding);
    return yield* Effect.flatten(Fiber.join(calling));
  }
  const waitsFor =
    wait === "Git"
      ? yield* outside.holdGit(input.folder)
      : yield* linear.hold("T3ProjectIssues", input.projectId);
  const calling = yield* Effect.forkChild(Effect.exit(call));
  yield* waitsFor.reached;
  if (wait !== "Git") input.asked?.();
  if (wait === "Git again") {
    const again = yield* outside.holdGit(input.folder);
    yield* waitsFor.release;
    yield* again.reached;
    yield* Effect.orDie(input.change);
    yield* again.release;
  } else {
    yield* Effect.orDie(input.change);
    yield* waitsFor.release;
  }
  return yield* Effect.flatten(Fiber.join(calling));
});

/** Who may write to Linear from this T3 project, without being in an initiative. */
const writesFrom = Effect.fnUntraced(function* (projectId: LinkedInitiative["projectId"]) {
  const policy = yield* LinearWritePolicy.LinearWritePolicy;
  return yield* Effect.match(
    policy.authorize({ caller: { kind: "client" }, tracker: LINEAR, projectId }),
    { onSuccess: () => "allowed", onFailure: () => "refused" },
  );
}, Effect.provide(LinearWritePolicy.layer));

it.effect("the repositories once Linear has been read decide whether a link is saved", () =>
  Effect.gen(function* () {
    const cases = [
      ["the linked folder moves to its repository", "/w/web", DOCS, websiteTakesRepository],
      ["it moves to the linked repository", "/w/docs", WEB, websiteTakesRepository],
      ["Git can't read its folder any more", "/w/docs", "unreadable", repositoryUnknown],
      ["its folder moves to a free repository", "/w/docs", NEW, null],
      ["it moves to a T3 project in a free repository", "/w/new", NEW, null],
    ] as const;
    for (const [name, folder, origin, refused] of cases) {
      yield* withServer((kit) =>
        Effect.gen(function* () {
          const { linear, outside } = kit;
          linear.issue(1, { project: { id: BILLING } });
          const website = yield* kit.createInitiative(
            "Website",
            yield* kit.createProject("web", WEB),
          );
          yield* website.link(WEBSITE);
          const docs = yield* kit.createInitiative("Docs", yield* kit.createProject("docs", DOCS));
          const reading = yield* linear.hold("T3ProjectIssues", BILLING);
          const linking = yield* Effect.forkChild(
            Effect.match(docs.link(BILLING), {
              onSuccess: () => null,
              onFailure: ({ reason, message }) => ({ reason, message }),
            }),
          );
          yield* reading.reached;
          if (folder === "/w/new") yield* docs.moveTo(yield* kit.createProject("new", origin));
          else outside.origins.set(folder, origin);
          yield* reading.release;
          expect([name, yield* Fiber.join(linking)]).toEqual([name, refused]);
          expect((yield* docs.tasks).map(brief)).toEqual(refused === null ? [imported(1)] : []);
          if (refused !== null) {
            expect((yield* docs.status).project).toBeNull();
            return;
          }
          // It is known by where it was then, also when Git can't tell any more.
          outside.origins.set(folder, "unreadable");
          for (const [now, reason] of [
            [origin, "repo-linked"],
            [DOCS, null],
          ] as const) {
            const other = yield* kit.createInitiative(now, yield* kit.createProject(now, now));
            const told = yield* Effect.match(other.link(WEBSITE), {
              onSuccess: () => null,
              onFailure: (error) => error.reason,
            });
            expect([now, told]).toEqual([now, reason]);
          }
        }),
      );
    }
  }),
);

it.effect("a move, archive, delete or unlink during any wait of a link is what decides it", () =>
  Effect.gen(function* () {
    const archived = {
      reason: "archived",
      message: "This initiative is archived. Unarchive it to continue.",
    };
    const deleted = { reason: "not-found", message: "Initiative not found." };
    const takenByArchived = {
      reason: "repo-linked",
      message:
        "This repository is already linked to Website relaunch by the archived initiative Website. Unarchive it and unlink it there first, or link this initiative to Website relaunch too.",
    };
    // Which of the two refusals it is does not matter: the repository it had is not used.
    const refused = expect.objectContaining({ message: expect.any(String) });
    const cases = [
      ["Docs", "moves", "its turn", websiteTakesRepository],
      ["Docs", "moves", "Git", refused],
      ["Docs", "moves", "Linear", websiteTakesRepository],
      ["Docs", "moves", "Git again", repositoryUnknown],
      ["Docs", "is archived", "its turn", archived],
      ["Docs", "is archived", "Git", archived],
      ["Docs", "is archived", "Git again", archived],
      ["Docs", "is deleted", "its turn", deleted],
      ["Docs", "is deleted", "Git", deleted],
      ["Docs", "is deleted", "Git again", deleted],
      ["Website", "moves", "its turn", websiteTakesRepository],
      ["Website", "moves", "Git", refused],
      ["Website", "moves", "Linear", websiteTakesRepository],
      ["Website", "moves", "Git again", repositoryUnknown],
      ["Website", "is archived", "its turn", takenByArchived],
      ["Website", "is archived", "Git", takenByArchived],
      ["Website", "is archived", "Linear", takenByArchived],
      ["Website", "is archived", "Git again", takenByArchived],
      ["Website", "is deleted", "its turn", null],
      ["Website", "is deleted", "Git", null],
      ["Website", "is deleted", "Linear", null],
      ["Website", "is deleted", "Git again", null],
      ["Website", "is unlinked", "its turn", null],
      ["Website", "is unlinked", "Git", null],
      ["Website", "is unlinked", "Linear", null],
      ["Website", "is unlinked", "Git again", null],
    ] as const;
    for (const [who, what, wait, answer] of cases) {
      yield* withServer((kit) =>
        Effect.gen(function* () {
          const { linear, outside } = kit;
          linear.issue(1, { project: { id: BILLING } });
          const web = yield* kit.createProject("web", WEB);
          const website = yield* kit.createInitiative("Website", web);
          yield* website.link(WEBSITE);
          const docs = yield* kit.createInitiative("Docs", yield* kit.createProject("docs", DOCS));
          const { linkId } = (yield* website.status).project!;
          const initiative = who === "Docs" ? docs : website;
          const clone = yield* kit.createProject("clone", who === "Docs" ? WEB : DOCS);
          const newProject = yield* kit.createProject("new", NEW);
          // By the time of the change, Website is in Docs' repository, or leaves one of its own.
          const meet = () => {
            if (who === "Website") outside.origins.set("/w/web", what === "moves" ? NEW : DOCS);
          };
          if (wait === "its turn" || wait === "Git") meet();
          const answered = yield* during(kit, wait, told(docs.link(BILLING)), {
            folder: who === "Docs" ? "/w/docs" : "/w/web",
            projectId: BILLING,
            change: changesOf(initiative, clone, linkId)[what],
            asked: meet,
          });
          expect({ who, what, wait, answered }).toEqual({ who, what, wait, answered: answer });
          const { tasks, links } = yield* kit.saved;
          const ofDocs = (row: { readonly coordinator_thread_id?: unknown }) =>
            row.coordinator_thread_id === docs.initiativeId;
          const saved = answer === null ? 1 : 0;
          expect([
            tasks.filter(ofDocs).length,
            links.filter((row) => ofDocs(row) && row.link_id !== null).length,
          ]).toEqual([saved, saved]);
          if (who === "Website" && what === "moves") {
            outside.origins.set("/w/clone", "unreadable");
            expect([wait, yield* writesFrom(newProject)]).toEqual([wait, "allowed"]);
          }
        }),
      );
    }
  }),
);

it.effect(
  "a refresh saves no repository its initiative has left, nor asks Linear for one gone",
  () =>
    Effect.gen(function* () {
      for (const wait of ["its turn", "Git"] as const) {
        for (const what of ["moves", "is archived", "is deleted", "is unlinked"] as const) {
          yield* withServer((kit) =>
            Effect.gen(function* () {
              const { linear, outside } = kit;
              const website = yield* kit.createInitiative(
                "Website",
                yield* kit.createProject("web", WEB),
              );
              yield* website.link(WEBSITE);
              const { linkId } = (yield* website.status).project!;
              const clone = yield* kit.createProject("clone", DOCS);
              const writers = {
                fromDocs: yield* kit.createProject("docs", DOCS),
                fromNew: yield* kit.createProject("new", NEW),
              };
              const mine = Effect.map(kit.saved, (rows) =>
                Object.values(rows)
                  .flat()
                  .filter((row) => row.coordinator_thread_id === website.initiativeId),
              );
              const reads = () =>
                linear.requests.filter(({ variables }) => variables.id === WEBSITE).length;
              const before = reads();
              let won: Effect.Success<typeof mine> = [];
              const refresh = during(kit, wait, Effect.exit(website.refresh()), {
                folder: "/w/web",
                projectId: WEBSITE,
                change: changesOf(website, clone, linkId)[what].pipe(
                  Effect.andThen(mine),
                  Effect.tap((rows) => Effect.sync(() => (won = rows))),
                ),
              });
              outside.origins.set("/w/web", NEW);
              yield* refresh;
              if (what !== "moves") {
                expect({ wait, what, saved: yield* mine, reads: reads() - before }).toEqual({
                  wait,
                  what,
                  saved: won,
                  reads: 0,
                });
                return;
              }
              const answers = Effect.gen(function* () {
                outside.origins.set("/w/clone", "unreadable");
                const fromDocs = yield* writesFrom(writers.fromDocs);
                const fromNew = yield* writesFrom(writers.fromNew);
                outside.origins.set("/w/clone", DOCS);
                return { wait, fromDocs, fromNew };
              });
              // One that had asked Git already may leave the repository saved before.
              const first = yield* answers;
              expect(first).toEqual({
                wait,
                fromDocs: wait === "Git" ? expect.any(String) : "refused",
                fromNew: "allowed",
              });
              yield* website.refresh();
              expect(yield* answers).toEqual({ wait, fromDocs: "refused", fromNew: "allowed" });
            }),
          );
        }
      }
    }),
);

it.effect("an older answer from Git never replaces a newer one", () =>
  Effect.gen(function* () {
    for (const older of ["refresh", "link"] as const) {
      yield* withServer((kit) =>
        Effect.gen(function* () {
          const { outside } = kit;
          const website = yield* kit.createInitiative(
            "Website",
            yield* kit.createProject("web", WEB),
          );
          yield* website.link(WEBSITE);
          const docs = yield* kit.createInitiative("Docs", yield* kit.createProject("docs", DOCS));
          const other = yield* kit.createInitiative("Other", yield* kit.createProject("new", NEW));
          // A link asks for the other initiatives' repositories too, last when Linear has been read.
          const [wait, call, newer] =
            older === "refresh"
              ? (["Git", told(website.refresh()), told(docs.link(BILLING))] as const)
              : (["Git again", told(other.link(WEBSITE)), told(website.refresh())] as const);
          const overlapping = yield* Deferred.make<Fiber.Fiber<unknown>>();
          yield* during(kit, wait, call, {
            folder: "/w/web",
            projectId: WEBSITE,
            change: Effect.gen(function* () {
              outside.origins.set("/w/web", DOCS);
              yield* Deferred.succeed(overlapping, yield* untilItWaits(newer));
            }),
          });
          yield* Fiber.join(yield* Deferred.await(overlapping));
          outside.origins.set("/w/web", "unreadable");
          expect([
            older,
            yield* writesFrom(docs.projectId),
            yield* told(docs.link(BILLING)),
          ]).toEqual([older, "refused", websiteTakesRepository]);
        }),
      );
    }
  }),
);

it.effect("a refresh saves the repository its folder is in now, and never an older one", () =>
  Effect.gen(function* () {
    for (const [before, moves, answer] of [
      [WEB, "while Linear is read", "read"],
      [WEB, "while Linear is read", "failed"],
      // It starts when Git can't tell, so all it knows is the repository saved before.
      ["unreadable", "while Linear is read", "read"],
      [WEB, "first", "read"],
      [WEB, "first", "failed"],
    ] as const) {
      yield* withServer((kit) =>
        Effect.gen(function* () {
          const { linear, outside } = kit;
          const web = yield* kit.createProject("web", WEB);
          const website = yield* kit.createInitiative("Website", web);
          yield* website.link(WEBSITE);
          const docsProject = yield* kit.createProject("docs", DOCS);
          const docs = yield* kit.createInitiative("Docs", docsProject);
          const clone = yield* kit.createProject("clone", WEB);

          outside.origins.set("/w/web", moves === "first" ? DOCS : before);
          const reading = yield* linear.hold("T3ProjectIssues", WEBSITE);
          const refreshing = yield* Effect.forkChild(Effect.exit(website.refresh()));
          yield* reading.reached;
          if (moves !== "first") {
            outside.origins.set("/w/web", DOCS);
            // Refusing this saves where the linked folder is.
            expect(yield* refusal(docs.link(BILLING))).toEqual(websiteTakesRepository);
            outside.origins.set("/w/web", "unreadable");
          }
          if (answer === "failed") linear.intercept = () => new Response("", { status: 503 });
          yield* reading.release;
          yield* Fiber.join(refreshing);
          linear.intercept = () => undefined;
          expect((yield* website.status).project?.failure).toEqual(
            answer === "read" ? null : { kind: "unavailable", retryAt: null },
          );

          outside.origins.set("/w/web", "unreadable");
          const after = yield* Effect.all({
            fromDocs: writesFrom(docsProject),
            fromWeb: writesFrom(clone),
            link: Effect.exit(refusal(docs.link(BILLING))),
          });
          expect({ before, moves, answer, ...after }).toEqual({
            before,
            moves,
            answer,
            fromDocs: "refused",
            fromWeb: "allowed",
            link: Exit.succeed(websiteTakesRepository),
          });
        }),
      );
    }
  }),
);

it.effect("an initiative archived or deleted while its project is read is not linked", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      kit.linear.issue(1);
      for (const change of ["archive", "delete"] as const) {
        const initiative = yield* alone(kit, change);
        const reading = yield* kit.linear.hold("T3ProjectIssues");
        const linking = yield* Effect.forkChild(Effect.flip(initiative.link(WEBSITE)));
        yield* reading.reached;
        yield* initiative[change];
        yield* reading.release;
        expect((yield* Fiber.join(linking)).reason).toBe(
          change === "archive" ? "archived" : "not-found",
        );
      }
      const { tasks, links, issues } = yield* kit.saved;
      expect([tasks, links.filter(({ link_id }) => link_id !== null), issues]).toEqual([
        [],
        [],
        [],
      ]);
    }),
  ),
);

it.effect("each kind of change in Linear reaches its task, and nothing decided in T3 changes", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* alone(kit);
      const byKey = { tracker: LINEAR, key: "ENG-23", url: issueUrl("ENG-23/any-title") };
      yield* website.create("By key", { description: "Mine", issue: byKey });
      const byId = {
        tracker: LINEAR,
        key: "OLD-24",
        url: issueUrl("OLD-24"),
        externalId: "issue-24",
      };
      yield* website.create("By id", { issue: byId });
      for (let number = 1; number <= 27; number++) linear.issue(number);
      for (const number of [20, 27]) linear.issue(number, { state: done });
      linear.issue(21, { archivedAt: LATER });
      linear.issue(22, { trashed: true });
      expect(yield* website.link(WEBSITE)).toEqual({ added: 21, notAdded: 0 });
      const before = yield* website.tasks;
      const idOf = new Map(before.map(({ id, issue }) => [issue?.externalId, id]));
      const edit = (number: number, input: Parameters<typeof website.update>[1]) =>
        website.update(idOf.get(`issue-${number}`)!, input);
      expect(before.slice(0, 2)).toMatchObject([
        { id: "By key", title: "By key", description: "Mine" },
        { id: "By id", title: "By id", description: "" },
      ]);
      expect(before.slice(0, 2).map(({ issue }) => issue)).toEqual(
        [23, 24].map((number) => ({
          tracker: LINEAR,
          key: `ENG-${number}`,
          url: issueUrl(`ENG-${number}`),
          externalId: `issue-${number}`,
        })),
      );

      const worker = yield* kit.createThread("worker", website.projectId, website.initiativeId);
      yield* edit(2, { title: "Mine" });
      yield* edit(3, { description: "Mine" });
      yield* edit(17, { issue: null });
      const other = { tracker: LINEAR, key: "WEB-1", url: issueUrl("WEB-1"), externalId: "web-1" };
      yield* edit(18, { issue: other });
      yield* edit(25, { worker: worker.id });
      yield* edit(26, { resolution: "canceled" });
      yield* website.create("Late", {
        issue: { tracker: LINEAR, key: "ENG-27", url: issueUrl("ENG-27") },
      });
      const decided = (yield* website.tasks).map(({ id, worker, resolution }) => ({
        id,
        worker,
        resolution,
      }));
      const events = yield* kit.eventSink.latestSequence();

      const renamed = { title: "Renamed", description: "Rewritten" };
      const changes: Record<number, Partial<FakeLinearIssue>> = {
        1: renamed,
        2: renamed,
        3: renamed,
        4: { identifier: "OPS-4", url: issueUrl("OPS-4") },
        5: { state: done },
        6: { state: canceled, canceledAt: LATER },
        7: { state: duplicate },
        8: { archivedAt: LATER },
        9: { archivedAt: LATER, state: done },
        10: { trashed: true, archivedAt: LATER },
        11: { project: { id: BILLING } },
        12: { project: null, trashed: true },
        14: { state: { name: "Odd", type: "brand-new-type" } },
        17: renamed,
        18: renamed,
        23: renamed,
        25: { state: done },
        26: { state: done },
      };
      for (const [number, change] of Object.entries(changes)) linear.issue(Number(number), change);
      linear.hide(13);
      linear.issue(28);
      linear.issue(29, { state: done });
      yield* website.refresh();

      const marked = (mark: string, change: object = {}) => ({
        linear: { ...open, mark, ...change },
      });
      const outcome = (state: object, result: "done" | "canceled") => ({
        linear: { state, mark: null, outcome: result },
      });
      const expected = [
        { title: "By key", description: "Mine", key: "ENG-23", linear: open },
        { title: "By id", description: "", key: "ENG-24", linear: open },
        imported(1, renamed),
        imported(2, { ...renamed, title: "Mine" }),
        imported(3, { ...renamed, description: "Mine" }),
        imported(4, { key: "OPS-4" }),
        imported(5, outcome(done, "done")),
        imported(6, outcome(canceled, "canceled")),
        imported(7, outcome(duplicate, "canceled")),
        imported(8, marked("archived")),
        imported(9, marked("archived", { state: done, outcome: "done" })),
        imported(10, marked("deleted")),
        imported(11, marked("moved")),
        imported(12, marked("moved")),
        imported(13, marked("not-visible")),
        imported(14, { linear: { ...open, state: { name: "Odd", type: "brand-new-type" } } }),
        imported(15),
        imported(16),
        imported(17, { key: null, linear: undefined }),
        imported(18, { key: "WEB-1", linear: undefined }),
        imported(19),
        imported(25, outcome(done, "done")),
        imported(26, outcome(done, "done")),
        { title: "Late", description: "", key: "ENG-27", ...outcome(done, "done") },
        imported(28),
      ];
      const after = yield* website.tasks;
      expect(after.map(brief)).toEqual(expected);
      expect(after[5]!.issue).toEqual({
        tracker: LINEAR,
        key: "OPS-4",
        url: issueUrl("OPS-4"),
        externalId: "issue-4",
      });
      expect(
        after.slice(0, -1).map(({ id, worker, resolution }) => ({ id, worker, resolution })),
      ).toEqual(decided);
      // Nothing was dispatched, so no agent got a message.
      expect(yield* kit.eventSink.latestSequence()).toBe(events);

      const rows = yield* kit.saved;
      yield* website.refresh();
      expect((yield* kit.saved).tasks).toEqual(rows.tasks);
      expect((yield* kit.saved).issues).toEqual(rows.issues);

      for (const number of [5, 6, 7, 8, 9, 10, 11, 12, 13, 20, 21, 22, 25]) {
        const change = {
          state: started,
          canceledAt: null,
          archivedAt: null,
          trashed: null,
          project: { id: WEBSITE },
        };
        linear.issue(number, change);
      }
      yield* website.refresh();
      expect((yield* website.tasks).map(brief)).toEqual([
        ...expected.map((task) =>
          /^Issue ([5-9]|1[0-3]|25)$/.test(String(task.title)) ? { ...task, linear: open } : task,
        ),
        imported(20),
        imported(21),
        imported(22),
      ]);
      expect(linear.mutations()).toEqual([]);
    }),
  ),
);

it.effect("text edited in T3 stays until Linear's is asked for, field by field", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      linear.issue(1);
      linear.issue(2);
      linear.issue(3);
      const website = yield* linked(kit);
      const [first, second] = [website.taskOf(1), website.taskOf(2)];
      const texts = Effect.map(website.tasks, (tasks) =>
        tasks.map(({ title, description }) => [title, description]),
      );
      yield* website.create("By hand");
      yield* website.update(first, { description: "Mine" });
      yield* website.update(second, { title: "Mine" });
      const flagged = Effect.map(website.status, ({ project }) => project!.flagged);
      expect((yield* flagged).map((flag) => flag.taskId)).toEqual([first, second]);
      const shown = yield* website.seen(first);
      expect((yield* flagged)[0]).toEqual({
        ...shown,
        taskId: first,
        key: "ENG-1",
        title: "Issue 1",
        differs: true,
        mark: null,
      });
      // Written after the tab was drawn, so its reader hasn't seen it.
      yield* TestClock.adjust("1 second");
      yield* website.update(first, { description: "Written since" });
      expect((yield* flagged)[0]).toMatchObject(yield* website.seen(first));
      const changed = "This task changed. Check it and try again.";
      expect((yield* refusal(website.useText(first, shown))).message).toBe(changed);
      const anotherLink = { ...(yield* website.seen(first)), linkId: "another-link" };
      expect((yield* refusal(website.useText(first, anotherLink))).message).toBe(changed);
      expect((yield* texts)[0]).toEqual(["Issue 1", "Written since"]);
      yield* website.update(first, { description: "Mine" });

      for (const number of [1, 2, 3]) linear.issue(number, { title: "B", description: "B" });
      yield* website.refresh();
      expect(yield* texts).toEqual([
        ["B", "Mine"],
        ["Mine", "B"],
        ["B", "B"],
        ["By hand", ""],
      ]);
      // The same words as in Linear by now, but it was edited, and an edit is kept for good.
      yield* website.update(first, { description: "Mine again" });
      linear.issue(1, { description: "Mine again" });
      yield* website.refresh();
      expect((yield* flagged).map((flag) => flag.taskId)).toEqual([second]);
      linear.issue(1, { title: "C", description: "C" });
      yield* website.refresh();
      expect((yield* texts)[0]).toEqual(["C", "Mine again"]);

      yield* website.useText(first);
      yield* website.useText(second);
      expect(yield* texts).toEqual([
        ["C", "C"],
        ["B", "B"],
        ["B", "B"],
        ["By hand", ""],
      ]);
      expect(yield* flagged).toEqual([]);
      for (const number of [1, 2]) linear.issue(number, { title: "D", description: "D" });
      yield* website.refresh();
      expect((yield* texts).slice(0, 2)).toEqual([
        ["D", "D"],
        ["D", "D"],
      ]);

      const gone = "This task no longer follows a Linear issue.";
      expect((yield* refusal(website.useText("By hand"))).message).toBe(gone);
      yield* website.update(first, { title: "Mine", issue: null });
      expect((yield* refusal(website.useText(first))).message).toBe(gone);
      expect((yield* texts)[0]).toEqual(["Mine", "D"]);
    }),
  ),
);

it.effect("the tab lists the tasks whose text differs or whose issue needs a look", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const changes: ReadonlyArray<
        readonly [name: string, change: Partial<FakeLinearIssue> | "hide", mark: string | null]
      > = [
        ["as it was", {}, null],
        ["done", { state: done }, null],
        ["archived", { archivedAt: LATER }, "archived"],
        ["archived once done", { archivedAt: LATER, state: done }, null],
        ["deleted", { trashed: true }, "deleted"],
        ["deleted once done", { trashed: true, state: done }, "deleted"],
        ["moved", { project: { id: BILLING } }, "moved"],
        ["moved once canceled", { project: { id: BILLING }, state: canceled }, "moved"],
        ["hidden", "hide", "not-visible"],
      ];
      // Each change once on a task nobody edited and once on one whose description was edited.
      const cases = [false, true].flatMap((edited) =>
        changes.map(([name, change, mark]) => ({ name, change, mark, edited })),
      );
      cases.forEach(({ name }, index) => linear.issue(index + 1, { title: name }));
      const website = yield* linked(kit);
      for (const [index, { change, edited }] of cases.entries()) {
        if (edited) yield* website.update(website.taskOf(index + 1), { description: "Mine" });
        if (change === "hide") linear.hide(index + 1);
        else linear.issue(index + 1, change);
      }
      yield* website.refresh();
      const { linkId } = (yield* website.status).project!;
      const updatedAt = new Map((yield* website.tasks).map((task) => [task.id, task.updatedAt]));
      const listed = cases.flatMap(({ name, change, mark, edited }, index) => {
        // Shown for its text, a finished issue that Linear archived still has its mark.
        const shown =
          name === "archived once done" && edited && change !== "hide" ? "archived" : mark;
        return edited || mark !== null
          ? [
              {
                taskId: website.taskOf(index + 1),
                key: `ENG-${index + 1}`,
                title: name,
                differs: edited,
                mark: shown,
                linkId,
                updatedAt: updatedAt.get(website.taskOf(index + 1)),
              },
            ]
          : [];
      });
      // Only the list has the button for the text, so those can't be the ones left out.
      const flagged = listed.toSorted((a, b) => Number(b.differs) - Number(a.differs));
      const { project } = yield* website.status;
      expect(project!.flagged).toEqual(flagged);
      expect(project!.flaggedCount).toBe(flagged.length);

      for (let number = 101; number <= 210; number++) linear.issue(number);
      yield* website.refresh();
      for (let number = 101; number <= 210; number++) {
        linear.issue(number, { archivedAt: LATER });
      }
      yield* website.refresh();
      const added = (yield* website.tasks).slice(-110).map(({ id }) => id);
      const edited = added.slice(-45);
      for (const id of edited) yield* website.update(id, { description: "Mine" });
      const many = (yield* website.status).project!;
      // All 54 whose text differs, and 50 of the 71 others.
      const idsOf = (differs: boolean) =>
        flagged.filter((flag) => flag.differs === differs).map(({ taskId }) => taskId);
      const others = [...idsOf(false), ...added.slice(0, -45)];
      expect(many.flagged.map(({ taskId }) => taskId)).toEqual([
        ...idsOf(true),
        ...edited,
        ...others.slice(0, 50),
      ]);
      expect(many.flaggedCount).toBe(flagged.length + 110);
    }),
  ),
);

it.effect("reopening a task holds until its issue reopens too, also across a new link", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      for (const number of [1, 2, 3]) linear.issue(number);
      const website = yield* linked(kit);
      const outcomes = Effect.map(website.tasks, (tasks) =>
        tasks.map(({ linear, resolution }) => [linear?.outcome, resolution?.outcome ?? null]),
      );
      // An open issue has nothing to reopen, so its closing still counts later.
      yield* website.update(website.taskOf(3), { resolution: null });
      for (const number of [1, 2, 3]) linear.issue(number, { state: done });
      yield* website.refresh();
      expect(yield* outcomes).toEqual([
        ["done", null],
        ["done", null],
        ["done", null],
      ]);
      yield* website.update(website.taskOf(1), { resolution: null });
      yield* website.update(website.taskOf(2), { resolution: "canceled" });
      expect(yield* outcomes).toEqual([
        [null, null],
        ["done", "canceled"],
        ["done", null],
      ]);
      yield* website.update(website.taskOf(2), { resolution: null });
      const reopened = [
        [null, null],
        [null, null],
      ];
      yield* website.refresh();
      expect(yield* outcomes).toEqual([...reopened, ["done", null]]);
      const { linkId } = (yield* website.status).project!;
      expect(yield* website.unlink(linkId)).toEqual({ removed: 1, kept: 2 });
      yield* website.link(WEBSITE);
      expect(yield* outcomes).toEqual(reopened);
      for (const number of [1, 2]) linear.issue(number, { state: started });
      yield* website.refresh();
      for (const number of [1, 2]) linear.issue(number, { state: canceled });
      yield* website.refresh();
      expect(yield* outcomes).toEqual([
        ["canceled", null],
        ["canceled", null],
      ]);
    }),
  ),
);

it.effect("an unlink, new link, archive or delete during a refresh wins over what it read", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const wins: Record<
        string,
        (
          website: Effect.Success<ReturnType<typeof linked>>,
        ) => Effect.Effect<unknown, { readonly _tag: string }>
      > = {
        unlinked: (website) =>
          Effect.flatMap(website.status, ({ project }) => website.unlink(project!.linkId)),
        "linked again": (website) =>
          Effect.flatMap(website.status, ({ project }) => website.unlink(project!.linkId)).pipe(
            Effect.andThen(website.link(WEBSITE)),
          ),
        "linked to another": (website) =>
          Effect.flatMap(website.status, ({ project }) => website.unlink(project!.linkId)).pipe(
            Effect.andThen(website.link(BILLING)),
          ),
        archived: (website) => website.archive,
        deleted: (website) => website.delete,
      };
      linear.issue(100, { project: { id: BILLING } });
      for (const [name, change] of Object.entries(wins)) {
        for (const answer of ["read", "failed"] as const) {
          linear.issue(1, { title: "Issue 1" });
          linear.issue(2, { title: "Issue 2" });
          linear.hide(3);
          const website = yield* linked(kit, `${name} ${answer}`);
          yield* website.update(website.taskOf(2), { title: "Mine" });
          const reading = yield* linear.hold("T3ProjectIssues");
          const refreshing = yield* Effect.forkChild(Effect.exit(website.refresh()));
          yield* reading.reached;
          // It wins at once: the held read cannot have ended yet.
          yield* change(website);
          const won = yield* kit.saved;
          linear.issue(1, { title: "Too late" });
          linear.issue(3);
          if (answer === "failed") linear.intercept = () => new Response("", { status: 503 });
          yield* reading.release;
          yield* Fiber.join(refreshing);
          linear.intercept = () => undefined;
          expect({ name, answer, saved: yield* kit.saved }).toEqual({ name, answer, saved: won });
        }
      }
    }),
  ),
);

it.effect("refreshes at the same time are one read, which outlives the window that asked", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit);
      const billing = yield* alone(kit, "Billing");
      yield* billing.link(BILLING);
      linear.issue(1);
      const asked = linear.count("T3ProjectIssues");
      yield* minutes(2);
      const reading = yield* linear.hold("T3ProjectIssues");
      const closed = yield* Effect.forkChild(website.refresh("open"));
      yield* reading.reached;
      const waiting = yield* Effect.forkChild(website.refresh("button"), {
        startImmediately: true,
      });
      expect((yield* website.status).project!.refreshing).toBe(true);
      // Goes through everything the waiting one has to before it could ask Linear itself.
      yield* billing.refresh();
      yield* Fiber.interrupt(closed);
      expect(linear.count("T3ProjectIssues")).toBe(asked + 2);
      yield* reading.release;
      yield* Fiber.join(waiting);
      expect((yield* website.tasks).map(brief)).toEqual([imported(1)]);
      expect(linear.count("T3ProjectIssues")).toBe(asked + 2);
      expect((yield* website.status).project).toMatchObject({
        refreshing: false,
        lastReadAt: "1970-01-01T00:02:00.000Z",
      });

      yield* minutes(2);
      const last = yield* linear.hold("T3ProjectIssues");
      const left = yield* Effect.forkChild(website.refresh());
      yield* last.reached;
      yield* Fiber.interrupt(left);
      linear.issue(2);
      const saved = yield* Effect.forkChild(
        website.until(({ project }) => project!.lastReadAt === "1970-01-01T00:04:00.000Z"),
        { startImmediately: true },
      );
      yield* last.release;
      yield* Fiber.join(saved);
      expect((yield* website.tasks).map(brief)).toEqual([imported(1), imported(2)]);
    }),
  ),
);

it.effect("opening the tab reads again only after a minute, the button always", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const website = yield* linked(kit);
      let asked = linear.count("T3ProjectIssues");
      const asks = (trigger: "open" | "button") =>
        Effect.map(Effect.exit(website.refresh(trigger)), () => {
          const before = asked;
          asked = linear.count("T3ProjectIssues");
          return asked - before;
        });
      yield* TestClock.adjust("59 seconds");
      expect(yield* asks("open")).toBe(0);
      expect(yield* asks("button")).toBe(1);
      yield* TestClock.adjust("59 seconds");
      expect(yield* asks("open")).toBe(0);
      yield* TestClock.adjust("2 seconds");
      linear.intercept = () => new Response("", { status: 503 });
      expect(yield* asks("open")).toBe(1);
      yield* TestClock.adjust("30 seconds");
      expect(yield* asks("open")).toBe(0);
      yield* TestClock.adjust("31 seconds");
      linear.intercept = () => undefined;
      expect(yield* asks("open")).toBe(1);
      expect((yield* website.status).project!.failure).toBeNull();
    }),
  ),
);

it.effect(
  "the server refreshes by itself, also on a locked computer, but not what is archived",
  () =>
    withServer((kit) =>
      Effect.gen(function* () {
        const { linear, outside, service, store } = kit;
        linear.issue(1);
        linear.issue(2, { project: { id: BILLING } });
        const billing = yield* alone(kit, "Billing");
        yield* billing.link(BILLING);
        const website = yield* linked(kit);
        yield* store.setPaused(website.initiativeId, true);
        yield* billing.archive;
        outside.hostWork = false;
        yield* service.start();
        const reads = (id: string) =>
          linear.requests.filter(
            ({ operation, variables }) => operation === "T3ProjectIssues" && variables.id === id,
          ).length;
        const read = (since: string) =>
          Effect.forkChild(
            website.until(({ project }) => project!.lastReadAt > since && !project!.refreshing),
            { startImmediately: true },
          );

        linear.issue(1, { title: "By itself" });
        let next = yield* read("1970-01-01T00:00:00.000Z");
        yield* minutes(8);
        expect(reads(WEBSITE)).toBe(1);
        yield* minutes(4);
        expect(reads(WEBSITE)).toBe(2);
        const first = (yield* Fiber.join(next)).project!.lastReadAt;
        expect((yield* website.tasks).map(brief)).toEqual([imported(1, { title: "By itself" })]);
        expect(reads(BILLING)).toBe(1);

        // Then both are read at about the same time, and neither falls due near a step's end.
        yield* minutes(7);
        yield* billing.unarchive;
        const resumed = yield* Effect.forkChild(
          billing.until(({ project }) => project!.lastReadAt > first && !project!.refreshing),
          { startImmediately: true },
        );
        next = yield* read(first);
        yield* minutes(5);
        yield* Fiber.join(next);
        yield* Fiber.join(resumed);
        expect([reads(WEBSITE), reads(BILLING)]).toEqual([3, 2]);

        // One link that fails neither stops the other's refresh nor is asked for every minute.
        linear.intercept = ({ variables }) =>
          variables.id === BILLING ? new Response("", { status: 503 }) : undefined;
        const failed = yield* Effect.forkChild(
          billing.until(({ project }) => project!.failure !== null),
          { startImmediately: true },
        );
        next = yield* read((yield* website.status).project!.lastReadAt);
        yield* minutes(12);
        expect((yield* Fiber.join(failed)).project!.failure).toEqual({
          kind: "unavailable",
          retryAt: null,
        });
        yield* Fiber.join(next);
        expect([reads(WEBSITE), reads(BILLING)]).toEqual([4, 3]);
      }),
    ),
);

it.effect("a restart keeps the link, the switch and when Linear was last read", () =>
  Effect.gen(function* () {
    const databaseLayer = yield* fileDatabase;
    const linear = makeFakeLinear();
    linear.issue(1);
    const before = yield* withServer(
      (kit) =>
        Effect.gen(function* () {
          const website = yield* linked(kit);
          yield* website.allowWrites(true);
          yield* minutes(5);
          return { website, status: yield* website.status, saved: yield* kit.saved };
        }),
      { linear, databaseLayer },
    );
    expect(before.status).toMatchObject({
      agentWritesAllowed: true,
      project: { id: WEBSITE, lastReadAt: "1970-01-01T00:00:00.000Z" },
    });
    yield* withServer(
      (kit) =>
        Effect.gen(function* () {
          const website = kit.initiativeOf(before.website.thread);
          expect(yield* kit.saved).toEqual(before.saved);
          expect(yield* website.status).toEqual(before.status);
          yield* kit.service.start();
          const read = yield* Effect.forkChild(
            website.until(({ project }) => project!.lastReadAt > "1970-01-01T00:05"),
            { startImmediately: true },
          );
          yield* minutes(3);
          expect(linear.count("T3ProjectIssues")).toBe(1);
          yield* minutes(4);
          yield* Fiber.join(read);
          expect(linear.count("T3ProjectIssues")).toBe(2);
        }),
      { linear, databaseLayer },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("after a rate limit nobody asks on that account before the time Linear gave", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, accounts, service } = kit;
      yield* accounts.addAccount({ tracker: LINEAR, accountId: SECOND_ACCOUNT, createdAt: LATER });
      yield* kit.saveKey(SECOND_ACCOUNT, SECOND_KEY);
      const website = yield* linked(kit);
      const sameAccount = yield* linked(kit, "Docs");
      const otherAccount = yield* alone(kit, "Other");
      yield* otherAccount.link(WEBSITE, SECOND_ACCOUNT);
      const minute = 60_000;
      const requestsWith = (key: string) =>
        linear.requests.filter(({ authorization }) => authorization === key).length;
      const press = (initiative: typeof otherAccount) => Effect.exit(initiative.refresh());

      for (const [headers, waits] of [
        [
          {
            "x-ratelimit-requests-remaining": "0",
            // T3 shows whole minutes, so it waits until 25.
            "x-ratelimit-requests-reset": String(24 * minute + 10_000),
          },
          25,
        ],
        [{}, 10],
      ] as const) {
        const { epochMilliseconds: now } = yield* DateTime.now;
        linear.intercept = ({ authorization }) =>
          authorization === FIRST_KEY ? linearAnswers.rateLimited(headers) : undefined;
        yield* press(website);
        linear.intercept = () => undefined;
        const { failure } = (yield* website.status).project!;
        expect(failure!.kind).toBe("rate-limited");
        const retryAt = waits === 25 ? 25 * minute : now + 10 * minute;
        expect(isoOf(failure!.retryAt!)).toBe(isoOf(retryAt));

        const asked = requestsWith(FIRST_KEY);
        yield* minutes((retryAt - now) / minute - 1);
        yield* TestClock.adjust("30 seconds");
        yield* press(website);
        yield* press(sameAccount);
        expect(requestsWith(FIRST_KEY)).toBe(asked);
        const others = requestsWith(SECOND_KEY);
        yield* press(otherAccount);
        expect(requestsWith(SECOND_KEY)).toBeGreaterThan(others);
        yield* TestClock.adjust("30 seconds");
        yield* press(website);
        expect(requestsWith(FIRST_KEY)).toBeGreaterThan(asked);
        expect((yield* website.status).project!.failure).toBeNull();
      }

      // The timer waits too.
      linear.intercept = () => linearAnswers.rateLimited({ "retry-after": String(30 * 60) });
      yield* press(website);
      linear.intercept = () => undefined;
      const asked = requestsWith(FIRST_KEY);
      yield* service.start();
      const again = yield* Effect.forkChild(
        website.until(({ project }) => project!.failure === null),
        { startImmediately: true },
      );
      yield* minutes(28);
      expect(requestsWith(FIRST_KEY)).toBe(asked);
      yield* minutes(4);
      yield* Fiber.join(again);
    }),
  ),
);

it.effect("a failed refresh changes nothing but what the tab says about it", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, accounts } = kit;
      linear.issue(1);
      linear.issue(2);
      yield* accounts.addAccount({ tracker: LINEAR, accountId: SECOND_ACCOUNT, createdAt: LATER });
      yield* kit.saveKey(SECOND_ACCOUNT, SECOND_KEY);
      const website = yield* linked(kit);
      const other = yield* alone(kit, "Other");
      yield* other.link(WEBSITE, SECOND_ACCOUNT);
      linear.pageSize = 1;
      linear.issue(1, { title: "Changed" });
      linear.issue(3);
      const project = linear.projects.get(WEBSITE)!;
      const answers =
        (response: () => Response, fits: (request: LinearRequest) => boolean = () => true) =>
        () =>
          Effect.sync(() => {
            linear.intercept = (request) => (fits(request) ? response() : undefined);
          });
      const lastPage = ({ variables }: LinearRequest) => variables.after === "2";
      const failures: ReadonlyArray<
        readonly [kind: string, broken: () => Effect.Effect<unknown, { readonly _tag: string }>]
      > = [
        ["not-connected", () => kit.saveKey(null, null)],
        ["key-rejected", answers(() => linearAnswers.refused("No", "AUTHENTICATION_ERROR", 401))],
        ["no-access", answers(() => linearAnswers.refused("No", "FORBIDDEN", 403))],
        ["not-found", () => Effect.sync(() => void (project.trashed = true))],
        ["not-found", () => Effect.sync(() => void linear.projects.delete(WEBSITE))],
        ["unavailable", answers(() => new Response("<html>", { status: 502 }), lastPage)],
        ["unexpected", answers(() => linearAnswers.data({ project: null }), lastPage)],
      ];
      // Linear can answer something else later, but the project isn't back before it is read.
      let gone = false;
      for (const [kind, breaks] of failures) {
        gone ||= kind === "not-found";
        const { tasks, issues } = yield* kit.saved;
        const before = (yield* website.status).project!;
        yield* minutes(1);
        yield* breaks();
        yield* Effect.exit(website.refresh());
        const after = yield* kit.saved;
        expect([kind, after.tasks, after.issues]).toEqual([kind, tasks, issues]);
        expect((yield* website.status).project).toEqual({
          ...before,
          // Unlinking keeps what linking again couldn't bring back.
          ...(gone ? { removes: 0, keeps: 2 } : { removes: 2, keeps: 0 }),
          failure: { kind, retryAt: null },
        });
        linear.intercept = () => undefined;
        project.trashed = null;
        linear.projects.set(WEBSITE, project);
        yield* kit.saveKey(null, FIRST_KEY);
      }

      const asked = linear.requests.length;
      yield* kit.saveKey(SECOND_ACCOUNT, null);
      yield* accounts.removeAccount({ tracker: LINEAR, accountId: SECOND_ACCOUNT });
      const kept = yield* other.tasks;
      const { linkId } = (yield* other.status).project!;
      yield* Effect.exit(other.refresh());
      expect((yield* other.status).project).toMatchObject({
        accountId: SECOND_ACCOUNT,
        failure: { kind: "account-missing", retryAt: null },
      });
      // T3 never reads with the first account instead.
      expect(linear.requests.length).toBe(asked);
      expect(yield* other.tasks).toEqual(kept);
      yield* other.replace(linkId, WEBSITE, null);
      const chosen = (yield* other.status).project!;
      expect(chosen).toMatchObject({ accountId: null, failure: null });
      expect(chosen.linkId).not.toBe(linkId);
      expect((yield* other.tasks).map(({ title }) => title)).toEqual([
        "Changed",
        "Issue 2",
        "Issue 3",
      ]);

      yield* website.refresh();
      expect((yield* website.status).project).toMatchObject({
        failure: null,
        removes: 3,
        keeps: 0,
      });
      expect((yield* website.tasks).map(({ title }) => title)).toEqual([
        "Changed",
        "Issue 2",
        "Issue 3",
      ]);

      yield* kit.sql`
        CREATE TRIGGER refuse_tasks BEFORE UPDATE ON initiative_tasks
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      linear.issue(1, { title: "Unsaved" });
      linear.issue(4);
      const unsaved = yield* kit.saved;
      yield* minutes(1);
      expect((yield* refusal(website.refresh())).message).toBe(
        "Couldn't save what was read from Linear. Your tasks didn't change. Try again.",
      );
      const after = yield* kit.saved;
      expect([after.tasks, after.issues]).toEqual([unsaved.tasks, unsaved.issues]);
      expect((yield* website.status).project!.lastReadAt).toBe(
        isoOf((yield* DateTime.now).epochMilliseconds - 60_000),
      );
    }),
  ),
);

it.effect("unlinking removes only copies nobody touched, and linking again brings them back", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, sql } = kit;
      for (let number = 1; number <= 19; number++) linear.issue(number);
      const website = yield* alone(kit);
      yield* website.create("By hand");
      yield* website.create("Issue 14", {
        description: "Details 14",
        issue: { tracker: LINEAR, key: "ENG-14", url: issueUrl("ENG-14") },
      });
      yield* website.link(WEBSITE);
      const ids = new Map(
        (yield* website.tasks).map(({ id, issue }) => [issue?.externalId ?? id, id]),
      );
      const edit = (number: number, input: Parameters<typeof website.update>[1]) =>
        website.update(ids.get(`issue-${number}`)!, input);
      const worker = yield* kit.createThread("worker", website.projectId, website.initiativeId);
      yield* edit(2, { after: null });
      yield* edit(3, { title: "Mine" });
      yield* edit(4, { description: "Mine" });
      yield* edit(5, { worker: worker.id });
      yield* edit(6, { resolution: "done" });
      yield* edit(7, { resolution: "canceled" });
      yield* edit(10, { title: "Mine too" });
      yield* edit(11, { issue: null });
      yield* edit(16, { title: "Both" });
      for (const number of [8, 9, 10, 14]) linear.issue(number, { state: done });
      linear.issue(12, { title: "Renamed", description: "Rewritten" });
      linear.hide(13);
      // Edited in T3 first, so it stays the user's text although Linear says the same by now.
      linear.issue(16, { title: "Both" });
      linear.issue(17, { project: { id: BILLING }, state: done });
      linear.issue(18, { trashed: true });
      linear.issue(19, { archivedAt: LATER });
      yield* website.refresh();
      yield* edit(8, { resolution: null });

      const shown = (yield* website.status).project!;
      expect([shown.removes, shown.keeps, shown.reopens]).toEqual([6, 14, 3]);
      const inLinear = linear.requests.length;
      expect((yield* refusal(website.unlink("another-link"))).reason).toBe("link-changed");
      yield* sql`
        CREATE TRIGGER refuse_delete BEFORE DELETE ON initiative_tasks WHEN OLD.title = 'Issue 9'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      const before = yield* kit.saved;
      expect((yield* refusal(website.unlink(shown.linkId))).message).toBe(
        "Couldn't unlink. Nothing was removed. Try again.",
      );
      expect(yield* kit.saved).toEqual(before);
      yield* sql`DROP TRIGGER refuse_delete`;

      // Touched after the counts were shown, so it stays.
      yield* edit(1, { description: "Just now" });
      expect(yield* website.unlink(shown.linkId)).toEqual({ removed: 5, kept: 15 });
      expect(yield* website.unlink(shown.linkId)).toEqual({ alreadyUnlinked: true });
      expect((yield* website.status).project).toBeNull();
      expect(linear.requests.length).toBe(inLinear);
      const kept = [
        byHand("By hand"),
        imported(14),
        imported(1, { description: "Just now" }),
        imported(3, { title: "Mine" }),
        imported(4, { description: "Mine" }),
        imported(5),
        imported(6),
        imported(7),
        imported(8),
        imported(10, { title: "Mine too" }),
        imported(11, { key: null }),
        // Linking again wouldn't bring these back.
        imported(13),
        imported(16, { title: "Both" }),
        imported(17),
        imported(18),
      ].map((task) => ({ ...task, linear: undefined }));
      const left = yield* website.tasks;
      expect(left.map(brief)).toEqual(kept);
      const decisions = left.map(({ worker, resolution }) => [
        worker?.threadId,
        resolution?.outcome,
      ]);
      expect(decisions.slice(5, 8)).toEqual([
        [worker.id, undefined],
        [undefined, "done"],
        [undefined, "canceled"],
      ]);

      yield* website.link(WEBSITE);
      const again = yield* website.tasks;
      expect(again.slice(0, left.length).map(({ id }) => id)).toEqual(left.map(({ id }) => id));
      expect(
        again.map(({ title, description, issue }) => [title, description, issue?.key]),
      ).toEqual([
        ...kept.map(({ title, description, key }) => [title, description, key ?? undefined]),
        ...[
          imported(2),
          imported(12, { title: "Renamed", description: "Rewritten" }),
          imported(15),
        ].map(({ title, description, key }) => [title, description, key]),
      ]);
      expect(
        (yield* website.status)
          .project!.flagged.filter(({ differs }) => differs)
          .map(({ key }) => key),
      ).toEqual(["ENG-1", "ENG-3", "ENG-4", "ENG-10"]);
      // One whose text is Linear's follows again; one that was edited keeps its text.
      for (const number of [3, 5, 16]) linear.issue(number, { title: "Later" });
      yield* website.refresh();
      expect((yield* website.tasks).filter(({ title }) => title === "Later")).toHaveLength(1);
      expect((yield* website.tasks).find(({ issue }) => issue?.key === "ENG-5")!.title).toBe(
        "Later",
      );

      yield* website.archive;
      const { linkId } = (yield* website.status).project!;
      expect(yield* website.unlink(linkId)).toMatchObject({ removed: 3 });

      // A task made by hand is no copy, not even once it has Linear's text.
      linear.issue(20, { project: { id: BILLING } });
      const notes = yield* alone(kit, "Notes");
      yield* notes.create("Written by hand", {
        issue: { tracker: LINEAR, key: "ENG-20", url: issueUrl("ENG-20") },
      });
      yield* notes.link(BILLING);
      yield* notes.useText("Written by hand");
      const own = (yield* notes.status).project!;
      expect([own.removes, own.keeps]).toEqual([0, 1]);
      expect(yield* notes.unlink(own.linkId)).toEqual({ removed: 0, kept: 1 });
      expect((yield* notes.tasks).map(({ title }) => title)).toEqual(["Issue 20"]);
      expect(linear.mutations()).toEqual([]);
    }),
  ),
);

it.effect("unlinking keeps the copies that are proposed, approved or waited for", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      for (const number of [1, 2, 3, 4, 5]) kit.linear.issue(number);
      const website = yield* linked(kit);
      const other = yield* linked(kit, "Other");
      const [proposed, approved, waitedFor, sentBack, plain] = [1, 2, 3, 4, 5].map(website.taskOf);
      const plans = Effect.map(
        website.planned,
        ({ tasks }) => new Map(tasks.map(({ id, plan }) => [id, plan!])),
      );
      yield* website.create("Follow-up");
      yield* website.propose([
        { id: proposed! },
        { id: sentBack! },
        { id: taskId("Follow-up"), waitsFor: [waitedFor!] },
      ]);
      const { fingerprint } = (yield* plans).get(approved!)!;
      yield* website.approve([{ id: approved!, fingerprint: fingerprint! }]);
      const first = [{ id: plain!, fingerprint: (yield* plans).get(plain!)!.fingerprint! }];
      yield* website.approve(first);
      yield* website.withdraw(plain!);
      yield* website.sendBack([sentBack!], "Split it");
      // Another initiative's tasks have the same ids, and keep nothing here.
      yield* other.propose([{ id: plain! }, { id: proposed!, waitsFor: [sentBack!] }]);
      const before = yield* plans;

      const { linkId, removes, keeps } = (yield* website.status).project!;
      expect.soft({ removes, keeps }).toEqual({ removes: 2, keeps: 4 });
      expect.soft(yield* website.unlink(linkId)).toEqual({ removed: 2, kept: 4 });
      const kept = [proposed!, approved!, waitedFor!, taskId("Follow-up")];
      expect(yield* plans).toEqual(new Map(kept.map((id) => [id, before.get(id)!])));

      yield* TestClock.adjust("1 minute");
      yield* website.link(WEBSITE);
      // It is a new task, which the request that approved the removed one doesn't cover.
      const { results } = yield* website.approve(first);
      expect.soft(results[0]!.refused?.reason).toBe("changed");
      const again = yield* plans;
      expect(again.get(approved!)!.approval).toBe("approved");
      const { approval, sentBack: note } = again.get(sentBack!)!;
      expect([approval, note]).toEqual(["none", undefined]);
      expect((yield* other.planned).tasks.map(({ plan }) => plan!.approval)).toEqual([
        "proposed",
        "none",
        "none",
        "none",
        "proposed",
      ]);
    }),
  ),
);

it.effect("a hold outlasts its Linear issue being closed, and the link itself", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      for (const number of [1, 2]) linear.issue(number);
      const website = yield* linked(kit);
      const [closed, other] = [1, 2].map(website.taskOf);
      yield* website.propose([{ id: closed! }, { id: other! }]);
      yield* website.putOnHold([closed!, other!], "Not yet");
      const holds = Effect.map(website.planned, ({ tasks }) =>
        tasks.map(({ id, plan }) => [id, plan!.approval, plan!.onHold?.note]),
      );
      const both = [
        [closed!, "none", "Not yet"],
        [other!, "none", "Not yet"],
      ];
      linear.issue(1, { state: done });
      yield* website.refresh();
      expect(yield* holds).toEqual([[closed!, "none", undefined], both[1]]);
      linear.issue(1, { state: started });
      yield* website.refresh();
      expect(yield* holds).toEqual(both);
      const { linkId } = (yield* website.status).project!;
      expect(yield* website.unlink(linkId)).toEqual({ removed: 0, kept: 2 });
      expect(yield* holds).toEqual(both);
    }),
  ),
);

it.effect("unlinking queues no task that its Linear issue was holding back", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const reopened = "closed, reopened in T3";
      const cases: ReadonlyArray<
        readonly [string, Partial<FakeLinearIssue> | "hide", approval: string, proposal: string]
      > = [
        ["open", {}, "approved", "proposed"],
        ["completed", { state: done }, "none", "none"],
        ["canceled", { state: canceled }, "none", "none"],
        ["completed and archived", { state: done, archivedAt: LATER }, "none", "none"],
        [reopened, { state: done }, "approved", "proposed"],
        ["moved", { project: { id: BILLING } }, "changed", "proposed"],
        ["archived", { archivedAt: LATER }, "changed", "proposed"],
        ["deleted", { trashed: true }, "changed", "proposed"],
        ["hidden", "hide", "changed", "proposed"],
      ];
      // Each once approved and once only proposed.
      const tasks = cases.flatMap(([name, change, approval, proposal]) => [
        { name: `${name}, approved`, change, after: approval },
        { name: `${name}, proposed`, change, after: proposal },
      ]);
      const last = tasks.length + 1;
      for (let number = 1; number <= last; number++) linear.issue(number);
      const website = yield* linked(kit);
      const ids = tasks.map((_, index) => website.taskOf(index + 1));
      // Stays after unlinking because another task waits for it.
      const sentBack = website.taskOf(last);
      yield* website.propose([{ id: sentBack }, { id: ids[0]!, waitsFor: [sentBack] }]);
      yield* website.sendBack([sentBack], "Split it");
      linear.issue(last, { state: done });
      const planned = Effect.map(website.planned, (list) =>
        ids.map((id) => list.tasks.find((task) => task.id === id)!.plan!),
      );
      const decide = (isIncluded: (name: string) => boolean) =>
        Effect.gen(function* () {
          const included = ids.filter((_, index) => isIncluded(tasks[index]!.name));
          yield* website.propose(included.map((id) => ({ id })));
          const plans = yield* planned;
          yield* website.approve(
            ids.flatMap((id, index) =>
              included.includes(id) && index % 2 === 0
                ? [{ id, fingerprint: plans[index]!.fingerprint! }]
                : [],
            ),
          );
        });
      yield* decide(() => true);
      for (const [index, { change }] of tasks.entries()) {
        if (change === "hide") linear.hide(index + 1);
        else linear.issue(index + 1, change);
      }
      yield* website.refresh();
      const isReopened = (name: string) => name.startsWith(reopened);
      for (const [index, { name }] of tasks.entries()) {
        if (isReopened(name)) yield* website.update(ids[index]!, { resolution: null });
      }
      yield* decide(isReopened);

      yield* website.unlink((yield* website.status).project!.linkId);
      const shown = (yield* planned).map(({ approval, queued }, index) => [
        tasks[index]!.name,
        approval,
        queued,
      ]);
      expect(shown).toEqual(tasks.map(({ name, after }) => [name, after, after === "approved"]));
      const { tasks: left } = yield* website.planned;
      expect(left.find(({ id }) => id === sentBack)?.plan?.sentBack?.note).toBe("Split it");
    }),
  ),
);

it.effect("unlinking keeps every copy from when the project is gone until it is read again", () =>
  Effect.gen(function* () {
    const databaseLayer = yield* fileDatabase;
    const linear = makeFakeLinear();
    linear.issue(1);
    linear.issue(2);
    const project = linear.projects.get(WEBSITE)!;
    const unavailable = () => new Response("", { status: 503 });
    const refreshed = (website: ReturnType<InitiativeLinearKit["initiativeOf"]>) =>
      Effect.andThen(
        website.refresh(),
        Effect.map(website.status, ({ project }) => [
          project!.failure?.kind,
          project!.removes,
          project!.keeps,
        ]),
      );
    const thread = yield* withServer(
      (kit) =>
        Effect.gen(function* () {
          const website = yield* linked(kit);
          linear.intercept = unavailable;
          expect(yield* refreshed(website)).toEqual(["unavailable", 2, 0]);
          linear.intercept = () => undefined;
          for (const again of [false, true]) {
            linear.projects.delete(WEBSITE);
            expect([again, ...(yield* refreshed(website))]).toEqual([again, "not-found", 0, 2]);
            linear.intercept = unavailable;
            expect([again, ...(yield* refreshed(website))]).toEqual([again, "unavailable", 0, 2]);
            linear.intercept = () => undefined;
            yield* kit.saveKey(null, null);
            expect([again, ...(yield* refreshed(website))]).toEqual([again, "not-connected", 0, 2]);
            yield* kit.saveKey(null, FIRST_KEY);
            if (again) break;
            linear.projects.set(WEBSITE, project);
            expect(yield* refreshed(website)).toEqual([undefined, 2, 0]);
          }
          return website.thread;
        }),
      { linear, databaseLayer },
    );
    yield* withServer(
      (kit) =>
        Effect.gen(function* () {
          const website = kit.initiativeOf(thread);
          linear.intercept = unavailable;
          expect(yield* refreshed(website)).toEqual(["unavailable", 0, 2]);
          linear.intercept = () => undefined;
          const { linkId } = (yield* website.status).project!;
          expect(yield* website.unlink(linkId)).toEqual({ removed: 0, kept: 2 });
          expect((yield* website.tasks).map(({ title }) => title)).toEqual(["Issue 1", "Issue 2"]);
          linear.projects.set(WEBSITE, project);
          yield* website.link(WEBSITE);
          expect((yield* website.status).project).toMatchObject({ removes: 2, keeps: 0 });
        }),
      { linear, databaseLayer },
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("choosing another account for a link that is gone by then changes nothing", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, accounts } = kit;
      yield* accounts.addAccount({ tracker: LINEAR, accountId: SECOND_ACCOUNT, createdAt: LATER });
      yield* kit.saveKey(SECOND_ACCOUNT, SECOND_KEY);
      linear.issue(1);
      for (const next of ["unlinked", "linked again"] as const) {
        const website = yield* linked(kit, next);
        const { linkId } = (yield* website.status).project!;
        const reading = yield* linear.hold("T3ProjectIssues");
        const choosing = yield* Effect.forkChild(
          Effect.exit(website.replace(linkId, WEBSITE, SECOND_ACCOUNT)),
        );
        yield* reading.reached;
        yield* website.unlink(linkId);
        if (next === "linked again") yield* website.link(WEBSITE);
        const won = yield* kit.saved;
        yield* reading.release;
        expect([next, Exit.isFailure(yield* Fiber.join(choosing))]).toEqual([next, true]);
        expect(yield* kit.saved).toEqual(won);
      }
      for (const wait of ["its turn", "Git", "Git again"] as const) {
        const website = yield* linked(kit, `Unlinked during ${wait}`);
        const { linkId } = (yield* website.status).project!;
        const answered = yield* during(
          kit,
          wait,
          told(website.replace(linkId, WEBSITE, SECOND_ACCOUNT)),
          {
            folder: `/w/unlinked during ${wait.toLowerCase()}`,
            projectId: WEBSITE,
            change: website.unlink(linkId),
          },
        );
        expect([wait, answered?.reason]).toEqual([wait, "link-changed"]);
        expect([(yield* website.status).project, yield* website.tasks]).toEqual([null, []]);
      }
    }),
  ),
);

it.effect("disconnecting Linear while the project is read saves nothing of it", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      linear.pageSize = 1;
      linear.issue(1);
      linear.issue(2);
      const website = yield* linked(kit);
      const { tasks, issues } = yield* kit.saved;
      linear.issue(1, { title: "Too late" });
      linear.issue(3);
      const reading = yield* linear.hold("T3ProjectIssues");
      const refreshing = yield* Effect.forkChild(Effect.exit(website.refresh()));
      yield* reading.reached;
      yield* kit.saveKey(null, null);
      yield* reading.release;
      yield* Fiber.join(refreshing);
      const after = yield* kit.saved;
      expect([after.tasks, after.issues]).toEqual([tasks, issues]);
      expect((yield* website.status).project!.failure).toEqual({
        kind: "not-connected",
        retryAt: null,
      });
    }),
  ),
);

it.effect("a rate limit counts for choosing and linking a project too, also after unlinking", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, accounts, service } = kit;
      yield* accounts.addAccount({ tracker: LINEAR, accountId: SECOND_ACCOUNT, createdAt: LATER });
      yield* kit.saveKey(SECOND_ACCOUNT, SECOND_KEY);
      const website = yield* linked(kit);
      const docs = yield* alone(kit, "Docs");
      const list = service.listProjects({ accountId: null });
      const calls = [
        ["the list", list],
        ["a link", docs.link(WEBSITE)],
        ["a refresh", website.refresh()],
      ] as const;
      const limits = { "retry-after": String(30 * 60) };
      for (const [name, first] of calls) {
        const { epochMilliseconds: now } = yield* DateTime.now;
        linear.intercept = () => linearAnswers.rateLimited(limits);
        const asked = linear.requests.length;
        yield* Effect.exit(first);
        linear.intercept = () => undefined;
        expect([name, linear.requests.length]).toEqual([name, asked + 1]);
        yield* minutes(29);
        if (name === "a refresh") {
          yield* website.unlink((yield* website.status).project!.linkId);
        } else {
          yield* website.refresh();
        }
        const told = yield* Effect.forEach(
          [Effect.asVoid(list), Effect.asVoid(docs.link(WEBSITE))],
          (next) =>
            Effect.match(next, {
              onSuccess: () => "went ahead",
              onFailure: ({ kind, retryAt }) => `${kind} until ${retryAt && isoOf(retryAt)}`,
            }),
        );
        const waits = `rate-limited until ${isoOf(now + 30 * 60_000)}`;
        expect([name, ...told, linear.requests.length]).toEqual([name, waits, waits, asked + 1]);
        yield* service.listProjects({ accountId: SECOND_ACCOUNT });
        yield* minutes(1);
        expect((yield* list).projects).toHaveLength(2);
      }
    }),
  ),
);

it.effect("a task linked by hand keeps its issue beside one with the same key elsewhere", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      kit.linear.issue(1);
      const website = yield* alone(kit);
      const elsewhere = (name: string) => ({
        tracker: LINEAR,
        key: "ENG-1",
        url: `https://linear.app/${name}/issue/ENG-1`,
      });
      yield* website.create("1 before", { issue: elsewhere("other") });
      yield* website.create("2 ours", { issue: elsewhere("acme") });
      yield* website.create("3 after", { issue: elsewhere("third") });
      expect(yield* website.link(WEBSITE)).toEqual({ added: 0, notAdded: 0 });
      expect((yield* website.tasks).map(({ title, issue }) => [title, issue])).toEqual([
        ["1 before", elsewhere("other")],
        ["2 ours", { ...elsewhere("acme"), externalId: "issue-1" }],
        ["3 after", elsewhere("third")],
      ]);
    }),
  ),
);

it.effect("a folder Git can't read is not linked, and a refresh keeps its known repository", () =>
  withServer(
    (kit) =>
      Effect.gen(function* () {
        kit.linear.issue(1);
        const malformedOrigin = gitConfig.remotes({ origin: "file://[oops/source" });
        const at = (name: string, folder: string) =>
          Effect.flatMap(kit.createProject(name, null, folder), (projectId) =>
            kit.createInitiative(name, projectId),
          );
        const failures = [
          ["broken", (yield* makeFolder(gitConfig.broken)).folder],
          ["broken remotes", (yield* makeFolder(gitConfig.brokenRemotes)).folder],
          ["malformed origin", (yield* makeFolder(malformedOrigin)).folder],
          ["missing", `${(yield* makeFolder(null)).folder}/missing`],
        ] as const;
        for (const [name, folder] of failures) {
          const initiative = yield* at(name, folder);
          const told = yield* Effect.exit(refusal(initiative.link(BILLING)));
          expect([name, told]).toEqual([
            name,
            Exit.succeed({
              reason: "failed",
              message:
                "T3 Code couldn't tell which repository this project is in. Check the address of its origin remote, then try again.",
            }),
          ]);
          expect((yield* initiative.status).project).toBeNull();
        }
        // These have been read: they are repositories of their own.
        for (const config of [null, gitConfig.noRemote]) {
          const { folder } = yield* makeFolder(config);
          const initiative = yield* at(`own ${config === null}`, folder);
          expect(yield* initiative.link(BILLING)).toEqual({ added: 0, notAdded: 0 });
        }

        const web = yield* makeFolder(gitConfig.origin);
        const website = yield* at("Website", web.folder);
        yield* website.link(WEBSITE);
        const clone = yield* at("Clone", (yield* makeFolder(gitConfig.origin)).folder);
        for (const config of [
          gitConfig.broken,
          gitConfig.brokenRemotes,
          malformedOrigin,
          gitConfig.remotes({ origin: "" }),
          gitConfig.remotes({ origin: "https://github.com/org/.." }),
        ]) {
          yield* web.configure(config);
          kit.linear.issue(1, { title: config });
          yield* website.refresh();
          expect((yield* website.tasks).map(({ title }) => title)).toEqual([config.trim()]);
          const told = yield* Effect.exit(refusal(clone.link(BILLING)));
          expect(told).toMatchObject(Exit.succeed({ reason: "repo-linked" }));
        }
      }),
    { realGit: true },
  ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a full initiative takes issues in creation order and the rest when there is room", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, sql } = kit;
      for (let number = 1; number <= 5; number++) linear.issue(number);
      linear.issue(6, { state: done });
      const website = yield* alone(kit);
      yield* website.create("First");
      yield* sql`
        WITH RECURSIVE numbers(n) AS (SELECT 2 UNION ALL SELECT n + 1 FROM numbers WHERE n < 498)
        INSERT INTO initiative_tasks (
          coordinator_thread_id, task_id, position, title, description, created_at, updated_at
        )
        SELECT ${website.initiativeId}, 'hand-' || n, n, 'Hand ' || n, '', ${LATER}, ${LATER}
        FROM numbers
      `;
      expect(yield* website.link(WEBSITE)).toEqual({ added: 2, notAdded: 3 });
      const last = Effect.map(website.tasks, (tasks) => [
        tasks.length,
        ...tasks.slice(498).map(({ title }) => title),
      ]);
      expect(yield* last).toEqual([500, "Issue 1", "Issue 2"]);
      expect((yield* website.status).project).toMatchObject({ issueCount: 2, notAdded: 3 });
      yield* sql`DELETE FROM initiative_tasks WHERE task_id = 'hand-2'`;
      yield* website.refresh();
      expect((yield* last).slice(-2)).toEqual(["Issue 2", "Issue 3"]);
      expect((yield* website.status).project).toMatchObject({ issueCount: 3, notAdded: 2 });
    }),
  ),
);

it.effect("text too long for a task is cut, says so, and still follows Linear", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear } = kit;
      const titleNote = "… (rest in Linear)";
      const note = "\n\nThe rest is in Linear.";
      linear.issue(1, { title: "a".repeat(200), description: "b".repeat(16_000) });
      linear.issue(2, { title: "a".repeat(201), description: "b".repeat(16_001) });
      // An odd start puts each two-part character across every even place to cut.
      linear.issue(3, { title: `a${"😀".repeat(100)}`, description: `b${"😀".repeat(8_000)}` });
      linear.issue(4, { title: "😀".repeat(101), description: "😀".repeat(8_001) });
      linear.issue(5, { title: "  \n ", description: null });
      linear.issue(6, { title: "  Padded  ", description: "  kept  " });
      const website = yield* linked(kit);
      const tasks = yield* website.tasks;
      const source = (number: number) =>
        number === 3
          ? [`a${"😀".repeat(100)}`, `b${"😀".repeat(8_000)}`]
          : ["😀".repeat(101), "😀".repeat(8_001)];
      expect([tasks[0]!.title, tasks[0]!.description]).toEqual([
        "a".repeat(200),
        "b".repeat(16_000),
      ]);
      expect([tasks[1]!.title, tasks[1]!.description]).toEqual([
        "a".repeat(200 - titleNote.length) + titleNote,
        "b".repeat(16_000 - note.length) + note,
      ]);
      for (const number of [3, 4]) {
        const { title, description } = tasks[number - 1]!;
        const [wholeTitle, wholeDescription] = source(number);
        expect([title.isWellFormed(), description.isWellFormed()]).toEqual([true, true]);
        expect(title.length).toBeGreaterThanOrEqual(199);
        expect(title.length).toBeLessThanOrEqual(200);
        expect(description.length).toBeGreaterThanOrEqual(15_999);
        expect(description.length).toBeLessThanOrEqual(16_000);
        expect(title.endsWith(titleNote) && description.endsWith(note)).toBe(true);
        expect(wholeTitle!.startsWith(title.slice(0, -titleNote.length))).toBe(true);
        expect(wholeDescription!.startsWith(description.slice(0, -note.length))).toBe(true);
      }
      expect(tasks.slice(4).map(({ title, description }) => [title, description])).toEqual([
        ["ENG-5", ""],
        ["Padded", "  kept  "],
      ]);
      expect((yield* website.status).project).toMatchObject({ flaggedCount: 0, removes: 6 });
      linear.issue(2, { title: "Short", description: "Short" });
      yield* website.refresh();
      expect((yield* website.tasks)[1]).toMatchObject({ title: "Short", description: "Short" });
    }),
  ),
);

it.effect("the switch is off until the user turns it on, and does not depend on a link", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const website = yield* alone(kit);
      const other = yield* alone(kit, "Other");
      expect(yield* website.status).toEqual({ agentWritesAllowed: false, project: null });
      const seen = yield* Effect.forkChild(
        website.until(({ agentWritesAllowed }) => agentWritesAllowed),
        { startImmediately: true },
      );
      yield* website.allowWrites(true);
      expect(yield* Fiber.join(seen)).toEqual({ agentWritesAllowed: true, project: null });
      expect((yield* other.status).agentWritesAllowed).toBe(false);
      yield* website.link(WEBSITE);
      expect((yield* website.status).agentWritesAllowed).toBe(true);
      yield* website.unlink((yield* website.status).project!.linkId);
      expect(yield* website.status).toEqual({ agentWritesAllowed: true, project: null });
      yield* website.archive;
      yield* website.allowWrites(false);
      expect((yield* website.status).agentWritesAllowed).toBe(false);
      yield* other.delete;
      expect((yield* refusal(other.allowWrites(true))).reason).toBe("not-found");
      expect((yield* kit.saved).links.map((row) => row.coordinator_thread_id)).toEqual([
        website.initiativeId,
      ]);
    }),
  ),
);

it.effect("a client in the tab follows what others do, without the issues' descriptions", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      kit.linear.issue(1, { description: "Private notes" });
      const website = yield* alone(kit);
      const seen = yield* Effect.forkChild(
        website.until(({ project }) => project?.flaggedCount === 1),
        { startImmediately: true },
      );
      yield* website.link(WEBSITE);
      const [task] = yield* website.tasks;
      yield* website.update(task!.id, { title: "Mine" });
      expect(JSON.stringify(yield* Fiber.join(seen))).not.toContain("Private notes");
    }),
  ),
);

it.effect("the picker offers the chosen account's projects and leaves out archived ones", () =>
  withServer((kit) =>
    Effect.gen(function* () {
      const { linear, accounts, service } = kit;
      yield* accounts.addAccount({ tracker: LINEAR, accountId: SECOND_ACCOUNT, createdAt: LATER });
      yield* kit.saveKey(SECOND_ACCOUNT, SECOND_KEY);
      linear.projects.set("old", {
        ...linear.projects.get(BILLING)!,
        id: "old",
        name: "Old",
        archivedAt: LATER,
      });
      linear.pageSize = 1;
      const offered = (id: string, name: string) => ({
        id,
        name,
        url: `https://linear.app/acme/project/${id}`,
        statusName: "Building",
      });
      const first = yield* service.listProjects({ accountId: SECOND_ACCOUNT, search: "b" });
      expect(first).toEqual({ projects: [offered(WEBSITE, "Website relaunch")], nextCursor: "1" });
      expect(
        yield* service.listProjects({ accountId: SECOND_ACCOUNT, search: "b", cursor: "1" }),
      ).toEqual({ projects: [offered(BILLING, "Billing")], nextCursor: null });
      expect(linear.requests.map(({ authorization }) => authorization)).toEqual([
        SECOND_KEY,
        SECOND_KEY,
      ]);
      expect(linear.requests[0]!.variables.filter).toEqual({ name: { containsIgnoreCase: "b" } });
      yield* accounts.removeAccount({ tracker: LINEAR, accountId: SECOND_ACCOUNT });
      yield* kit.saveKey(SECOND_ACCOUNT, null);
      const missing = yield* Effect.flip(service.listProjects({ accountId: SECOND_ACCOUNT }));
      expect([missing.reason, missing.kind]).toEqual(["linear", "account-missing"]);
      expect(linear.requests).toHaveLength(2);
    }),
  ),
);
