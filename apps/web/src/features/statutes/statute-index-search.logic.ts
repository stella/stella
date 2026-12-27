import { panic } from "better-result";

import { statuteListSortIsBounded } from "@stll/api-contract/statute-list-sort";
import { readStatuteQueryScope } from "@stll/api-contract/statute-query-capability";
import {
  parseStatuteQuery,
  type StatuteQueryIntent,
} from "@stll/api-contract/statute-query-intent";

import type { StatutesIndexSearch } from "@/features/statutes/statute-index-search.schema";

/** What an entry asks for in this jurisdiction. */
export const readStatuteIntent = (
  country: string,
  q: string | undefined,
): StatuteQueryIntent => {
  if (q === undefined) {
    return { type: "empty" };
  }
  const scope = readStatuteQueryScope(country);
  switch (scope.type) {
    case "supported":
      return parseStatuteQuery(scope.country, q);
    case "unsupported":
      // Without an act grammar the entry can still match titles, so it is
      // searched as text rather than refused.
      return { type: "text", text: q };
    default: {
      scope satisfies never;
      return panic(`Unhandled statute query scope: ${String(scope)}`);
    }
  }
};

type ChangeStatutesIndexQueryOptions = {
  country: string;
  previous: StatutesIndexSearch;
  query: string;
};

/**
 * Full-text has no validity or publication year filter; queries invalidate
 * list cursors. A column order lasts only while a year bounds the list, so
 * every change that drops the year drops the order with it.
 */
export const changeStatutesIndexQuery = ({
  country,
  previous,
  query,
}: ChangeStatutesIndexQueryOptions): StatutesIndexSearch => {
  const q = query.trim() || undefined;
  const intent = readStatuteIntent(country, q);
  const year = intent.type === "text" ? undefined : previous.year;
  return {
    page: undefined,
    pageSize: previous.pageSize,
    ...(previous.asOf === undefined ? {} : { asOf: previous.asOf }),
    q,
    type: previous.type,
    year,
    validity: intent.type === "text" ? undefined : previous.validity,
    order: statuteListSortIsBounded({ year }) ? previous.order : undefined,
  };
};
