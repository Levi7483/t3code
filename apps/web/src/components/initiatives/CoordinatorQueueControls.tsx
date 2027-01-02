import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  InitiativeQueueAction,
  InitiativeQueueControls,
} from "@t3tools/contracts/initiativeQueue";
import { T, useGT, useLocale } from "gt-react";
import { PauseIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { useClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { initiativeTaskQueryAtom } from "~/state/initiativeTasks";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { LandedClickGuard, useLandedClicks } from "../chat/LandedClickGuard";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { Spinner } from "../ui/spinner";
import { UpdatesStopped } from "./PanelMessage";
import { showInitiativeTaskFailure } from "./useInitiativeTaskChanges";

/** How the coordinator slows its own queue down, a way to end that, and what it did before. */
export function CoordinatorQueueControls({
  threadRef,
  controls,
  canChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly controls: InitiativeQueueControls;
  readonly canChange: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const at = useTime();
  const now = useNowMinute();
  const [showsHistory, setShowsHistory] = useState(false);
  const { limit } = controls;
  const hold =
    controls.hold?.until != null && Date.parse(controls.hold.until) <= Date.parse(`${now}Z`)
      ? null
      : controls.hold;
  const inForce = [
    ...(hold === null
      ? []
      : [
          {
            reason: hold.reason,
            text:
              hold.until === null
                ? gt`The coordinator is holding new tasks`
                : gt`The coordinator is holding new tasks until ${{ time: at(hold.until) }}`,
          },
        ]),
    ...(limit === null
      ? []
      : [
          {
            reason: limit.reason,
            text: gt`The coordinator limited workers at once to ${{ limit: limit.value.toLocaleString(locale) }}`,
          },
        ]),
  ];
  return (
    <div>
      {inForce.length === 0 ? null : (
        <Alert role="status" variant="info" size="compact" controlAlignment="first-line">
          <PauseIcon />
          <AlertDescription>
            {inForce.map(({ text, reason }) => (
              <div key={text}>
                <p className="font-medium text-foreground">{text}</p>
                <p dir={textDirection(reason)} className="wrap-anywhere">
                  {reason}
                </p>
              </div>
            ))}
            {canChange ? <LiftButton threadRef={threadRef} seq={controls.seq} /> : null}
          </AlertDescription>
        </Alert>
      )}
      <section>
        <h3>
          <CollapsibleSectionHeader
            variant="panel"
            expanded={showsHistory}
            onClick={() => setShowsHistory(!showsHistory)}
          >
            <T>Queue history</T>
          </CollapsibleSectionHeader>
        </h3>
        {showsHistory ? <QueueHistory threadRef={threadRef} seq={controls.seq} /> : null}
      </section>
    </div>
  );
}

const useTime = () => {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (time: string) => formatDateTimeTimestamp(time, timestampFormat);
};

function LiftButton({
  threadRef,
  seq,
}: {
  readonly threadRef: ScopedThreadRef;
  /** Tells the hold and limit on screen from newer ones, whose reasons the user hasn't read. */
  readonly seq: number;
}) {
  const { environmentId, threadId: initiativeId } = threadRef;
  const send = useAtomCommand(serverEnvironment.liftInitiativeQueueControls, {
    reportFailure: false,
  });
  /** What was lifted, which stays on screen until a newer list arrives. */
  const [lifted, setLifted] = useState<number | null>(null);
  const clicks = useLandedClicks([String(seq)]);
  const onLift = async () => {
    setLifted(seq);
    const result = await send({ environmentId, input: { initiativeId, seq } });
    // Also after a refusal, which means that the list is out of date.
    appAtomRegistry.refresh(initiativeTaskQueryAtom(threadKey(threadRef)));
    if (result._tag !== "Failure") return;
    setLifted((current) => (current === seq ? null : current));
    void showInitiativeTaskFailure("lift", "change-plan", initiativeId, result);
  };
  return (
    <LandedClickGuard guarded={clicks.moved || clicks.isNew(String(seq))}>
      <Button size="xs" variant="outline" disabled={lifted === seq} onClick={() => void onLift()}>
        <T context="verb, ends the coordinator's hold or limit on starting tasks">Lift</T>
      </Button>
    </LandedClickGuard>
  );
}

function QueueHistory({
  threadRef: { environmentId, threadId: initiativeId },
  seq,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly seq: number;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.initiativeQueueHistory({ environmentId, input: { initiativeId } }),
  );
  const { refresh } = query;
  const loadedFor = useRef(seq);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list only says that there is a newer entry, and the entries have to be asked for
  useEffect(() => {
    if (loadedFor.current === seq) return;
    loadedFor.current = seq;
    refresh();
  }, [seq, refresh]);
  return (
    <div className="flex flex-col gap-1 px-2 text-xs">
      <UpdatesStopped query={query} />
      {query.data === null ? (
        query.error === null ? (
          <Spinner size="sm" />
        ) : null
      ) : (
        <ol className="flex flex-col gap-1.5">
          {query.data.actions.map((action) => (
            <HistoryEntry key={action.seq} {...action} />
          ))}
        </ol>
      )}
    </div>
  );
}

function HistoryEntry({
  actor,
  action,
  limit,
  until,
  reason,
  refusal,
  at: savedAt,
}: InitiativeQueueAction) {
  const gt = useGT();
  const locale = useLocale();
  const at = useTime();
  const who =
    actor === "coordinator"
      ? gt`Coordinator`
      : actor === "user"
        ? gt({ context: "who changed the queue: the user, not the coordinator" })`You`
        : gt({ context: "who changed the queue" })`Unknown`;
  const what = () => {
    switch (action) {
      case "hold":
        if (until === null) return gt`Hold new tasks`;
        // A refused one can have any text here.
        return gt`Hold new tasks until ${{ time: Number.isNaN(Date.parse(until)) ? until : at(until) }}`;
      case "resume":
        return actor === "user" ? gt`Resume the initiative` : gt`End the hold`;
      case "set-limit":
        return limit === null
          ? gt`Change workers at once`
          : gt`Workers at once: ${{ limit: limit.toLocaleString(locale) }}`;
      case "continue":
        return gt`Continue the queue`;
      case "lift":
        return gt`Lift the hold and limit`;
      case null:
        return gt`A change that this version of the app doesn't know`;
    }
  };
  return (
    <li className="wrap-anywhere">
      <p>
        <span className="font-medium">{who}</span>
        <span aria-hidden> · </span>
        <span>{what()}</span>
        <span aria-hidden> · </span>
        <time dateTime={savedAt} className="text-muted-foreground">
          {at(savedAt)}
        </time>
      </p>
      {reason === null || reason === "" ? null : (
        <p dir={textDirection(reason)} className="text-muted-foreground">
          {reason}
        </p>
      )}
      {refusal === null ? null : (
        <p className="text-warning-foreground">{gt`Refused: ${{ reason: refusal }}`}</p>
      )}
    </li>
  );
}
