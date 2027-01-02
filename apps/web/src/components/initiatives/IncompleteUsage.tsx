import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeUsageGaps,
  InitiativeUsageIncomplete,
  InitiativeUsageSource,
} from "@t3tools/contracts/initiativeUsage";
import { Link } from "@tanstack/react-router";
import { msg, type Msg, part, plural, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useId, useState } from "react";

import { deriveProviderInstanceEntries } from "~/providerInstances";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { InlineButton } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { ShowMoreButton } from "./ShowMoreButton";

const THREADS_PAGE = 10;

const GAPS: ReadonlyArray<readonly [Exclude<keyof InitiativeUsageGaps, "turns">, string | Msg]> = [
  ["silentTurns", msg({ context: "turns whose tokens the provider did not count" })`No count`],
  ["partialTurns", msg({ context: "turns whose tokens were counted only in part" })`Partial count`],
  ["unpricedTurns", msg({ context: "turns with tokens whose price is unknown" })`No price`],
  ["unattributedTurns", msg({ context: "turns whose kind of work is unknown" })`No kind of work`],
  [
    "unclearHelperTurns",
    msg({ context: "turns where it is unknown how much the helpers used" })`Helpers unclear`,
  ],
];

interface GapRow {
  readonly key: string;
  readonly label: ReactNode;
  readonly notes?: ReadonlyArray<string>;
  readonly nested?: boolean;
  readonly gaps: InitiativeUsageGaps | null;
}

export function UsageThreadLink({
  environmentId,
  threadId,
  title,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
}) {
  return (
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
  );
}

/** The turns that lack something, by what ran them and by worker. */
export function IncompleteUsage({
  incomplete: { total, sources, threads, otherThreads },
  threadRef: { environmentId, threadId: coordinatorId },
}: {
  readonly incomplete: InitiativeUsageIncomplete;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const providers = useEnvironmentProvidersIgnoringCheckedAt().get(environmentId) ?? [];
  const [expanded, setExpanded] = useState(false);
  const [shown, setShown] = useState(THREADS_PAGE);
  if (total.turns === 0) return null;
  const entries = deriveProviderInstanceEntries(providers);
  const accounts = Map.groupBy(entries, (entry) => entry.displayName);
  const names = new Map<string, string>(
    entries.map(({ instanceId, displayName }) => [
      instanceId,
      (accounts.get(displayName)?.length ?? 0) > 1 ? `${displayName} (${instanceId})` : displayName,
    ]),
  );
  const sourceName = ({ providerInstanceId: id, model }: InitiativeUsageSource) =>
    [
      id === null ? gt`Provider not reported` : (names.get(id) ?? id),
      model ?? gt`Model not reported`,
    ].join(" · ");
  const rows = threads.slice(0, shown).flatMap((thread): GapRow[] => [
    {
      key: thread.threadId,
      gaps: thread.gaps,
      notes: thread.sources.map(sourceName),
      label:
        thread.threadId === coordinatorId ? (
          gt`The initiative's own chat`
        ) : thread.deleted ? (
          <T>Deleted worker</T>
        ) : (
          <UsageThreadLink environmentId={environmentId} {...thread} />
        ),
    },
    ...thread.helpers.map((helper): GapRow => ({
      key: helper.threadId,
      gaps: helper.gaps,
      nested: true,
      notes: helper.sources.map(sourceName),
      label: helper.deleted ? (
        <T>Deleted conversation</T>
      ) : (
        <UsageThreadLink environmentId={environmentId} {...helper} />
      ),
    })),
    ...(thread.otherHelpers === 0
      ? []
      : [
          {
            key: `${thread.threadId}:others`,
            gaps: null,
            nested: true,
            label: gt`${plural(
              { count: thread.otherHelpers },
              {
                one: part`${{ count: thread.otherHelpers }} more conversation`,
                other: part`${{ count: thread.otherHelpers }} more conversations`,
              },
            )}`,
          },
        ]),
  ]);
  return (
    <section className="flex w-full flex-col items-start gap-2">
      <h3 className="w-full text-sm font-medium">
        <CollapsibleSectionHeader
          variant="panel"
          expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {gt`${plural(
            { turns: total.turns },
            {
              one: part`Incomplete data in ${{ turns: total.turns }} turn`,
              other: part`Incomplete data in ${{ turns: total.turns }} turns`,
            },
          )}`}
        </CollapsibleSectionHeader>
      </h3>
      {expanded ? (
        <>
          <p className="text-xs text-muted-foreground">
            <T>
              A turn can lack several things or use several models, so it can be in more than one
              number. The total counts it once.
            </T>
          </p>
          <GapTable
            title={gt`By provider and model`}
            total={total}
            rows={sources.map(({ gaps, ...source }) => ({
              key: JSON.stringify(source),
              label: sourceName(source),
              gaps,
            }))}
          />
          <GapTable title={gt`By worker and conversation`} total={total} rows={rows} />
          <ShowMoreButton
            hidden={threads.length - shown}
            page={threads.length}
            onShow={() => setShown(threads.length)}
          />
          {shown >= threads.length && otherThreads > 0 ? (
            <p className="text-xs text-muted-foreground">
              {gt`${plural(
                { count: otherThreads },
                {
                  one: part`${{ count: otherThreads }} more worker`,
                  other: part`${{ count: otherThreads }} more workers`,
                },
              )}`}
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

function GapTable({
  title,
  rows,
  total,
}: {
  readonly title: string;
  readonly rows: ReadonlyArray<GapRow>;
  readonly total: InitiativeUsageGaps;
}) {
  const m = useMessages();
  const titleId = useId();
  const columns = GAPS.filter(([gap]) => total[gap] > 0);
  const cells = (gaps: InitiativeUsageGaps | null) =>
    gaps === null ? (
      <td colSpan={columns.length + 1} />
    ) : (
      <>
        <td>{gaps.turns}</td>
        {columns.map(([gap]) => (
          <td key={gap}>{gaps[gap]}</td>
        ))}
      </>
    );
  return (
    <div className="w-full overflow-x-auto [--inline-button-text-align:start] [--inline-button-white-space:normal]">
      <h4 id={titleId} className="text-xs font-medium">
        {title}
      </h4>
      <table aria-labelledby={titleId} className="w-full text-xs">
        <thead className="text-muted-foreground">
          <tr className="border-b border-border/60 *:py-1 *:pl-2 *:text-right *:align-bottom *:font-normal">
            <td className="min-w-24" />
            <th scope="col" className="w-12">
              <T context="the number of turns, a table column">Turns</T>
            </th>
            {columns.map(([gap, label]) => (
              <th key={gap} scope="col" className="w-14">
                {m(label)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, label, notes = [], nested, gaps }) => (
            <tr
              key={key}
              className="border-b border-border/40 tabular-nums *:py-1.5 *:pl-2 *:text-right *:align-top last:border-0"
            >
              <th
                scope="row"
                className={
                  nested
                    ? "pl-3! text-left! font-normal wrap-anywhere"
                    : "pl-0! text-left! font-normal wrap-anywhere"
                }
              >
                {label}
                {notes.map((note) => (
                  <span key={note} className="block text-muted-foreground">
                    {note}
                  </span>
                ))}
              </th>
              {cells(gaps)}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-border/60 font-medium tabular-nums *:py-1.5 *:pl-2 *:text-right">
            <th scope="row" className="pl-0! text-left! font-medium">
              <T context="all of them, each counted once">Total</T>
            </th>
            {cells(total)}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
