import {
  finishPreview,
  interviewSections,
  type InterviewStep,
  nextUnanswered,
  questionPositions,
} from "@t3tools/client-runtime/initiative-interview";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type InitiativeInterview,
  type InitiativeRunDecision,
  type InitiativeRunDecisionId,
  isFinishing,
} from "@t3tools/contracts/initiativeRun";
import { Link } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  useInitiativeInterview,
  useInitiativeRunsSupported,
  useInitiativeRunStatus,
} from "~/state/initiativeRuns";
import { useInitiative } from "~/state/initiatives";
import { textDirection } from "~/textDirection";
import { PageEmptyState } from "../../PageEmptyState";
import { Button } from "../../ui/button";
import { SidebarInset } from "../../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../../WorkspacePageHeader";
import { ExplanationBeside } from "../ExplanationBeside";
import { NotLoaded, UpdatesStopped } from "../PanelMessage";
import { RUN_END_REASONS } from "../runEndReasons";
import { useDisconnected } from "../useDisconnected";
import { type ExplanationSearch, useExplanationInAddress } from "../useExplanationInAddress";
import { DecisionCard, decisionExplainedBy, useHasUnsavedAnswer } from "./DecisionCard";
import { Fact, UserText } from "./DecisionOutcome";
import { useHasPendingSave, useNewestInterview } from "./decisionSaves";
import { FinishDialog } from "./FinishDialog";
import { AnswerSummary, InterviewStepNav } from "./InterviewSteps";
import { PermissionList } from "./PermissionList";
import { ReworkList } from "./ReworkList";
import { RunPullRequests } from "./RunPullRequests";
import { type InterviewActions, useInterviewActions } from "./useInterviewActions";
import { type InterviewStepping, useInterviewStep } from "./useInterviewStep";
import { useRepeatedClicks } from "./useRepeatedClicks";
import { useSteadyCards } from "./useSteadyCards";

