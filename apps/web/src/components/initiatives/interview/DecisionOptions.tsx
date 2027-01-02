import type { DecisionOption } from "@t3tools/client-runtime/initiative-interview";
import type {
  InitiativeRunOptionChange,
  InitiativeRunOptionVerdict,
} from "@t3tools/contracts/initiativeRun";
import { msg, T, useGT, useMessages } from "gt-react";
import { useId } from "react";

import { textDirection } from "~/textDirection";
import { Badge } from "../../ui/badge";
import { Radio, RadioGroup } from "../../ui/radio-group";
import { Fact, UserText } from "./DecisionOutcome";

type Options = ReadonlyArray<DecisionOption>;

/** Stands for the user's own words among the options. */
export const OWN_WORDS = "";

const CHANGES: Record<InitiativeRunOptionChange, string> = {
  none: msg("No change"),
  small: msg("Small change"),
  medium: msg("Medium change"),
  large: msg("Large change"),
};
const VERDICTS: Record<InitiativeRunOptionVerdict, string> = {
  implement: msg("Verdict: implement"),
  maybe: msg("Verdict: maybe"),
  avoid: msg("Verdict: don't"),
};

/** What tells the options apart at a glance. The rest is in `OptionDetails`. */
function OptionSummary({ option, id }: { readonly option: DecisionOption; readonly id?: string }) {
  const m = useMessages();
  const { name, description, change, verdict, rationale, isCurrent, isRecommended } = option;
  const judged = [
    ...(change == null ? [] : [m(CHANGES[change])]),
    ...(verdict == null ? [] : [m(VERDICTS[verdict])]),
  ].join(" · ");
  return (
    <span className="flex min-w-0 flex-1 flex-col gap-0.5 wrap-anywhere">
      <span className="font-medium" dir={textDirection(name)}>
        {name}
      </span>
      <span id={id} className="flex flex-col gap-0.5 text-muted-foreground">
        {!isCurrent && !isRecommended && judged === "" ? null : (
          <span className="flex flex-wrap items-center gap-1.5 text-xs">
            {isCurrent ? (
              <Badge variant="secondary">
                <T context="adjective, the option that is built now">Current</T>
              </Badge>
            ) : null}
            {isRecommended ? (
              <Badge variant="info">
                <T context="adjective, the option that the agent advises">Recommended</T>
              </Badge>
            ) : null}
            {judged}
          </span>
        )}
        {rationale === undefined || rationale === "" ? null : (
          <span className="text-foreground" dir={textDirection(rationale)}>
            {rationale}
          </span>
        )}
        {description === "" || description === option.label || description === name ? null : (
          <span dir={textDirection(description)}>{description}</span>
        )}
      </span>
    </span>
  );
}

function DetailFacts({ option }: { readonly option: DecisionOption }) {
  const { pros, cons, risks, assumptions } = option;
  return (
    <>
      {pros ? (
        <Fact label={<T>Pros</T>}>
          <UserText>{pros}</UserText>
        </Fact>
      ) : null}
      {cons ? (
        <Fact label={<T>Cons</T>}>
          <UserText>{cons}</UserText>
        </Fact>
      ) : null}
      {risks ? (
        <Fact label={<T>Risks</T>}>
          <UserText>{risks}</UserText>
        </Fact>
      ) : null}
      {assumptions ? (
        <Fact label={<T>Assumptions</T>}>
          <UserText>{assumptions}</UserText>
        </Fact>
      ) : null}
    </>
  );
}

const hasDetailFacts = ({ pros, cons, risks, assumptions }: DecisionOption) =>
  Boolean(pros || cons || risks || assumptions);

/** All options with all that is known of them, where nothing can be picked. */
export function OptionList({ options }: { readonly options: Options }) {
  return (
    <ul className="flex flex-col gap-3">
      {options.map((option, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- a caught question can have the same label twice
        <li key={`${index}:${option.label}`} className="flex flex-col gap-2">
          <OptionSummary option={option} />
          {hasDetailFacts(option) ? (
            <div className="flex flex-col gap-2 border-s border-border ps-3">
              <DetailFacts option={option} />
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** The options to pick from, and below all of them the details of one, so that no option moves. */
export function OptionPicker({
  options,
  selected,
  disabled,
  ownWordsId,
  onSelect,
}: {
  readonly options: Options;
  /** The label of an option, `OWN_WORDS`, or null while nothing is picked or saved. */
  readonly selected: string | null;
  readonly disabled: boolean;
  /** Names the field for the user's own words. */
  readonly ownWordsId: string;
  readonly onSelect: (picked: string) => void;
}) {
  const gt = useGT();
  const id = useId();
  const detailed = options.find((option) =>
    selected === null ? option.isCurrent : option.label === selected,
  );
  return (
    <>
      <p id={`${id}-options`} className="text-xs text-muted-foreground">
        <T>Your options</T>
      </p>
      <RadioGroup
        aria-labelledby={`${id}-options`}
        aria-controls={`${id}-details`}
        value={selected}
        disabled={disabled}
        onValueChange={onSelect}
      >
        {options.map((option, index) => (
          // oxlint-disable-next-line react/no-array-index-key -- a caught question can have the same label twice
          <label key={`${index}:${option.label}`} className="flex items-start gap-2">
            <Radio
              value={option.label}
              aria-label={option.name}
              aria-describedby={`${id}-${index}`}
            />
            <OptionSummary id={`${id}-${index}`} option={option} />
          </label>
        ))}
        <label className="flex items-start gap-2">
          <Radio value={OWN_WORDS} />
          <span id={ownWordsId}>
            <T>In your own words</T>
          </span>
        </label>
      </RadioGroup>
      <div id={`${id}-details`} className="empty:hidden">
        {detailed === undefined || !hasDetailFacts(detailed) ? null : (
          <div
            role="group"
            aria-label={gt`Details of “${{ option: detailed.name }}”`}
            className="flex flex-col gap-2 rounded-md bg-muted/50 p-3"
          >
            <p className="font-medium wrap-anywhere" dir={textDirection(detailed.name)}>
              {detailed.name}
            </p>
            <DetailFacts option={detailed} />
          </div>
        )}
      </div>
    </>
  );
}
