import type { SourceControlDefinition } from "@t3tools/source-control-core/shared/definition";
import { builtInSourceControlDefinitions } from "@t3tools/source-control-definitions/registry";
export const sourceControlDefinitions = builtInSourceControlDefinitions;

/** A host CLI command that merges or closes a change request, such as `gh pr merge`. */
export const isChangeRequestCloseCommand = (command: string) =>
  sourceControlDefinitions.definitions.some(
    (definition) => definition.changeRequestCloseCommand?.test(command) === true,
  );

// A quoted or bare shell word. An unclosed quote, as `cd x && /bin/zsh -lc "gh pr merge 19"`
// leaves after the match, runs to the end. A closed one right after `=` stays in that word and is
// unquoted before matching, so `--id="19"` names 19 and `--subject="20"` names none, while the
// wrapper's closing quote in `-lc "gh pr merge 19" > "log"` still ends the word `19`.
const SHELL_WORD =
  /"((?:\\[\s\S]|[^"\\])*)"?|'([^']*)'?|((?:\\[\s\S]|[^\s"'\\])+(?:(?<==)(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'))?)/gu;
// A whole word that names one, so a number inside `--subject "Release 20"` does not. Of the
// hosts' close commands only Azure's selects one with a flag, so `--subject=2026` and
// `--body=<pull request URL>` are option text.
const NAMED_CHANGE_REQUEST = /^(?:--id=)?#?(\d+)$|^(?!-)\S*\/(?:pulls?|merge_requests)\/(\d+)\/?$/u;
// Codex runs a command as `<shell> -lc <script>`, quoting the script in pieces such as
// `"gh pr merge --body \"it's done"'!"'`, so the words are read from the script the shell gets.
const SHELL_WRAPPER = /^\S+ -l?c ((?:"(?:\\[\s\S]|[^"\\])*"|'[^']*')+)$/u;

/** The commands in `input` that match a host's pattern, each with the number it names, if any. */
function changeRequestCommands(
  input: string,
  patternOf: (definition: SourceControlDefinition) => RegExp | undefined,
) {
  const [, script] = SHELL_WRAPPER.exec(input) ?? [];
  const command =
    script === undefined
      ? input
      : Array.from(
          script.matchAll(SHELL_WORD),
          ([, double, single]) => double?.replace(/\\([\\"$`])/gu, "$1") ?? single,
        ).join("");
  const found: Array<{ readonly text: string; readonly target: number | null }> = [];
  for (const definition of sourceControlDefinitions.definitions) {
    const pattern = patternOf(definition);
    if (pattern === undefined) continue;
    for (const match of command.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
      // From the match's start, since Azure's match runs through `--id` to `--status`.
      const args = command.slice(match.index).split(/[;&|\n]/u, 1)[0] ?? "";
      // Every host's merge and close takes one change request, so any later one is option text.
      let target: string | undefined;
      let end = -1;
      for (const { 0: fragment, 1: double, 2: single, 3: bare, index } of args.matchAll(
        SHELL_WORD,
      )) {
        // The tail of a word such as `"Fix for "19` is not a whole word.
        const continues = index === end;
        end = index + fragment.length;
        if (continues) continue;
        // A comment ends the command.
        if (bare !== undefined && /^#(?!\d+$)/u.test(bare)) break;
        const word = double ?? single ?? bare?.replace(/\\([\s\S])|["']/gu, "$1") ?? "";
        const [, number, url] = NAMED_CHANGE_REQUEST.exec(word) ?? [];
        target = number ?? url;
        if (target !== undefined) break;
      }
      found.push({ text: match[0], target: target === undefined ? null : Number(target) });
    }
  }
  return found;
}

const targetsOf = (
  commands: ReturnType<typeof changeRequestCommands>,
): ReadonlySet<number> | "any" => {
  const targets = commands.flatMap(({ target }) => target ?? []);
  return targets.length === 0 || targets.length < commands.length ? "any" : new Set(targets);
};

/**
 * The change request numbers a merge or close command names, or "any" when one names none, as a
 * bare `gh pr merge` on the checked-out branch or `gh stack merge` does.
 */
export const changeRequestsClosedBy = (input: string): ReadonlySet<number> | "any" =>
  targetsOf(changeRequestCommands(input, (definition) => definition.changeRequestCloseCommand));

/**
 * The host CLI command in `input` that merges change requests or marks them ready, such as
 * `gh pr merge`, and the numbers it names as `changeRequestsClosedBy` does. Null without one.
 */
export const landingCommandIn = (input: string, kind: "merge" | "ready") => {
  const commands =
    kind === "ready"
      ? changeRequestCommands(input, (definition) => definition.changeRequestReadyCommand)
      : changeRequestCommands(input, (definition) => definition.changeRequestCloseCommand).filter(
          ({ text }) => !/\b(?:close|abandoned)\b/u.test(text),
        );
  const [first] = commands;
  return first === undefined
    ? null
    : {
        name: /^\w+(?:\s+[a-z]+){0,3}/u.exec(first.text)?.[0] ?? first.text,
        targets: targetsOf(commands),
      };
};
