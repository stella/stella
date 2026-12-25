/** What the contract check proposes before anyone has chosen anything. */

import { stripUnicodeMarks } from "@stll/text-normalize";

import type {
  ReviewParty,
  ReviewPerspective,
} from "@/components/ai-suggestions/document-review-basis.logic";
import type { PinnedPosition } from "@/components/ai-suggestions/document-review-run.logic";
import type { Position } from "@/lib/knowledge/playbook-types";

/** A shorter name matches too much ("AB" sits in half the register). */
const MIN_MATCHED_NAME_LENGTH = 4;

const comparableName = (name: string): string =>
  stripUnicodeMarks(name, { form: "NFKD", markClass: "combining" })
    .toLocaleLowerCase("en")
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const namesSameParty = (a: string, b: string): boolean => {
  const [first, second] = [comparableName(a), comparableName(b)];
  const [shorter, longer] =
    first.length <= second.length ? [first, second] : [second, first];
  return (
    shorter.length >= MIN_MATCHED_NAME_LENGTH &&
    ` ${longer} `.includes(` ${shorter} `)
  );
};

/**
 * The side the matter itself answers for: the document's party that is the
 * matter's client. `null` unless exactly one party carries the client's name,
 * because a guess between two sides is worse than asking.
 */
export const clientPerspective = (
  parties: readonly ReviewParty[],
  clientName: string | null,
): ReviewPerspective | null => {
  if (clientName === null) {
    return null;
  }
  const matches = parties.filter(
    ({ name }) => name !== null && namesSameParty(name, clientName),
  );
  const match = matches.at(0);
  return match === undefined || matches.length > 1
    ? null
    : { type: "party", ...match };
};

/** The playbook offered first: what this person used last, or the only one. */
export const proposedPlaybookId = (
  playbooks: readonly { id: string }[],
  recent: readonly { id: string }[],
): string | null => {
  const known = new Set(playbooks.map(({ id }) => id));
  const lastUsed = recent.find(({ id }) => known.has(id));
  if (lastUsed !== undefined) {
    return lastUsed.id;
  }
  return playbooks.length === 1 ? (playbooks[0]?.id ?? null) : null;
};

/** What the firm wants on one point, in its own words. */
export const pointStandard = (
  position: Position | PinnedPosition,
): string | null => {
  if (position.mode === "graded" && position.standard.source === "tiers") {
    const { ideal } = position.standard.tiers.acceptable;
    if (ideal?.source === "inline" && ideal.text.trim().length > 0) {
      return ideal.text.trim();
    }
  }
  if (position.mode === "extract") {
    return position.ask.question.trim();
  }
  return position.ask.mode === "manual" ? position.ask.question.trim() : null;
};
