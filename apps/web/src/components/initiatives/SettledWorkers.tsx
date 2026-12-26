import {
  THREAD_LIST_SETTLED_INITIAL_COUNT,
  THREAD_LIST_SETTLED_PAGE_COUNT,
} from "@t3tools/client-runtime/state/thread-list";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { type ReactNode, useState } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { ShowMoreButton } from "./ShowMoreButton";

const EXPANDED_KEY = "t3code:initiative:settled-expanded";

/** The settled workers, closed at first and shown a page at a time, like the sidebar's. */
export function SettledWorkers<Worker>({
  workers,
  renderWorker,
}: {
  readonly workers: ReadonlyArray<Worker>;
  readonly renderWorker: (worker: Worker) => ReactNode;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useLocalStorage(EXPANDED_KEY, false, Schema.Boolean);
  const [limit, setLimit] = useState(THREAD_LIST_SETTLED_INITIAL_COUNT);
  return (
    <section className="space-y-1">
      <h3>
        <CollapsibleSectionHeader
          variant="panel"
          expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          accessory={<span className="font-normal tabular-nums">{workers.length}</span>}
        >
          {gt({ context: "sidebar section" })`Settled`}
        </CollapsibleSectionHeader>
      </h3>
      {expanded ? (
        <>
          {workers.slice(0, limit).map(renderWorker)}
          <ShowMoreButton
            hidden={workers.length - limit}
            page={THREAD_LIST_SETTLED_PAGE_COUNT}
            onShow={() => setLimit(limit + THREAD_LIST_SETTLED_PAGE_COUNT)}
          />
        </>
      ) : null}
    </section>
  );
}
