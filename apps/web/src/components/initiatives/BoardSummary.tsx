import { useAtomValue } from "@effect/atom-react";
import { boardColumnOf } from "@t3tools/client-runtime/initiative-board";
import {
  type InitiativeChange,
  initiativeChangesSince,
} from "@t3tools/client-runtime/initiative-last-seen";
import type { InitiativeTaskRow } from "@t3tools/client-runtime/initiative-task-list";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { InitiativeLastSeen } from "@t3tools/contracts/initiativeLastSeen";
import type { InitiativeTaskId } from "@t3tools/contracts/initiativeTask";
import { type Msg, msg, part, plural, T, useGT, useMessages } from "gt-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { initiativeLastSeenSupportedAtom } from "~/state/initiativeBoard";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { formatDateTimeTimestamp, formatShortTimestamp, timestampDay } from "~/timestampFormat";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { showInitiativeTaskFailure } from "./useInitiativeTaskChanges";

type Rows = ReadonlyArray<InitiativeTaskRow>;

const COUNT_LABELS: ReadonlyArray<
  readonly [change: InitiativeChange, label: (count: number) => string | Msg]
> = [
  [
    "needs-you",
    (count) =>
      msg`${plural(
        { count },
        { one: part`${{ count }} needs you`, other: part`${{ count }} need you` },
      )}`,
  ],
  [
    "finished",
    (count) =>
      msg({ context: "tasks that changed since the user last looked" })`${plural(
        { count },
        { one: part`${{ count }} finished`, other: part`${{ count }} finished` },
      )}`,
  ],
  [
    "in-review",
    (count) =>
      msg({ context: "tasks that changed since the user last looked" })`${plural(
        { count },
        { one: part`${{ count }} in review`, other: part`${{ count }} in review` },
      )}`,
  ],
  [
    "started",
    (count) =>
      msg({ context: "tasks that changed since the user last looked" })`${plural(
        { count },
        { one: part`${{ count }} started`, other: part`${{ count }} started` },
      )}`,
  ],
  [
    "approved",
    (count) =>
      msg({ context: "tasks that changed since the user last looked" })`${plural(
        { count },
        { one: part`${{ count }} approved`, other: part`${{ count }} approved` },
      )}`,
  ],
  [
    "back-to-do",
    (count) =>
      msg({
        context: "tasks that are to do again since the user last looked",
      })`${plural(
        { count },
        { one: part`${{ count }} back to do`, other: part`${{ count }} back to do` },
      )}`,
  ],
  [
    "canceled",
    (count) =>
      msg({ context: "tasks that changed since the user last looked" })`${plural(
        { count },
        { one: part`${{ count }} canceled`, other: part`${{ count }} canceled` },
      )}`,
  ],
  [
    "new",
    (count) =>
      msg({ context: "tasks added since the user last looked" })`${plural(
        { count },
        { one: part`${{ count }} new`, other: part`${{ count }} new` },
      )}`,
  ],
];

const isLater = (record: InitiativeLastSeen, than: InitiativeLastSeen) =>
  Date.parse(record.at) > Date.parse(than.at);

/** What changed on the board since the user last marked it as seen, on any device. */
export function useBoardSummary(
  { environmentId, threadId: initiativeId }: ScopedThreadRef,
  /** Every task, in the order to list them. */
  rows: Rows,
  { canChange }: { readonly canChange: boolean },
) {
  const isSupported = useAtomValue(initiativeLastSeenSupportedAtom(environmentId));
  const query = useEnvironmentQuery(
    isSupported
      ? serverEnvironment.initiativeLastSeenLive({ environmentId, input: { initiativeId } })
      : null,
  );
  const markSeen = useAtomCommand(serverEnvironment.markInitiativeSeen, { reportFailure: false });
  const [isMarking, setIsMarking] = useState(false);
  /** What the server saved for this window, as the live record can have stopped. */
  const [marked, setMarked] = useState<InitiativeLastSeen | null>(null);

  // Not from the columns: a drag can hold a task in one it has left.
  const now = rows.map((row) => ({ id: row.task.id, column: boardColumnOf(row) }));
  /** Undefined until it was read, null for never. */
  const live = query.data?.lastSeen;
  const lastSeen = marked !== null && (!live || isLater(marked, live)) ? marked : live;
  const changes = lastSeen === undefined ? null : initiativeChangesSince(lastSeen, now);
  const isFirstVisit = lastSeen === null && canChange;
  // A task that is still being checked would show as changed next time.
  const canMark = !isMarking && rows.every(({ stage }) => stage !== "loading");

  return {
    query,
    changes,
    isFirstVisit,
    /** Changes with all that can change its height. */
    layout: JSON.stringify([query.error, changes, isFirstVisit, canChange]),
    /** Null for who may not. */
    mark: canChange
      ? {
          isOff: !canMark,
          run: async () => {
            if (!canMark) return;
            setIsMarking(true);
            const result = await markSeen({ environmentId, input: { initiativeId, tasks: now } });
            setIsMarking(false);
            if (result._tag === "Failure") {
              void showInitiativeTaskFailure("seen", "mark-seen", initiativeId, result);
            } else {
              setMarked(result.value);
            }
          },
        }
      : null,
  };
}

