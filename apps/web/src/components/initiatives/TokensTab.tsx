import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeUsage,
  InitiativeUsageAmount,
  InitiativeWorkKind,
} from "@t3tools/contracts/initiativeUsage";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { Link } from "@tanstack/react-router";
import { msg, type Msg, part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { RelativeTime } from "../RelativeTime";
import { Button, InlineButton } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { RefreshIcon } from "../ui/refresh-icon";
import { NotLoaded, PanelMessage, UpdatesStopped } from "./PanelMessage";
import { ShowMoreButton } from "./ShowMoreButton";

const THREADS_PAGE = 10;

const KIND_LABELS: Record<InitiativeWorkKind, string | Msg> = {
  planning: msg({ context: "a kind of work an agent does" })`Planning`,
  implementation: msg({ context: "a kind of work an agent does" })`Implementation`,
  review: msg({ context: "a kind of work an agent does" })`Review`,
  fixing: msg({ context: "a kind of work an agent does" })`Fixing`,
  testing: msg({ context: "a kind of work an agent does" })`Testing`,
  research: msg({ context: "a kind of work an agent does" })`Research`,
  other: msg({ context: "a kind of work an agent does" })`Other`,
  coordination: msg({ context: "a kind of work an agent does" })`Coordination`,
  unattributed: msg("Unattributed"),
  mixed: msg({ context: "a kind of work an agent does" })`Mixed`,
};

const COORDINATOR_LABEL = msg("The initiative's own chat");

const KIND_NOTES: Partial<Record<InitiativeWorkKind, string | Msg>> = {
  coordination: COORDINATOR_LABEL,
  mixed: msg("Several phases recorded for the same run"),
  unattributed: msg("No phase or specific assignment recorded"),
};

const tokensOf = (amount: InitiativeUsageAmount) =>
  amount.newInputTokens +
  amount.cachedInputTokens +
  amount.unsplitInputTokens +
  amount.outputTokens;

const isUnpriced = (amount: InitiativeUsageAmount) =>
  amount.unpricedTokens > 0 && amount.unpricedTokens === tokensOf(amount);

interface Row {
  readonly key: string;
  readonly label: ReactNode;
  readonly notes?: ReadonlyArray<ReactNode>;
  readonly total: InitiativeUsageAmount;
}

/** What the initiative used so far, by kind of work, by task and worker, and by model. */
export function TokensTab({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const [showTime, setShowTime] = useState(false);
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const query = useEnvironmentQuery(
    serverEnvironment.initiativeUsage({
      environmentId,
      input: { initiativeId: threadId, splitUnattributed: true },
    }),
    m,
  );
  if (query.data === null) return <NotLoaded query={query} />;
  const { notCounted } = query.data;
  if (
    tokensOf(query.data.total) === 0 &&
    notCounted.silentTurns + notCounted.partialTurns + notCounted.runningTurns === 0
  ) {
    return (
      <PanelMessage>
        <T>No tokens used yet.</T>
      </PanelMessage>
    );
  }
  return (
    <div className="scrollbar-gutter-both flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-3">
      {query.data.supportsTime ? (
        <ToggleGroup
          aria-label={gt`Measure`}
          value={[showTime ? "time" : "cost"]}
          onValueChange={([value]) => {
            if (value) setShowTime(value === "time");
          }}
        >
          <Toggle value="cost">
            <T>Cost</T>
          </Toggle>
          <Toggle value="time">
            <T>Time</T>
          </Toggle>
        </ToggleGroup>
      ) : null}
      {showTime && query.data.supportsTime ? (
        <TimeView threadRef={threadRef} />
      ) : (
        <>
          <Total usage={query.data} query={query} />
          <UpdatesStopped query={query} />
          <Breakdown usage={query.data} threadRef={threadRef} />
          <NotCounted usage={query.data} />
        </>
      )}
    </div>
  );
}

function TimeView({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.initiativeUsage({
      environmentId: threadRef.environmentId,
      input: { initiativeId: threadRef.threadId, time: true, splitUnattributed: true },
    }),
    m,
  );
  if (query.data === null) return <NotLoaded query={query} />;
  const time = query.data.total.time;
  if (!time)
    return (
      <PanelMessage>
        <T>Time unavailable</T>
      </PanelMessage>
    );
  return (
    <>
      <div className="flex flex-col gap-1">
        <div className="flex items-start gap-2">
          <p className="min-w-0 flex-1 text-base font-medium tabular-nums">
            <T>Combined agent time</T> {time.agentMs === 0 ? "0" : formatDuration(time.agentMs, m)}
          </p>
          <Button size="xs" variant="outline" disabled={query.isPending} onClick={query.refresh}>
            <RefreshIcon refreshing={query.isPending} />
            <T>Refresh</T>
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          <T>
            Active time includes tools. Waiting covers recorded run queues and blocking questions or
            approvals. Elapsed time counts overlapping work and waits once.
          </T>
        </p>
        {time.unknownTurns > 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Unknown time is excluded. Counts show turns with missing times, including unfinished
              turns and queues from before the last server restart.
            </T>
          </p>
        ) : null}
      </div>
      <UpdatesStopped query={query} />
      <Breakdown usage={query.data} threadRef={threadRef} />
    </>
  );
}

function Total({
  usage: { total, pricesFrom },
  query: { dataUpdatedAt, isPending, refresh },
}: {
  readonly usage: InitiativeUsage;
  readonly query: {
    readonly dataUpdatedAt: number;
    readonly isPending: boolean;
    readonly refresh: () => void;
  };
}) {
  const locale = useLocale();
  const tokens = formatTokens(tokensOf(total), locale);
  const unpriced = formatTokens(total.unpricedTokens, locale);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-start gap-2">
        <p className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 text-base font-medium tabular-nums">
          <span>
            <T>
              <Var>{tokens}</Var> tokens
            </T>
          </span>
          {pricesFrom === null || isUnpriced(total) ? null : (
            <span className="text-sm font-normal text-muted-foreground">
              <T>
                about <Var>{formatUsd(total.costUsd, locale)}</Var>
              </T>
            </span>
          )}
        </p>
        <Button size="xs" variant="outline" disabled={isPending} onClick={refresh}>
          <RefreshIcon refreshing={isPending} />
          <T>Refresh</T>
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {pricesFrom === null ? (
          <T>The price list could not be loaded, so there is no cost estimate.</T>
        ) : isUnpriced(total) ? (
          <T>No price is known for these tokens, so there is no cost estimate.</T>
        ) : (
          <T>
            The cost is an estimate at API prices, not a bill. A subscription is charged
            differently.
          </T>
        )}
        {pricesFrom !== null && total.unpricedTokens > 0 && !isUnpriced(total) ? (
          <>
            {" "}
            <T>
              It leaves out <Var>{unpriced}</Var> tokens whose price is unknown.
            </T>
          </>
        ) : null}
      </p>
      <p className="text-xs text-muted-foreground">
        <T>
          Updated{" "}
          <Var>
            <RelativeTime timestamp={new Date(dataUpdatedAt).toISOString()} />
          </Var>
        </T>
      </p>
    </div>
  );
}

