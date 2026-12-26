import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { INITIATIVE_WORKER_LIMIT_MAX } from "@t3tools/contracts/initiativePlan";
import type { InitiativeQueue } from "@t3tools/contracts/initiativeTask";
import { T, useGT, useLocale } from "gt-react";
import { useId, useState } from "react";

import { commitNumberFieldOnEnter } from "../settings/commitNumberFieldOnEnter";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { useWorkerLimit } from "./usePlanActions";

/** How many workers the initiative may run at once. */
export function WorkerLimit({
  threadRef,
  queue,
  canChange,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly queue: InitiativeQueue;
  readonly canChange: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const fieldId = useId();
  const { limit, setLimit } = useWorkerLimit(threadRef, queue.limit);
  /** What is being typed, null when nothing is. */
  const [draft, setDraft] = useState<{ readonly value: number | null } | null>(null);
  const nothingStarts = gt`Nothing new starts`;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 text-xs">
      {canChange ? (
        <>
          <label htmlFor={fieldId}>
            <T>Workers at once</T>
          </label>
          <NumberField
            id={fieldId}
            size="sm"
            className="w-28"
            min={0}
            max={INITIATIVE_WORKER_LIMIT_MAX}
            step={1}
            format={{ maximumFractionDigits: 0 }}
            value={draft === null ? limit : draft.value}
            onValueChange={(value) => setDraft({ value })}
            onValueCommitted={(value) => {
              setDraft(null);
              if (value === null) return;
              const next = Math.min(INITIATIVE_WORKER_LIMIT_MAX, Math.max(0, Math.round(value)));
              if (next !== limit) setLimit(next);
            }}
          >
            <NumberFieldGroup>
              <NumberFieldDecrement aria-label={gt`Fewer workers at once`} />
              <NumberFieldInput onKeyDown={commitNumberFieldOnEnter} />
              <NumberFieldIncrement aria-label={gt`More workers at once`} />
            </NumberFieldGroup>
          </NumberField>
        </>
      ) : (
        <>
          <span>
            <T>Workers at once</T>
          </span>
          <span className="tabular-nums">{limit.toLocaleString(locale)}</span>
        </>
      )}
      {queue.running === undefined ? null : (
        <span className="text-secondary-label tabular-nums">
          {gt({ context: "how many workers run now" })`${{ count: queue.running }} running`}
        </span>
      )}
      {/* Keeps the line's space, so that changing the limit never moves what the next click is for. */}
      <span
        data-text={nothingStarts}
        className="grid text-warning-foreground before:invisible before:[grid-area:1/1] before:content-[attr(data-text)]"
      >
        {limit === 0 ? (
          <span role="status" className="[grid-area:1/1]">
            {nothingStarts}
          </span>
        ) : null}
      </span>
    </div>
  );
}
