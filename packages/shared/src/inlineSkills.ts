import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { SKILL_MENTION_PATTERN } from "./composerInlineTokens.ts";

export type InlineSkill = Pick<ServerProviderSkill, "name" | "displayName">;

export function formatProviderSkillDisplayName(
  skill: Pick<ServerProviderSkill, "name"> & { readonly displayName?: string | null | undefined },
): string {
  return skill.displayName?.trim() || skill.name;
}

/** For rendered text, whose code elements the caller skips. A backtick left in it is literal. */
export function* matchInlineSkills<Skill extends InlineSkill>(
  text: string,
  skills: readonly Skill[],
) {
  const byName = new Map<string, Skill | undefined>();
  for (const match of text.matchAll(SKILL_MENTION_PATTERN)) {
    const name = match[2] ?? "";
    if (!byName.has(name)) {
      byName.set(
        name,
        skills.find((candidate) => candidate.name === name),
      );
    }
    const skill = byName.get(name);
    if (!skill) continue;
    const start = match.index + (match[1]?.length ?? 0);
    yield { start, end: match.index + match[0].length, skill, rawText: `$${name}` };
  }
}

/** A word joiner: invisible, and part of no skill, command or file name. */
export const DEFUSE_MARK = "\u2060";
// What may keep its sign, because no provider finds a name there. In ASCII only: a web address, an
// email address, `a/@b`, a slash inside a path, or the first one of `./a` or `~/a`.
const HARMLESS = [
  String.raw`https?:\/\/[\w.~:\/?#%&=+@-]+`,
  String.raw`(?<=[a-zA-Z0-9])@(?=[\w-]+\.\w)`,
  String.raw`(?<=[a-zA-Z0-9]\/)@`,
  String.raw`(?<=[a-zA-Z0-9])\/`,
  String.raw`(?<![^\s\/"'\x60([])(?:\.{1,2}|~)\/`,
].join("|");
// Every other sign before anything but a space counts as the start of a name. That is wider than
// each provider's own rule: Pi takes a name in any script, and Codex finds one inside a word.
const SIGNS = new RegExp(`(${HARMLESS})|[\\p{Sc}@/](?=\\S)`, "gu");

/** Copied text is read and never acted on, so nothing in it may name a skill, command or file. */
export const defuseCopiedText = (text: string) =>
  text.replace(SIGNS, (sign, harmless?: string) => harmless ?? sign + DEFUSE_MARK);
