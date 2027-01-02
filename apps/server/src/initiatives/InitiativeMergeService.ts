import { ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { isAnswerable } from "@t3tools/contracts/initiativeRun";
import { OrchestrationV2ConversationMessageJson as Message } from "@t3tools/contracts/orchestrationV2";
import { resolveTextGenerationSelectionEnabled } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type { MergeInstructionInput } from "@t3tools/provider-core/server/textGeneration";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import type { InstructedMergeRead as Read } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { PullRequestCaller } from "../pullRequest/PullRequestCaller.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as InitiativeRunStore from "./InitiativeRunStore.ts";
import * as InitiativeTaskService from "./InitiativeTaskService.ts";
import * as RepositoryOrigin from "./RepositoryOrigin.ts";
import { isSamePullRequest } from "./RunPullRequestPolicy.ts";
import { needsAnswer, pullRequestsTouched } from "./runInterview.ts";

type Target = MergeInstructionInput["pullRequests"][number];
type Input = { messageId: string; pullRequests: readonly Target[] };
type Outcome = {
  status: "merged" | "refused" | "skipped" | "already-used" | "unknown";
  reason: string;
  checks?: Read["checks"];
};
type Row = {
  thread: string;
  message: string;
  number: number;
  project: string;
  origin: string;
  digest: string;
  target: string;
  base: string;
  head: string;
  opened: string;
  dependencies: string;
  model: string | null;
  checked: number;
  state: string;
  reason: string | null;
  updated: number;
};
const stale = "The head or target changed. Send a new instruction.";
const unsure =
  "I couldn't verify the instruction. Name the pull request numbers in a new message, like #12.";
const unknown: Outcome = {
  status: "unknown",
  reason: "The merge outcome is unknown. Check the host before taking further action.",
};
const refused = (reason: string): Outcome => ({ status: "refused", reason });
const numbers = (s: string) => [...s.matchAll(/#([1-9][0-9]*)\b/g)].map((m) => Number(m[1]));

export function clearMergeScope(text: string) {
  if (/[^\t -~]/.test(text)) return null;
  const words = text
    .toLowerCase()
    .replace(/[ \t]+/g, " ")
    .trim()
    .replace(/[.!]$/, "");
  const command =
    /^(?:please )?merge (.+?)(?: in (?:the correct|dependency) order)?(?: in my fork)?$/.exec(
      words,
    )?.[1];
  if (!command) return null;
  if (/^all (?:ready (?:prs|pull requests)|(?:prs|pull requests) that are ready)$/.test(command))
    return "all" as const;
  if (
    !/^(?:(?:prs?|pull requests?) )?#[1-9]\d*(?:, #[1-9]\d*)*(?:,? and #[1-9]\d*)?$/.test(command)
  )
    return null;
  const ids = [...new Set(numbers(command))];
  return ids.every(Number.isSafeInteger) ? ids : null;
}

const human = (m: Message) =>
  m.role === "user" &&
  m.createdBy === "user" &&
  !m.context?.guest &&
  !m.scheduledTaskId &&
  !m.senderThreadId &&
  !m.linkedSender &&
  !m.notification &&
  !m.delegatedCompletion &&
  m.workflowScript === undefined &&
  (m.creationSource === "web" || m.creationSource === "mobile");
const decodeMessage = Schema.decodeEffect(Schema.fromJsonString(Message));
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeNumbers = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.Int)));
const coordinator = "Return this request to the active initiative coordinator.";
const source = "I couldn't verify this as a message you sent here.";
const acknowledgment = (text: string) => /^(?:thanks|thank you|ok|okay)[.!]?$/i.test(text.trim());
const eligibleRun = (status: string | null | undefined) =>
  !!status && ["running", "waiting", "completed", "interrupted", "failed"].includes(status);
