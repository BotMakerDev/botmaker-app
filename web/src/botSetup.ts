import type { BotEntry, BotParam } from "./types";
import { answers } from "./status";

/**
 * The bots of the PC and the one whose page is open, as the host last told them. The host reads, checks and writes
 * every value: the phone holds only what it draws.
 */
export interface BotSetup {
  /** The PC's bots, or null while its host has not said, and forever from one that sets none up. */
  bots: BotEntry[] | null;
  /** The bot whose page is open, by the host's id. */
  bot: string | null;
  /** That bot's parameters; null until the host tells them. */
  params: BotParam[] | null;
  /** Why the last read, change or start of that bot was refused. */
  refused: string | null;
  /** Whether the host still has a read or a change to answer. */
  asking: boolean;
  /** The bot asked to start and not answered yet. */
  starting: string | null;
}

export const NO_SETUP: BotSetup = {
  bots: null, bot: null, params: null, refused: null, asking: false, starting: null,
};

/**
 * The bot a run is of: a run tells only its bot's name, so none where two bots of the PC share it. Setting the wrong
 * one's parameters would be worse than going through the list.
 */
export function botNamed(bots: BotEntry[] | null, name: string | undefined): BotEntry | null {
  const named = bots?.filter((bot) => bot.name === name) ?? [];
  return named.length === 1 ? named[0] : null;
}

/** The parameters under their group's name, each group where the host's list first names it. */
export function byGroup(params: BotParam[]): { group: string; params: BotParam[] }[] {
  const groups: { group: string; params: BotParam[] }[] = [];
  for (const param of params) {
    const group = groups.find((one) => one.group === param.group);
    if (group) group.params.push(param);
    else groups.push({ group: param.group, params: [param] });
  }
  return groups;
}

/** A parameter's name as it is read: `twoStepWays` and `TWO_STEP_WAYS` are both "Two step ways". */
export function nameInWords(name: string): string {
  const words = name.replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .split(/[\s_]+/).filter(Boolean);
  // Capitals within a mixed name are an abbreviation: `gameURL`.
  const shouted = name === name.toUpperCase();
  const read = words.map((word) => !shouted && word.length > 1 && word === word.toUpperCase() ? word : word.toLowerCase())
    .join(" ");
  return read.charAt(0).toUpperCase() + read.slice(1);
}

/** What a parameter is set to, of one no control here shows. Never its Java. */
export function valueInWords({ words, changed }: BotParam): string {
  return words ?? (changed ? "Set by you" : "As its author set it");
}

/** Whether the host could take `draft` for `param`. It has the last word; this only keeps a sure refusal unsent. */
export function takes(param: BotParam, draft: string): boolean {
  if (param.kind === "whole") return answers("whole", draft);
  if (param.kind === "number") return answers("number", draft.replace(",", "."));
  return param.kind === "text";
}
