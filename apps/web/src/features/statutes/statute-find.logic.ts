/**
 * The statute half of find-in-table: what each column of a statute row shows
 * a find. Like decisions, rows are found on the client over the page on
 * screen; the search box already narrowed the corpus.
 */

import { STATUTE_COLUMN_IDS } from "@stll/api-contract/public-law-table";
import type { StatuteColumnId } from "@stll/api-contract/public-law-table";
import { statuteEliParts } from "@stll/api-contract/statute-act-number";
import { statuteDisplayLabel } from "@stll/api-contract/statute-display-label";

import type { StatuteListItem } from "@/features/statutes/queries/statutes";

/**
 * The lines of the act cell: the act's name, or its number where it has no
 * name, then the number its badge stands for. Only Czech and Slovak acts are
 * labelled by their number; elsewhere it is the one the badge prints.
 */
export const statuteActLines = (statute: StatuteListItem) => {
  const { subject, identity } = statuteDisplayLabel(statute);
  const name = subject?.trim() || null;
  const { number: ordinal, year } = statuteEliParts(statute.eli);
  const badge = ordinal === null || year === null ? null : `${ordinal}/${year}`;
  const label = identity ?? badge;
  return {
    title: name ?? label ?? statute.eli,
    number: name === null || badge === null ? null : label,
  };
};

type StatuteFindText = (statute: StatuteListItem) => string;

/**
 * The text each statute column shows a find, or null for a column a find
 * cannot reach. Dates and counts are drawn in the reader's locale and a
 * validity as its label, so the stored value is not the string on screen;
 * the filters narrow those instead.
 */
const STATUTE_FIND_TEXT = {
  // Both lines of the cell, each marked on its own.
  act: (statute) => {
    const { title, number } = statuteActLines(statute);
    return [title, number].filter((part) => part !== null).join("\n");
  },
  type: (statute) => statute.documentType ?? "",
  validity: null,
  firstVersion: null,
  amendments: null,
  lastAmended: null,
  citedBy: null,
} as const satisfies Record<StatuteColumnId, StatuteFindText | null>;

export const isFindableStatuteColumn = (column: StatuteColumnId): boolean =>
  STATUTE_FIND_TEXT[column] !== null;

/** What one statute row shows, per column id, for the columns a find reaches. */
export const statuteFindRowText = (
  statute: StatuteListItem,
): ReadonlyMap<string, string> => {
  const text = new Map<string, string>();
  for (const column of STATUTE_COLUMN_IDS) {
    const read = STATUTE_FIND_TEXT[column];
    if (read !== null) {
      text.set(column, read(statute));
    }
  }
  return text;
};