const history = Effect.fn("InitiativeMergeService.history")(function* (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  id: string,
  created: string,
) {
  const events = yield* sql<{
    sequence: number;
    payload: string;
    command: string | null;
    status: string | null;
  }>`
 SELECT e.sequence,e.payload_json AS payload,e.command_id AS command,r.status
 FROM orchestration_events e LEFT JOIN orchestration_v2_projection_runs r
 ON r.thread_id=e.stream_id AND r.run_id=json_extract(e.payload_json,'$.runId')
 WHERE e.application_event_version=2 AND e.aggregate_kind='thread' AND e.stream_id=${thread}
 AND e.event_type='message.updated' AND (json_extract(e.payload_json,'$.role')='user'
 OR (json_extract(e.payload_json,'$.role')='assistant' AND json_extract(e.payload_json,'$.streaming')=0))
 ORDER BY e.sequence`;
  const messages = yield* Effect.forEach(events, (e) =>
    decodeMessage(e.payload).pipe(Effect.map((m) => ({ ...e, m }))),
  );
  const first = new Map<string, (typeof messages)[number]>();
  for (const event of messages) if (!first.has(event.m.id)) first.set(event.m.id, event);
  const sent = first.get(id);
  if (
    !sent ||
    !human(sent.m) ||
    sent.m.threadId !== thread ||
    /^command:(?:unread-steer|steer-follow-up):/.test(sent.command ?? "")
  )
    return yield* Effect.fail(source);
  const time = DateTime.toEpochMillis(sent.m.createdAt);
  if (!(time >= Date.parse(created))) return yield* Effect.fail(source);
  if (
    time !== DateTime.toEpochMillis(sent.m.updatedAt) ||
    messages.some((e) => e.m.id === id && e.m.text !== sent.m.text)
  )
    return yield* Effect.fail("This message was edited after you sent it. Send it again.");
  const current = messages.findLast((e) => e.m.id === id)!;
  if (!eligibleRun(current.status))
    return yield* Effect.fail("That message is queued, cancelled, rolled back or unavailable.");
  const age = (yield* Clock.currentTimeMillis) - time;
  if (age < 0 || age > 86400000)
    return yield* Effect.fail(
      "The instruction expired or has an invalid date. Send a new one within 24 hours.",
    );
  const earlier = [...first.values()].filter((e) => e.sequence < sent.sequence);
  const prior = earlier.filter((e) => human(e.m)).at(-1);
  const turns = yield* sql<{ id: string; message: string; sequence: number; status: string }>`
 SELECT json_extract(payload_json,'$.id') id,json_extract(payload_json,'$.userMessageId') message,
 sequence,json_extract(payload_json,'$.status') status FROM orchestration_events
 WHERE application_event_version=2 AND aggregate_kind='thread' AND stream_id=${thread}
 AND event_type IN ('run.created','run.updated') AND sequence<${sent.sequence}
 AND json_extract(payload_json,'$.status') IN ('running','completed') ORDER BY sequence`;
  const automatic = turns.some(
    (t) => t.sequence > (prior?.sequence ?? 0) && t.message !== id && !humanMessage(t.message),
  );
  function humanMessage(message: string) {
    const event = first.get(message);
    return event !== undefined && human(event.m);
  }
  const last = turns.filter((t) => t.status === "completed").at(-1);
  const context =
    automatic || !last
      ? []
      : messages
          .filter(
            (e) =>
              e.sequence < sent.sequence &&
              e.m.runId === last.id &&
              e.m.role === "assistant" &&
              !e.m.streaming,
          )
          .map((e) => e.m.text);
  const later = messages.filter((e) => {
    const original = first.get(e.m.id)!;
    return (
      original.sequence > sent.sequence &&
      (human(original.m) ||
        (original.m.id.startsWith("approval-feedback:") &&
          original.m.createdBy === "user" &&
          original.m.creationSource === "server" &&
          !original.m.context?.guest))
    );
  });
  return {
    time,
    instruction: sent.m.text,
    previous: automatic ? "" : (prior?.m.text ?? ""),
    sequence: messages.at(-1)!.sequence,
    runId: current.m.runId,
    original: sent.sequence,
    context,
    automatic,
    later: later.map((e) => e.m.text),
    checked: later.findLast((e) => !acknowledgment(e.m.text))?.sequence ?? sent.sequence,
  };
});