function Breakdown({
  usage,
  threadRef: { environmentId, threadId: coordinatorId },
}: {
  readonly usage: InitiativeUsage;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [shown, setShown] = useState(THREADS_PAGE);
  const { kinds, models, threads, otherThreads, total } = usage;
  const columns = {
    time: total.time !== undefined,
    unknown: (total.time?.unknownTurns ?? 0) > 0,
    hasUnsplit: total.unsplitInputTokens > 0,
    hasCost: usage.pricesFrom !== null,
  };
  const rows = threads.map(({ threadId, title, deleted, tasks, helperTokens, ...row }): Row => ({
    key: threadId,
    total: row.total,
    label:
      threadId === coordinatorId ? (
        m(COORDINATOR_LABEL)
      ) : deleted ? (
        <T>Deleted worker</T>
      ) : (
        <InlineButton
          render={
            <Link
              to="/$environmentId/$threadId"
              params={buildThreadRouteParams(scopeThreadRef(environmentId, threadId))}
              dir={textDirection(title)}
            />
          }
        >
          {title}
        </InlineButton>
      ),
    notes: [
      ...tasks
        .filter((task) => deleted || task.title !== title)
        .map((task) => (
          <span key={task.id} dir={textDirection(task.title)}>
            {task.title}
          </span>
        )),
      ...(helperTokens === 0
        ? []
        : [
            threadId === coordinatorId
              ? gt`${{ tokens: formatTokens(helperTokens, locale) }} by helpers and side chats`
              : gt`${{ tokens: formatTokens(helperTokens, locale) }} by its helpers`,
          ]),
    ],
  }));
  const isLastPage = shown >= rows.length;
  return (
    <>
      <UsageTable
        title={gt`By kind of work`}
        columns={columns}
        total={total}
        rows={kinds.map(({ kind, ...row }) => {
          const note =
            kind === "mixed" && !usage.splitUnattributed
              ? msg("Turns with several kinds of work, or none named")
              : KIND_NOTES[kind];
          return {
            key: kind,
            label: m(KIND_LABELS[kind]),
            notes: note === undefined ? [] : [m(note)],
            ...row,
          };
        })}
      />
      <UsageTable
        workers
        title={gt`By task and worker`}
        columns={columns}
        rows={[
          ...rows.slice(0, shown),
          ...(isLastPage && otherThreads.count > 0
            ? [
                {
                  key: "others",
                  label: gt`${plural(
                    { count: otherThreads.count },
                    {
                      one: part`${{ count: otherThreads.count }} more worker`,
                      other: part`${{ count: otherThreads.count }} more workers`,
                    },
                  )}`,
                  total: otherThreads.total,
                },
              ]
            : []),
        ]}
      >
        <ShowMoreButton
          hidden={rows.length - shown}
          page={rows.length}
          onShow={() => setShown(rows.length)}
        />
      </UsageTable>
      <UsageTable
        title={gt`By model`}
        columns={columns}
        rows={models.map(({ model, ...row }) => ({
          key: model ?? "",
          label: model ?? <T>Model not reported</T>,
          ...row,
        }))}
      />
    </>
  );
}

function UsageTable({
  title,
  workers = false,
  children,
  columns: { hasUnsplit, hasCost, time, unknown },
  rows,
  total: sum,
}: {
  readonly title: string;
  readonly workers?: boolean;
  readonly children?: ReactNode;
  readonly columns: {
    readonly time: boolean;
    readonly unknown: boolean;
    readonly hasUnsplit: boolean;
    readonly hasCost: boolean;
  };
  readonly rows: ReadonlyArray<Row>;
  /** Shown in a last row. Every table adds up to the same, so one of them says it. */
  readonly total?: InitiativeUsageAmount;
}) {
  const locale = useLocale();
  const titleId = useId();
  const [expanded, setExpanded] = useState(true);
  const m = useMessages();
  const count = (tokens: number) => (tokens === 0 ? "0" : formatTokens(tokens, locale));
  const duration = (ms: number) => (ms === 0 ? "0" : formatDuration(ms, m));
  const cells = (total: InitiativeUsageAmount) =>
    total.time ? (
      <>
        {total.time.agentMs > 0 && total.time.activeMs + total.time.waitingMs === 0 ? (
          <td colSpan={2}>
            <T>Unknown</T>
          </td>
        ) : (
          <>
            <td>{duration(total.time.activeMs)}</td>
            <td>{duration(total.time.waitingMs)}</td>
          </>
        )}
        <td>{duration(total.time.elapsedMs)}</td>
        {unknown ? <td>{total.time.unknownTurns}</td> : null}
      </>
    ) : (
      <>
        <td>{count(total.newInputTokens)}</td>
        <td>{count(total.cachedInputTokens)}</td>
        {hasUnsplit ? <td>{count(total.unsplitInputTokens)}</td> : null}
        <td>{count(total.outputTokens)}</td>
        {hasCost ? (
          <td>{isUnpriced(total) ? <T>Unpriced</T> : formatUsd(total.costUsd, locale)}</td>
        ) : null}
      </>
    );
  if (rows.length === 0) return null;
  const table = expanded ? (
    <div
      className={
        workers
          ? "w-full overflow-x-auto [--inline-button-text-align:start] [--inline-button-white-space:normal]"
          : "w-full"
      }
    >
      <table
        aria-labelledby={titleId}
        className={workers ? "w-full text-xs" : "w-full table-fixed text-xs"}
      >
        <thead className="text-muted-foreground">
          <tr className="border-b border-border/60 *:py-1 *:pl-2 *:text-right *:align-bottom *:font-normal">
            <td className={workers ? "min-w-24" : undefined} />
            {time ? (
              <>
                <th scope="col" className="w-16 wrap-anywhere">
                  <T>Active</T>
                </th>
                <th scope="col" className="w-16 wrap-anywhere">
                  <T>Waiting</T>
                </th>
                <th scope="col" className="w-16 wrap-anywhere">
                  <T>Elapsed</T>
                </th>
                {unknown ? (
                  <th scope="col" className="w-16 wrap-anywhere">
                    <T>Unknown</T>
                  </th>
                ) : null}
              </>
            ) : (
              <>
                <th scope="col" className="w-14">
                  <T context="input tokens the provider had not cached">New input</T>
                </th>
                <th scope="col" className="w-15">
                  <T context="input tokens read from the provider's cache">Cached input</T>
                </th>
                {hasUnsplit ? (
                  <th scope="col" className="w-15">
                    <T context="input tokens not known to be new or cached">Input, not split</T>
                  </th>
                ) : null}
                <th scope="col" className="w-14">
                  <T context="tokens a model wrote">Output</T>
                </th>
                {hasCost ? (
                  <th scope="col" className="w-18">
                    <T>Estimated cost</T>
                  </th>
                ) : null}
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, label, notes = [], total }) => (
            <tr
              key={key}
              className="border-b border-border/40 tabular-nums *:py-1.5 *:pl-2 *:text-right *:align-top last:border-0"
            >
              <th scope="row" className="pl-0! text-left! font-normal wrap-anywhere">
                {label}
                {notes.map((note, index) => (
                  // oxlint-disable-next-line react/no-array-index-key -- the lines of one row have no other identity
                  <span key={index} className="block text-muted-foreground">
                    {note}
                  </span>
                ))}
              </th>
              {cells(total)}
            </tr>
          ))}
        </tbody>
        {sum === undefined ? null : (
          <tfoot>
            <tr className="border-t border-border/60 font-medium tabular-nums *:py-1.5 *:pl-2 *:text-right">
              <th scope="row" className="pl-0! text-left! font-medium">
                <T context="the sum of the rows above">Total</T>
              </th>
              {cells(sum)}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  ) : null;
  return (
    <section className="flex w-full flex-col items-start gap-1">
      <h3 id={titleId} className="w-full text-sm font-medium">
        {workers ? (
          <CollapsibleSectionHeader
            variant="panel"
            expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {title}
          </CollapsibleSectionHeader>
        ) : (
          title
        )}
      </h3>
      {table}
      {expanded ? children : null}
    </section>
  );
}

function NotCounted({
  usage: {
    total,
    notCounted: { runningTurns, silentTurns, partialTurns, unclearHelperTurns },
  },
}: {
  readonly usage: InitiativeUsage;
}) {
  const gt = useGT();
  return (
    <section className="flex flex-col gap-1 text-xs text-muted-foreground">
      <h3 className="text-sm font-medium text-foreground">
        <T>What these numbers miss</T>
      </h3>
      <ul className="list-disc space-y-1 pl-4">
        {runningTurns === 0 ? null : (
          <li>
            {gt`${plural(
              { runningTurns },
              {
                one: part`${{ runningTurns }} turn is still running. It is added once it ends.`,
                other: part`${{ runningTurns }} turns are still running. They are added once they end.`,
              },
            )}`}
          </li>
        )}
        {silentTurns === 0 ? null : (
          <li>
            {gt`${plural(
              { silentTurns },
              {
                one: part`${{ silentTurns }} turn ended without a token count from its provider.`,
                other: part`${{ silentTurns }} turns ended without a token count from their provider.`,
              },
            )}`}
          </li>
        )}
        {partialTurns === 0 ? null : (
          <li>
            {gt`${plural(
              { partialTurns },
              {
                one: part`${{ partialTurns }} turn was cut short, so some of its tokens may be missing.`,
                other: part`${{ partialTurns }} turns were cut short, so some of their tokens may be missing.`,
              },
            )}`}
          </li>
        )}
        {unclearHelperTurns === 0 ? null : (
          <li>
            {gt`${plural(
              { unclearHelperTurns },
              {
                one: part`In ${{ unclearHelperTurns }} turn, not all of the helpers' share is known. It is in the totals, but the helpers may have used more than shown.`,
                other: part`In ${{ unclearHelperTurns }} turns, not all of the helpers' share is known. It is in the totals, but the helpers may have used more than shown.`,
              },
            )}`}
          </li>
        )}
        {total.unsplitInputTokens === 0 ? null : (
          <li>
            <T>
              "Input, not split" is input whose provider or an older T3 Code didn't say how much of
              it was cached.
            </T>
          </li>
        )}
        <li>
          <T>
            Small requests made outside a chat aren't measured, such as naming a thread or Codex's
            automatic approval checks.
          </T>
        </li>
      </ul>
    </section>
  );
}