export function BoardSummary({
  summary: { changes, isFirstVisit, mark },
  rows,
  onOpen,
  onLostFocus,
}: {
  readonly summary: ReturnType<typeof useBoardSummary>;
  readonly rows: Rows;
  readonly onOpen: (id: InitiativeTaskId) => void;
  /** It went away with the focus in it, as after Mark as seen. */
  readonly onLostFocus: () => void;
}) {
  const gt = useGT();
  if (changes === null && !isFirstVisit) return null;
  return (
    <SummaryRegion
      label={changes === null ? undefined : gt`Since you last looked`}
      onLostFocus={onLostFocus}
    >
      {changes === null ? (
        <p className="text-muted-foreground">
          <T>Select Mark as seen, and next time the board says what changed since then.</T>
        </p>
      ) : (
        <Changes changes={changes} rows={rows} onOpen={onOpen} />
      )}
      {mark === null ? null : (
        // Not `disabled`, which would drop the focus.
        <Button
          size="xs"
          variant="outline"
          className="ml-auto"
          aria-disabled={mark.isOff}
          onClick={() => void mark.run()}
        >
          <T>Mark as seen</T>
        </Button>
      )}
    </SummaryRegion>
  );
}

function SummaryRegion({
  label,
  onLostFocus,
  children,
}: {
  readonly label: string | undefined;
  readonly onLostFocus: () => void;
  readonly children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- where DOM focus was can only be read before the region is removed
  useLayoutEffect(() => {
    const region = ref.current;
    return () => {
      if (region?.contains(region.ownerDocument.activeElement)) onLostFocus();
    };
  }, [onLostFocus]);
  return (
    <section
      ref={ref}
      aria-label={label}
      className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm"
    >
      {children}
    </section>
  );
}

function Changes({
  changes: { since, tasks, removed },
  rows,
  onOpen,
}: {
  readonly changes: NonNullable<ReturnType<typeof initiativeChangesSince>>;
  readonly rows: Rows;
  readonly onOpen: (id: InitiativeTaskId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const day = timestampDay(since, Date.parse(`${useNowMinute()}:00Z`));
  const time = formatShortTimestamp(since, timestampFormat);
  const date = formatDateTimeTimestamp(since, timestampFormat);
  const titles = new Map(rows.map(({ task: { id, title } }) => [id, title]));
  const counts = COUNT_LABELS.flatMap(([change, label]) => {
    const ids = tasks[change];
    return ids.length === 0
      ? []
      : [
          <CountMenu
            key={change}
            label={m(label(ids.length))}
            tasks={ids.map((id) => ({ id, title: titles.get(id) ?? "" }))}
            onOpen={onOpen}
          />,
        ];
  });
  return (
    <>
      <span className="text-muted-foreground">
        {day === "today"
          ? gt`Since ${{ time }}:`
          : day === "yesterday"
            ? gt`Since yesterday, ${{ time }}:`
            : gt({ context: "a date with its time" })`Since ${{ date }}:`}
      </span>
      {[
        ...counts,
        ...(removed === 0
          ? []
          : [
              <span key="removed">
                {gt({ context: "tasks removed since the user last looked" })`${plural(
                  { count: removed },
                  {
                    one: part`${{ count: removed }} removed`,
                    other: part`${{ count: removed }} removed`,
                  },
                )}`}
              </span>,
            ]),
      ].map((count, index, { length }) => (
        <span key={count.key} className="flex items-center gap-1.5">
          {count}
          {/* Behind it, so that no wrapped line begins with one. */}
          {index === length - 1 ? null : (
            <span aria-hidden className="text-muted-foreground">
              ·
            </span>
          )}
        </span>
      ))}
    </>
  );
}

/** A count that lists its tasks. */
function CountMenu({
  label,
  tasks,
  onOpen,
}: {
  readonly label: string;
  readonly tasks: ReadonlyArray<{ readonly id: InitiativeTaskId; readonly title: string }>;
  readonly onOpen: (id: InitiativeTaskId) => void;
}) {
  const chosen = useRef<InitiativeTaskId | null>(null);
  return (
    <Menu
      // Only then is the focus back on the page, from where the task takes it.
      onOpenChangeComplete={(open) => {
        const id = chosen.current;
        chosen.current = null;
        if (!open && id !== null) onOpen(id);
      }}
    >
      <MenuTrigger render={<InlineButton />}>{label}</MenuTrigger>
      <MenuPopup align="start" className="max-w-[min(24rem,calc(100vw-2rem))]">
        {tasks.map(({ id, title }) => (
          <MenuItem
            key={id}
            onClick={() => {
              chosen.current = id;
            }}
          >
            <span className="min-w-0 wrap-anywhere" dir={textDirection(title)}>
              {title}
            </span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