function decideMerge(
  h: Effect.Success<ReturnType<typeof history>>,
  pr: Target,
  read: Read,
  answer: boolean,
) {
  const scope = answer ? null : clearMergeScope(h.instruction);
  if (scope && scope !== "all" && !scope.includes(pr.number))
    return "The instruction didn't name this pull request.";
  if (
    (!scope || scope === "all") &&
    !(Math.floor(Date.parse(read.createdAt) / 1000) < Math.floor(h.time / 1000))
  )
    return "This pull request wasn't verifiably open before the instruction.";
  let judge = !scope;
  for (const text of h.later) {
    if (acknowledgment(text)) continue;
    const next = clearMergeScope(text);
    if (
      next ||
      /^(?:please\s+)?(?:stop|hold|wait|pause|cancel|don['’]?t|do not|never)\b/i.test(text.trim())
    ) {
      const ids = numbers(text);
      if (!ids.length || ids.includes(pr.number))
        return "This instruction was withdrawn or replaced.";
      if ((next && scope !== "all") || /^(?:don['’]?t|do not) merge #\d+[.!]?$/i.test(text.trim()))
        continue;
    }
    judge = true;
  }
  if (!scope && !answer) {
    const text = h.instruction.trim().replace(/[.!]$/, "");
    if (
      !/\b(?:merge|land)\b/i.test(text) ||
      /[?`"“”>[\]]|\b(?:when|after|unless|once|provided|what|would|without|ignore|skip|bypass|later|tomorrow|if I|add a task|proof|says?|said)\b/i.test(
        text,
      ) ||
      /^(?:don['’]?t|do not|never|stop)\b/i.test(text)
    )
      return unsure;
    if (/\b[\w.-]+\/[\w.-]+#/.test(text)) return unsure;
    const into = /\binto\s+(\S+)/i.exec(text);
    if (into && into[1] !== read.defaultBranch) return unsure;
    const ids = numbers(text);
    const exclusion = /\b(?:except|don['’]?t|do not|never)\b/i.exec(text);
    if (exclusion && numbers(text.slice(exclusion.index)).includes(pr.number)) return unsure;
    if (ids.length && !/\ball\b/i.test(text) && !ids.includes(pr.number)) return unsure;
    if (
      /:\/\//.test(text) &&
      text.toLowerCase() !==
        "merge https://github.com/" + pr.repository.toLowerCase() + "/pull/" + pr.number
    )
      return unsure;
    if (!ids.length && !/\ball\b/i.test(text) && !/:\/\//.test(text)) {
      const context = [h.previous, ...h.context].join(" ");
      const bare = /^merge ([1-9]\d*(?:, [1-9]\d*)*(?:,? and [1-9]\d*)?)$/i.exec(text);
      if (bare && !bare[1]!.match(/\d+/g)?.map(Number).includes(pr.number)) return unsure;
      const named = [
        ...context.matchAll(
          /\b(?:prs?|pull requests?) ([1-9]\d*(?:, [1-9]\d*)*(?:,? and [1-9]\d*)?)/gi,
        ),
      ].flatMap((m) => m[1]!.match(/\d+/g)!.map(Number));
      if (!numbers(context).includes(pr.number) && !(bare && named.includes(pr.number)))
        return unsure;
    }
    if (/\bif\b/i.test(text) && (!/\bif ci passed[.!]?$/i.test(text) || read.checks !== "passing"))
      return unsure;
  }
  return judge ? "judge" : null;
}

export class InitiativeMergeService extends Context.Service<
  InitiativeMergeService,
  {
    readonly merge: (
      caller: PullRequestCaller,
      input: Input,
    ) => Effect.Effect<{ messageId: string; results: readonly (Target & Outcome)[] }>;
  }
>()("t3/initiatives/InitiativeMergeService") {}

export const make = Effect.fn("InitiativeMergeService.make")(function* (
  prs: Pick<
    PullRequestService.PullRequestService["Service"],
    "readForInstructedMerge" | "checkAction" | "runAction"
  >,
  text: Pick<TextGeneration.TextGeneration["Service"], "judgeMergeInstruction">,
) {
  const sql = yield* SqlClient.SqlClient;
  const origins = yield* RepositoryOrigin.RepositoryOrigin;
  const settings = yield* ServerSettings.ServerSettingsService;
  const tasks = yield* InitiativeTaskService.InitiativeTaskService;
  const runs = yield* InitiativeRunStore.InitiativeRunStore;
  const crypto = yield* Digest.Digest;
  const lock = yield* KeyedLock.make<string>();
  /** None once the initiative is paused or archived. */
  const ownerOf = Effect.fnUntraced(function* (thread: ThreadId) {
    const [owner] = yield* sql<{ project: string; cwd: string; created: string }>`
 SELECT t.project_id project,p.workspace_root cwd,t.created_at created FROM initiatives i
 JOIN orchestration_v2_projection_threads t ON t.thread_id=i.coordinator_thread_id
 JOIN projection_projects p ON p.project_id=t.project_id
 WHERE t.thread_id=${thread} AND t.archived_at IS NULL AND t.deleted_at IS NULL
 AND p.deleted_at IS NULL AND p.archived_at IS NULL AND i.archive_started_at IS NULL AND i.paused_at IS NULL
 AND json_extract(t.payload_json,'$.lineage.parentThreadId') IS NULL AND json_extract(t.payload_json,'$.linkOrigin') IS NULL`;
    return owner;
  });
  const identify = Effect.fn("InitiativeMergeService.identify")(function* (thread: ThreadId) {
    const owner = yield* ownerOf(thread);
    if (!owner) return yield* Effect.fail(coordinator);
    const origin = yield* origins.keyOf(owner.cwd);
    if (!origin || !/^github\.com\/[\w.-]+\/[\w.-]+$/.test(origin))
      return yield* Effect.fail(
        "Only github.com origins support pinned merges. Review it in the app.",
      );
    return {
      ...owner,
      origin,
      projectId: ProjectId.make(owner.project),
      repository: origin.slice(11),
      host: "github.com",
    };
  });
  const blockers = Effect.fn("InitiativeMergeService.blockers")(function* (thread: ThreadId) {
    const facts = yield* tasks.facts(thread);
    const run = yield* runs.current(thread);
    const recorded = run ? yield* runs.pullRequests(run.runId) : [];
    const decisions = run ? yield* runs.decisions(run.runId) : [];
    return (item: Target) => {
      let reason =
        run?.state === "running" || run?.state === "first-questions"
          ? "An autonomous run is active."
          : null;
      const row = recorded.find((r) => isSamePullRequest(item, r));
      const parents = new Set(row?.belowNumbers);
      if (row?.belowNumber) parents.add(row.belowNumber);
      if (
        run &&
        decisions.some(
          (d) =>
            (needsAnswer(d, run.round) ||
              // The interview can be finished without this answer. Until then, no agent merges over it.
              (run.state !== "finished" &&
                d.important &&
                isAnswerable(d) &&
                d.round === run.round &&
                d.answer === null) ||
              d.reworkState === "waiting" ||
              d.reworkState === "ready") &&
            pullRequestsTouched(d, recorded).some((r) => isSamePullRequest(r, item)),
        )
      )
        reason = "An unanswered decision or rework holds this pull request.";
      const links = (entry: (typeof facts)[number]) =>
        entry.task.worker?.pullRequests
          .filter((pr) => !pr.stacked)
          .map((pr) => ({ ...pr, host: URL.canParse(pr.url) ? new URL(pr.url).host : "" })) ?? [];
      for (const task of facts) {
        if (
          !row?.taskIds.includes(task.task.id) &&
          !links(task).some((pr) => isSamePullRequest(pr, item))
        )
          continue;
        for (const id of task.waitsFor) {
          const parent = facts.find((f) => f.task.id === id);
          const linked = parent && links(parent);
          if (!linked?.length && parent?.outcomeForWaiting === "done") continue;
          if (
            !linked?.length ||
            linked.some((pr) => !isSamePullRequest(pr, { ...item, number: pr.number }))
          )
            reason = "A prerequisite task is unfinished or cannot be verified.";
          else for (const pr of linked) parents.add(pr.number);
        }
      }
      return { reason, parents: [...parents] };
    };
  });
  const batch = Effect.fn("InitiativeMergeService.batch")(function* (
    thread: ThreadId,
    owner: Effect.Success<ReturnType<typeof identify>>,
    message: string,
    input: readonly Target[],
    results: Map<Target, Outcome>,
  ) {
    const { origin, project, projectId, created, repository, host, cwd } = owner;
    const ref = (number: number) => ({ projectId, repository, host, number });
    const read = (number: number) => prs.readForInstructedMerge(ref(number));
    const now = yield* Clock.currentTimeMillis;
    const unsettled = new Set<number>();
    for (const row of yield* sql<Row>`SELECT * FROM initiative_merge_instructions WHERE origin=${origin} AND state='claimed'`) {
      const observed = yield* read(row.number).pipe(Effect.orElseSucceed(() => null));
      if (
        !observed ||
        (observed.state === "open" &&
          observed.headSha === row.head &&
          observed.baseBranch === row.target &&
          now - row.updated <= 3600000)
      ) {
        unsettled.add(row.number);
        continue;
      }
      const merged =
        observed.state === "merged" &&
        observed.headSha === row.head &&
        observed.baseBranch === row.target;
      yield* sql`UPDATE initiative_merge_instructions SET state=${merged ? "merged" : "declined"} WHERE thread=${row.thread} AND message=${row.message} AND number=${row.number} AND state='claimed'`;
    }
    const h = yield* history(sql, thread, message, created);
    const digest = Hex.encode(
      yield* crypto.digest(Digest.sha256, new TextEncoder().encode(h.instruction)),
    );
    const rows =
      yield* sql<Row>`SELECT * FROM initiative_merge_instructions WHERE thread=${thread} AND message=${message}`;
    if (rows.some((r) => r.project !== project || r.origin !== origin || r.digest !== digest))
      return yield* Effect.fail(stale);
    const old = new Map(rows.map((r) => [r.number, r]));
    const accepted = new Map<number, Read>();
    const targets = new Map<number, Target>();
    const decisions = new Map<number, string | null>();
    const answer = message.startsWith("async-answer:");
    const free = answer || !clearMergeScope(h.instruction);
    const selection = settings.getSettings.pipe(
      Effect.flatMap((s) => {
        const selected = resolveProjectSettings(s, projectId).settings.textGenerationModelSelection;
        return resolveTextGenerationSelectionEnabled(s, projectId, selected.instanceId)
          ? Effect.succeed(selected)
          : Effect.fail(unsure);
      }),
    );
    const pending: Target[] = [];
    const invalidate = (number: number, reason: string) =>
      sql`UPDATE initiative_merge_instructions SET state='refused',reason=${reason} WHERE thread=${thread} AND message=${message} AND number=${number} AND state='bound'`;
    const same = (a: Read, b: Row) =>
      a.headSha === b.head &&
      a.createdAt === b.opened &&
      a.defaultBranch === b.target &&
      (a.baseBranch === b.base || a.baseBranch === b.target);
    for (const item of input) {
      const { number, expectedHeadSha } = item;
      if (
        item.host !== host ||
        item.repository.toLowerCase() !== repository ||
        !Number.isSafeInteger(number) ||
        number < 1 ||
        !/^[0-9a-f]{40}$/.test(expectedHeadSha)
      ) {
        results.set(
          item,
          refused(
            "Only a full commit on the project's github.com origin is supported. Review it in the app.",
          ),
        );
        continue;
      }
      const other = targets.get(number);
      if (other) {
        results.set(item, refused("Conflicting requests for this pull request."));
        results.set(other, refused("Conflicting requests for this pull request."));
        continue;
      }
      targets.set(number, item);
    }
    for (const [number, item] of targets) {
      if (results.has(item)) continue;
      const { expectedBaseBranch, expectedHeadSha } = item;
      const prior = old.get(number);
      if (unsettled.has(number)) {
        results.set(item, unknown);
        continue;
      }
      if (prior && prior.state !== "bound") {
        results.set(
          item,
          prior.state === "refused"
            ? refused(prior.reason ?? unsure)
            : {
                status: "already-used",
                reason: "This instruction was already used (" + prior.state + ").",
              },
        );
        continue;
      }
      if (free && rows.length && !prior) {
        results.set(item, refused(unsure));
        continue;
      }
      const response = yield* read(number).pipe(Effect.result);
      if (Result.isFailure(response)) {
        results.set(item, refused("Couldn't verify this pull request. Review it in the app."));
        continue;
      }
      const pr = response.success;
      accepted.set(number, pr);
      const mismatch =
        pr.number !== number ||
        pr.repository.toLowerCase() !== repository ||
        pr.headSha !== expectedHeadSha ||
        (pr.baseBranch !== expectedBaseBranch &&
          !(prior && expectedBaseBranch === prior.base && pr.baseBranch === prior.target)) ||
        (!!prior && !same(pr, prior));
      const decision = mismatch ? stale : decideMerge(h, item, pr, answer);
      if (decision === "judge" && prior?.checked !== h.checked) pending.push(item);
      decisions.set(number, decision === "judge" ? null : decision);
    }
    let model: string | null = null;
    if (pending.length) {
      const modelSelection = yield* selection;
      model = yield* encode(modelSelection);
      if (rows.some((r) => r.model && r.model !== model)) return yield* Effect.fail(unsure);
      const checked = yield* text
        .judgeMergeInstruction({ ...h, cwd, projectId, modelSelection, pullRequests: pending })
        .pipe(
          Effect.timeout("60 seconds"),
          Effect.orElseSucceed(() => null),
        );

      for (const p of pending) {
        const verdict = checked?.decisions.find((d) => d.number === p.number)?.verdict;
        if (verdict !== "yes")
          decisions.set(
            p.number,
            verdict === "no" ? "The instruction did not cover this pull request." : unsure,
          );
      }
    }
    // The user's words must cover every open pull request between this one and the default branch.
    const coveredBelow = (pr: Read, seen: readonly number[] = []): readonly number[] | null => {
      if (pr.baseBranch === pr.defaultBranch) return seen;
      const parents = [...accepted.values()].filter(
        (p) => !p.fromFork && p.headBranch === pr.baseBranch,
      );
      const [parent] = parents;
      if (
        !parent ||
        parents.length !== 1 ||
        parent.state !== "open" ||
        seen.includes(parent.number) ||
        decisions.get(parent.number) ||
        results.has(targets.get(parent.number)!)
      )
        return null;
      return coveredBelow(parent, [...seen, parent.number]);
    };
    const below = new Map([...accepted].map(([number, pr]) => [number, coveredBelow(pr)]));
    const policy = yield* blockers(thread);
    const bound = new Map<number, Row>();
    for (const [number, pr] of accepted) {
      const item = targets.get(number)!;
      if (results.has(item)) continue;
      const prior = old.get(number);
      let reason = decisions.get(number) ?? null;
      const deps = new Set([
        ...(prior ? yield* decodeNumbers(prior.dependencies) : []),
        ...policy(item).parents,
        ...(pr.stack?.below ?? []),
      ]);
      if (pr.baseBranch !== pr.defaultBranch) {
        const covered = below.get(number);
        if (covered) for (const n of covered) deps.add(n);
        else if (!prior) reason ??= stale;
      }
      const row: Row = {
        thread,
        message,
        number,
        project,
        origin,
        digest,
        target: pr.defaultBranch,
        base: prior?.base ?? pr.baseBranch,
        head: pr.headSha,
        opened: pr.createdAt,
        dependencies: yield* encode([...deps]),
        model: prior?.model ?? (pending.includes(item) ? model : null),
        checked: h.checked,
        state: reason ? "refused" : "bound",
        reason,
        updated: now,
      };
      if (reason) results.set(item, refused(reason));
      bound.set(number, row);
    }
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const [number, row] of bound) {
          if (!old.has(number)) {
            if (
              free &&
              !rows.length &&
              number === bound.keys().next().value &&
              (yield* sql`SELECT 1 FROM initiative_merge_instructions WHERE thread=${thread} AND message=${message}`)
                .length
            )
              return yield* Effect.fail(unsure);
            yield* sql`INSERT INTO initiative_merge_instructions ${sql.insert({ ...row })}`;
          } else if (row.reason) yield* invalidate(number, row.reason);
          else if (
            !(yield* sql`UPDATE initiative_merge_instructions SET checked=${row.checked},model=${row.model},dependencies=${row.dependencies} WHERE thread=${thread} AND message=${message} AND number=${number} AND state='bound' AND checked=${old.get(number)!.checked} RETURNING number`)
              .length
          )
            return yield* Effect.fail(unsure);
        }
      }),
    );
    const runOne = Effect.fn("InitiativeMergeService.runOne")(function* (
      item: Target,
      row: Row,
      hasParents: boolean,
    ) {
      const { number } = item;
      const pr = hasParents ? yield* read(number) : accepted.get(number)!;
      if (!same(pr, row)) {
        yield* invalidate(number, stale);
        return refused(stale);
      }
      if (pr.baseBranch !== row.target)
        return {
          status: "skipped",
          reason: "GitHub hasn't retargeted the base branch yet.",
        } as const;
      if (pr.state !== "open") return refused("The pull request is " + pr.state + ".");
      if (pr.stack?.below.length) return refused("A lower stack layer is still open.");
      const { checks } = pr;
      const decision = decideMerge(h, item, pr, answer);
      if (decision && decision !== "judge") return refused(decision);
      const reason = policy(item).reason ?? pr.blocker;
      if (reason) return refused(reason);
      if (checks !== "none" && checks !== "passing")
        return { ...refused("Checks are " + checks + "."), checks };
      const action = {
        ...ref(number),
        action: "merge" as const,
        expectedHeadSha: row.head,
        ...(pr.stack
          ? { stackNumber: pr.stack.number, expectedStackHeads: [{ number, headSha: row.head }] }
          : {}),
      };
      const caller = { kind: "thread" as const, threadId: thread };
      const check = yield* prs.checkAction(action, caller, "origin").pipe(Effect.result);
      if (Result.isFailure(check))
        return refused(
          check.failure._tag === "PullRequestOperationError"
            ? check.failure.detail
            : "The host cannot verify a pinned merge. Review it in the app.",
        );
      let claimed = false;
      let refusal: "changed" | "declined" | undefined;
      let stopped = false;
      const beforeSend = Effect.fn("InitiativeMergeService.beforeSend")(
        function* (last: Read) {
          if (!same(last, row) || last.baseBranch !== row.target) {
            refusal = "changed";
            return false;
          }
          if (
            last.state !== "open" ||
            last.blocker ||
            last.stack?.number !== pr.stack?.number ||
            last.stack?.below.length ||
            last.checks !== checks
          )
            return false;
          // These ask Git and the stored secrets, so they can't wait for the claim's transaction.
          return (
            (yield* identify(thread)).origin === origin &&
            (!row.model || (yield* encode(yield* selection)) === row.model)
          );
        },
        Effect.orElseSucceed(() => false),
        Effect.tap((isReady) =>
          Effect.sync(() => {
            stopped = !isReady;
          }),
        ),
      );
      // Runs in the transaction of the last comparison, so nothing can come between.
      const claim = Effect.gen(function* () {
        const when = yield* Clock.currentTimeMillis;
        if (when < h.time || when - h.time > 86400000 || !h.runId) return false;
        // Messages are immutable events. A new user event can edit or withdraw this grant.
        const [current] = yield* sql<{
          status: string;
        }>`SELECT status FROM orchestration_v2_projection_runs
                WHERE thread_id=${thread} AND run_id=${h.runId}
                AND EXISTS (SELECT 1 FROM orchestration_events WHERE sequence=${h.original})
                AND NOT EXISTS (SELECT 1 FROM orchestration_events WHERE aggregate_kind='thread'
                  AND stream_id=${thread} AND event_type='message.updated' AND sequence>${h.sequence}
                  AND application_event_version=2 AND json_extract(payload_json,'$.role')='user')`;
        if (!eligibleRun(current?.status)) return false;
        const active = yield* ownerOf(thread);
        if (active?.project !== project || active.cwd !== cwd) return false;
        const { reason, parents } = (yield* blockers(thread))(item);
        if (reason || !Equal.equals(parents, policy(item).parents)) return false;
        const won =
          yield* sql`UPDATE OR IGNORE initiative_merge_instructions SET state='claimed',updated=${when} WHERE thread=${thread} AND message=${message} AND number=${number} AND state='bound' AND checked=${h.checked} AND head=${row.head} RETURNING number`;
        return won.length === 1;
      }).pipe(
        Effect.orElseSucceed(() => false),
        Effect.tap((won) =>
          Effect.sync(() => {
            claimed = won;
            stopped = !won;
          }),
        ),
      );
      const sent = yield* prs
        .runAction(action, caller, {
          expectedBaseBranch: row.target,
          beforeSend,
          claim,
          onRefusal: (reason) => {
            refusal = reason;
          },
        })
        .pipe(Effect.result);
      if (refusal === "changed") {
        yield* invalidate(number, stale);
        return refused(stale);
      }
      if (claimed && refusal === "declined") {
        yield* sql`UPDATE initiative_merge_instructions SET state='declined' WHERE thread=${thread} AND message=${message} AND number=${number} AND state='claimed'`;
        return refused(
          "GitHub declined this merge. Review the branch rules before sending a new instruction.",
        );
      }
      if (!claimed) {
        const latest = yield* read(number).pipe(Effect.orElseSucceed(() => null));
        if (latest && !same(latest, row)) {
          yield* invalidate(number, stale);
          return refused(stale);
        }
        if (latest?.blocker) return refused(latest.blocker);
        if (latest && latest.checks !== "none" && latest.checks !== "passing")
          return { ...refused("Checks are " + latest.checks + "."), checks: latest.checks };
        if (!stopped && Result.isFailure(sent) && sent.failure._tag === "PullRequestOperationError")
          return refused(sent.failure.detail);
        return refused(
          "Couldn't verify the instruction and pull request before sending. Check both again.",
        );
      }
      if (Result.isFailure(sent)) return unknown;
      const final = yield* read(number).pipe(Effect.orElseSucceed(() => null));
      if (
        !final ||
        final.state !== "merged" ||
        final.headSha !== row.head ||
        final.baseBranch !== row.target
      )
        return unknown;
      const saved =
        yield* sql`UPDATE initiative_merge_instructions SET state='merged' WHERE thread=${thread} AND message=${message} AND number=${number} AND state='claimed'`.pipe(
          Effect.result,
        );
      return Result.isFailure(saved)
        ? unknown
        : {
            status: "merged" as const,
            checks,
            reason:
              checks === "none"
                ? "Merged. No checks were reported."
                : "Merged with passing checks.",
          };
    });
    const todo = new Map([...bound].filter(([, r]) => r.state === "bound"));
    while (todo.size) {
      let progress = false;
      for (const [number, row] of todo) {
        const deps = yield* decodeNumbers(row.dependencies);
        if (deps.some((d) => todo.has(d))) continue;
        const item = targets.get(number)!;
        for (const d of deps) {
          const parent = targets.get(d);
          const outcome = parent && results.get(parent);
          if (outcome?.status === "merged") continue;
          if (
            !unsettled.has(d) &&
            (!parent || outcome?.status === "already-used" || accepted.get(d)?.state === "merged")
          ) {
            const state = yield* read(d).pipe(Effect.orElseSucceed(() => null));
            if (
              state?.state === "merged" &&
              state.baseBranch === row.target &&
              (!old.has(d) || state.headSha === old.get(d)?.head)
            )
              continue;
          }
          results.set(item, {
            status: "skipped",
            reason: "Waiting for #" + d + ". " + (outcome?.reason ?? "Merge not verified."),
          });
          break;
        }
        if (!results.has(item))
          results.set(
            item,
            yield* runOne(item, row, deps.length > 0).pipe(
              Effect.orElseSucceed(() =>
                refused("Could not verify the pull request. Review it in the app."),
              ),
            ),
          );
        todo.delete(number);
        progress = true;
        break;
      }
      if (!progress) {
        for (const n of todo.keys()) results.set(targets.get(n)!, refused("Dependency cycle."));
        break;
      }
    }
  });
  return InitiativeMergeService.of({
    merge: Effect.fn("InitiativeMergeService.merge")(function* (caller, input) {
      const { messageId, pullRequests } = input;
      const unique = [
        ...new Map(
          pullRequests.map((p) => [
            [
              p.host,
              p.repository.toLowerCase(),
              p.number,
              p.expectedHeadSha,
              p.expectedBaseBranch,
            ].join("\0"),
            p,
          ]),
        ).values(),
      ];
      const results = new Map<Target, Outcome>();
      const result = yield* Effect.gen(function* () {
        if (caller.kind !== "thread") return yield* Effect.fail(coordinator);
        if (!messageId || pullRequests.length < 1 || pullRequests.length > 50)
          return yield* Effect.fail("Cite one message and 1 to 50 pull requests.");
        const owner = yield* identify(caller.threadId);
        yield* lock.withLock(
          owner.origin,
          batch(caller.threadId, owner, messageId, unique, results),
        );
      }).pipe(Effect.result);
      const reason =
        Result.isFailure(result) && typeof result.failure === "string"
          ? result.failure
          : "Could not verify the instruction. Check the app and try again.";
      return {
        messageId,
        results: unique.map((item) => ({ ...item, ...(results.get(item) ?? refused(reason)) })),
      };
    }),
  });
});
export const layer = Layer.effect(
  InitiativeMergeService,
  Effect.gen(function* () {
    return yield* make(
      yield* PullRequestService.PullRequestService,
      yield* TextGeneration.TextGeneration,
    );
  }),
);