/** Where the user goes through what the agents decided while an initiative ran on its own. */
export function InterviewPage({
  threadRef,
  search,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly search: ExplanationSearch;
}) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const supported = useInitiativeRunsSupported(environmentId);
  const name = useInitiative(threadRef)?.name ?? null;
  const query = useInitiativeInterview(threadRef);
  const disconnected = useDisconnected(environmentId);
  const explanation = useExplanationInAddress(threadRef, search, {
    isHere: (found) =>
      query.data === null
        ? null
        : decisionExplainedBy(found, threadRef, query.data.decisions) !== null,
  });
  const isAbsent = supported === false || (query.isSuccess && query.data === null);
  return (
    <SidebarInset
      {...workspaceAreaProps("initiative-interview", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Initiatives breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem>
              <Link to="/initiatives" className="hover:text-foreground">
                <T>Initiatives</T>
              </Link>
            </WorkspaceBreadcrumbItem>
            {name === null ? null : (
              <>
                <WorkspaceBreadcrumbSeparator />
                <WorkspaceBreadcrumbItem>
                  <Link
                    to="/initiatives/$environmentId/$initiativeId"
                    params={{ environmentId, initiativeId: threadId }}
                    className="truncate hover:text-foreground"
                    dir={textDirection(name)}
                  >
                    {name}
                  </Link>
                </WorkspaceBreadcrumbItem>
              </>
            )}
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">
                <T context="noun, the page where the user reviews what agents decided">Interview</T>
              </h1>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        {query.data !== null ? (
          <ExplanationBeside place={explanation}>
            <Interview
              // Another run starts with its own answers.
              key={query.data.run.id}
              threadRef={threadRef}
              interview={query.data}
              linkedExplanation={search.explain ?? null}
              notice={<UpdatesStopped query={query} />}
            />
          </ExplanationBeside>
        ) : isAbsent ? (
          <div className="flex min-h-0 flex-1 items-center p-6">
            <PageEmptyState
              icon={<MessagesSquareIcon />}
              title={<T>There is no interview here</T>}
              description={
                <T>This initiative hasn't run on its own, or its server doesn't support that.</T>
              }
            >
              <Button size="sm" render={<Link to="/initiatives" />}>
                <T>Open initiatives</T>
              </Button>
            </PageEmptyState>
          </div>
        ) : disconnected !== null ? (
          <div className="flex min-h-0 flex-1 items-center p-6">
            <PageEmptyState
              icon={<MessagesSquareIcon />}
              title={<T>This environment isn't connected.</T>}
              description={disconnected.reason}
            >
              <Button size="sm" render={<Link to="/settings/connections" />}>
                <T>Open Environments</T>
              </Button>
            </PageEmptyState>
          </div>
        ) : (
          <NotLoaded query={query} />
        )}
      </div>
    </SidebarInset>
  );
}

function Interview({
  threadRef,
  interview: listed,
  linkedExplanation,
  notice,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly interview: InitiativeInterview;
  /** The one in the address. Read only when this mounts. */
  readonly linkedExplanation: ThreadId | null;
  readonly notice: ReactNode;
}) {
  const gt = useGT();
  const [finishedOver, setFinishedOver] = useState<InitiativeInterview | null>(null);
  const newest = useNewestInterview(listed);
  // The server has accepted it, though what it lists doesn't say so yet.
  const interview = finishedOver === listed ? asFinishing(newest) : newest;
  const contentRef = useRef<HTMLDivElement>(null);
  const { run, pullRequests, approvedTasks } = interview;
  const actions = useInterviewActions(threadRef, run.id);
  const sections = interviewSections(interview);
  const { canAnswer, onlyWaits } = finishPreview(interview);
  const isTotalOpen = useIsTotalOpen(threadRef, interview);
  const places = questionPositions(interview, isTotalOpen);
  const answering = canAnswer && actions.canAnswer ? actions : null;
  const stepping = useInterviewStep({
    threadRef,
    interview,
    contentRef,
    actions: answering,
    linkedExplanation,
  });
  const { step } = stepping;
  useSteadyCards(contentRef, stepping.onCardsShown);
  const ignoreRepeated = useRepeatedClicks(step ?? "all", contentRef);
  /** Whether a part of the page is hidden, which shows only at `at` when it goes step by step. */
  const isHiddenAt = (at: InterviewStep) => step !== null && step !== at;
  const isHiddenQuestion = (id: InitiativeRunDecisionId) => places.has(id) && isHiddenAt(id);
  const hidesAll = (decisions: ReadonlyArray<InitiativeRunDecision>) =>
    decisions.every(({ id }) => isHiddenQuestion(id));
  const cards = (decisions: ReadonlyArray<InitiativeRunDecision>, by: InterviewActions | null) => (
    <ul className="flex flex-col gap-3">
      {decisions.map((decision) => (
        <DecisionCard
          key={decision.id}
          threadRef={threadRef}
          decision={decision}
          place={places.get(decision.id)}
          pullRequests={pullRequests}
          actions={by}
          hidden={isHiddenQuestion(decision.id)}
        />
      ))}
    </ul>
  );
  const hasPullRequests = pullRequests.some(({ state }) => state !== "before");
  return (
    <div className="contents" onClickCapture={ignoreRepeated}>
      {step === null ? null : <InterviewStepNav interview={interview} stepping={stepping} />}
      <div
        ref={contentRef}
        tabIndex={-1}
        // Has the focus itself on these two.
        {...(step === "overview"
          ? { role: "region", "aria-label": gt`Overview of the interview` }
          : step === "summary"
            ? { role: "region", "aria-label": gt`Summary of the interview` }
            : {})}
        onFocus={({ target }) => stepping.onFocus(target)}
        className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto overscroll-y-contain outline-none"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 p-4 sm:p-6">
          <div className="flex flex-col gap-3 text-sm empty:hidden">
            {notice}
            {isHiddenAt("overview") && isHiddenAt("summary") ? null : (
              <>
                <Fact label={<T>Goal</T>}>
                  <UserText>{run.goal}</UserText>
                </Fact>
                <Standing threadRef={threadRef} interview={interview} actions={actions} />
              </>
            )}
          </div>
          {step === "summary" ? (
            <Section title={<T>Your answers</T>}>
              <AnswerSummary interview={interview} places={places} stepping={stepping} />
            </Section>
          ) : null}
          {sections.problems.length === 0 ? null : (
            <Section title={<T>Problems</T>} hidden={isHiddenAt("overview")}>
              {cards(sections.problems, null)}
            </Section>
          )}
          {sections.fundamental.length === 0 ? null : (
            <Section
              title={<T>Questions that stopped the run</T>}
              hidden={hidesAll(sections.fundamental)}
            >
              {cards(sections.fundamental, stepping.actions)}
            </Section>
          )}
          {sections.waiting.length === 0 ? null : (
            <Section title={<T>Answers that wait for rework</T>} hidden={isHiddenAt("overview")}>
              <ReworkList
                threadRef={threadRef}
                interview={interview}
                waiting={sections.waiting}
                actions={
                  run.state !== "closed" && !isFinishing(run) && actions.canAnswer ? actions : null
                }
              />
            </Section>
          )}
          {approvedTasks.length === 0 ? null : (
            <Section title={<T>Tasks T3 approved for you</T>} hidden={isHiddenAt("overview")}>
              <ul className="divide-y divide-border/60 rounded-lg border border-border text-sm">
                {approvedTasks.map(({ taskId, title, reason }) => (
                  <li key={taskId} className="flex flex-col gap-0.5 px-3 py-2">
                    <p className="font-medium wrap-anywhere" dir={textDirection(title)}>
                      {title}
                    </p>
                    {reason === null ? null : <UserText>{reason}</UserText>}
                  </li>
                ))}
              </ul>
            </Section>
          )}
          {sections.needed.length === 0 ? null : (
            <Section title={<T>Decisions</T>} hidden={hidesAll(sections.needed)}>
              {cards(sections.needed, stepping.actions)}
            </Section>
          )}
          {sections.optional.length === 0 ? null : (
            <Section title={<T>Optional decisions</T>} hidden={isHiddenAt("summary")}>
              <p className="text-sm text-muted-foreground">
                <T>These can still be changed later at little cost, so they need no answer.</T>
              </p>
              {cards(sections.optional, stepping.actions)}
            </Section>
          )}
          {sections.permissions.length === 0 ? null : (
            <Section title={<T>Actions awaiting permission</T>} hidden={isHiddenAt("summary")}>
              <PermissionList
                threadRef={threadRef}
                permissions={sections.permissions}
                pullRequests={pullRequests}
                actions={answering}
              />
            </Section>
          )}
          {sections.leftForYou.length === 0 ? null : (
            <Section title={<T>Left for you</T>} hidden={isHiddenAt("summary")}>
              {cards(sections.leftForYou, null)}
            </Section>
          )}
          {hasPullRequests ? (
            <Section title={<T>Pull requests of this run</T>} hidden={isHiddenAt("summary")}>
              <RunPullRequests interview={interview} actions={actions} />
            </Section>
          ) : null}
          {sections.settled.length === 0 ? null : (
            <Section title={<T>Already settled</T>} hidden={isHiddenAt("summary")}>
              {cards(sections.settled, null)}
            </Section>
          )}
        </div>
      </div>
      {answering === null || onlyWaits ? null : (
        <FinishBar
          interview={interview}
          isTotalOpen={isTotalOpen}
          isBehind={interview !== listed}
          actions={answering}
          stepping={stepping}
          onFinished={() => {
            setFinishedOver(listed);
            contentRef.current?.focus({ preventScroll: true });
          }}
        />
      )}
    </div>
  );
}

const asFinishing = (interview: InitiativeInterview): InitiativeInterview => ({
  ...interview,
  run: { ...interview.run, finish: { state: "checking", reason: null } },
});

/** Whether an agent at work can still add a question. */
function useIsTotalOpen(threadRef: ScopedThreadRef, { run }: InitiativeInterview) {
  const working = useInitiativeRunStatus(threadRef)?.workersWorking ?? 0;
  return working > 0 || run.review?.state === "running";
}

function Section({
  title,
  hidden = false,
  children,
}: {
  readonly title: ReactNode;
  readonly hidden?: boolean;
  readonly children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section hidden={hidden} aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-sm font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

/** What is going on with the run, and what the user should know before answering. */
function Standing({
  threadRef,
  interview,
  actions,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly interview: InitiativeInterview;
  readonly actions: InterviewActions;
}) {
  const gt = useGT();
  const m = useMessages();
  const { run, pullRequests, answersUnsent } = interview;
  const hasPullRequests = pullRequests.some(({ state }) => state !== "before");
  const { onlyWaits, canAnswer } = finishPreview(interview);
  const working = useInitiativeRunStatus(threadRef)?.workersWorking ?? 0;
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const review = run.review?.state ?? null;
  const reopen = async () => {
    setIsBusy(true);
    setError(await actions.reopen());
    setIsBusy(false);
  };
  return (
    <div className="flex flex-col items-start gap-2 text-muted-foreground">
      {run.ended === null ? null : (
        <>
          {run.ended.reason === null ? null : <p>{m(RUN_END_REASONS[run.ended.reason])}</p>}
          {run.ended.detail === null || run.ended.detail === "" ? null : (
            <UserText>{run.ended.detail}</UserText>
          )}
        </>
      )}
      {run.finish?.state === "given-back" ? (
        <div className="text-warning-foreground" role="status">
          <p>
            <T>T3 opened this interview again after you finished it. Your answers are kept.</T>
          </p>
          {run.finish.reason === null ? null : <UserText>{run.finish.reason}</UserText>}
        </div>
      ) : null}
      {run.state === "first-questions" || run.state === "running" ? (
        <p>
          <T>This run is still going. You can answer here once it has ended.</T>
        </p>
      ) : run.state === "closed" ? (
        <>
          <p>
            <T>You closed this interview. Its pull requests stay as they are.</T>
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={isBusy || !actions.canAnswer}
            onClick={() => void reopen()}
          >
            <T>Reopen to answer</T>
          </Button>
        </>
      ) : run.state === "finished" || isFinishing(run) ? (
        <>
          <p>
            <T>You finished this interview.</T>
          </p>
          {isFinishing(run) ? (
            <p role="status">
              <T>
                T3 is checking for new work before it settles your answers. If it finds any, this
                interview opens again.
              </T>
            </p>
          ) : null}
        </>
      ) : onlyWaits ? (
        <p>
          <T>
            You finished the interview, and the answers below still wait for rework. Approve the
            proposed tasks, or keep what the agent chose after all.
          </T>
        </p>
      ) : (
        <>
          <p>
            <T>
              The agents decided this without you. Their draft pull requests stay drafts until you
              finish. Changing an answer starts no work.
            </T>
          </p>
          {hasPullRequests && (review === "failed" || review === "skipped") ? (
            <p className="text-warning-foreground">
              <T>No independent check of the pull requests was done.</T>
            </p>
          ) : review === "running" ? (
            <p>
              <T>The pull requests are still being checked. You can finish once that is done.</T>
            </p>
          ) : null}
        </>
      )}
      {canAnswer && !onlyWaits && working > 0 ? (
        <p role="status">
          {gt`${plural(
            { count: working },
            {
              one: part`${{ count: working }} worker is still working. You can finish once it is done.`,
              other: part`${{ count: working }} workers are still working. You can finish once they are done.`,
            },
          )}`}
        </p>
      ) : null}
      {answersUnsent === true ? (
        <p role="status">
          <T>The coordinator hasn't been told about your changes yet. It is told once it can be.</T>
        </p>
      ) : null}
      {error === null ? null : (
        <p className="text-destructive" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function FinishBar({
  interview,
  isTotalOpen,
  isBehind,
  actions,
  stepping,
  onFinished,
}: {
  readonly interview: InitiativeInterview;
  readonly isTotalOpen: boolean;
  /** The server's list, which finishing goes by, doesn't have the last answer yet. */
  readonly isBehind: boolean;
  readonly actions: InterviewActions;
  readonly stepping: InterviewStepping;
  readonly onFinished: () => void;
}) {
  const gt = useGT();
  const [isOpen, setIsOpen] = useState(false);
  const { required, unanswered, unpicked, toAnswer } = finishPreview(interview);
  const blocker =
    isBehind || unanswered.length + unpicked.length > 0 ? null : (interview.finishBlocker ?? null);
  const hasDraft = useHasUnsavedAnswer(toAnswer);
  const isSaving = useHasPendingSave(interview);
  const [keeping, setKeeping] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isKeeping = keeping === interview.fingerprint;
  const keepAll = async () => {
    setKeeping(interview.fingerprint);
    setError(null);
    const failure = await actions.keepAll(interview.fingerprint);
    // A successful reply can arrive before the answers reach this page.
    if (failure !== null) {
      setKeeping(null);
      setError(failure);
    }
  };
  const { step, steps, go } = stepping;
  const at = step === null ? -1 : steps.indexOf(step);
  const previous = at < 0 ? undefined : steps[at - 1];
  const following = at < 0 ? undefined : steps[at + 1];
  const goToOpen = () => {
    const next = nextUnanswered(interview, stepping.lastSeen());
    if (next !== null) stepping.goToDecision(next.id);
  };
  const openQuestion =
    unanswered.length + unpicked.length === 0
      ? null
      : nextUnanswered(interview, step === "overview" || step === "summary" ? null : step);
  // It is on screen already, or Next leads there as well.
  const isNear =
    step !== null &&
    openQuestion !== null &&
    (openQuestion.id === step || openQuestion.id === following);
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t border-border px-4 py-3 text-sm">
      <p role="status" className="flex-1">
        {required === 0 ? (
          <T>Nothing needs your answer.</T>
        ) : isTotalOpen ? (
          gt`${{ answered: required - unanswered.length }} of about ${{ count: required }} answered`
        ) : (
          gt`${plural(
            { count: required },
            {
              one: part`${{ answered: required - unanswered.length }} of ${{ count: required }} decision answered`,
              other: part`${{ answered: required - unanswered.length }} of ${{ count: required }} decisions answered`,
            },
          )}`
        )}
        {following === undefined && blocker !== null ? (
          <span className="block max-h-24 overflow-y-auto text-warning-foreground wrap-anywhere">
            {blocker}
          </span>
        ) : null}
      </p>
      {error === null ? null : (
        <p role="alert" className="basis-full text-destructive">
          {error}
        </p>
      )}
      {actions.canKeepAll && (interview.keepAllCount ?? 0) > 0 ? (
        <Button
          variant="outline"
          title={gt`Keep all unanswered reversible choices`}
          disabled={isBehind || hasDraft || isSaving || isKeeping}
          onClick={() => void keepAll()}
        >
          <T context="verb, accepts what an agent decided">Keep all</T>
        </Button>
      ) : null}
      {openQuestion === null || isNear ? null : (
        <Button variant={step === null ? "outline" : "ghost"} onClick={goToOpen}>
          {unanswered.length === 0 ? (
            <T>Pick what to hold</T>
          ) : step === null ? (
            <T>Next without an answer</T>
          ) : (
            <T>Skip to unanswered</T>
          )}
        </Button>
      )}
      {previous === undefined ? null : (
        <Button variant="outline" onClick={() => go(previous)}>
          <T context="verb, to the previous question">Back</T>
        </Button>
      )}
      {following === undefined ? (
        <Button
          disabled={
            unanswered.length + unpicked.length > 0 || isBehind || isKeeping || !actions.canFinish
          }
          onClick={() => setIsOpen(true)}
        >
          <T context="verb, ends the interview">Finish…</T>
        </Button>
      ) : (
        <Button variant="outline" onClick={() => go(following)}>
          <T context="verb, to the next question">Next</T>
        </Button>
      )}
      <FinishDialog
        blocker={blocker}
        interview={interview}
        actions={actions}
        open={isOpen}
        onClose={() => setIsOpen(false)}
        onFinished={() => {
          setIsOpen(false);
          onFinished();
        }}
      />
    </div>
  );
}
