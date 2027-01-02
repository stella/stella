import { useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";

import { MCP_HANDOFF_STEP_UP_REQUIRED } from "@stll/api-contract/mcp-web-handoff";
import { PROFESSIONAL_USE_REQUIRED_CODE } from "@stll/api-contract/professional-use";
import {
  ORGANIZATION_SIGN_IN_REQUIRED_CODE,
  SSO_SIGN_IN_REQUIRED_CODE,
} from "@stll/api-contract/sso-entry";
import { TWO_FACTOR_SETUP_REQUIRED_CODE } from "@stll/api-contract/two-factor-policy";

import { APIError } from "@/lib/errors/api";
import { isMissingResourceError } from "@/lib/errors/route-resource";

/**
 * Refusals that ask the person for a step and say nothing of the resource. A
 * code missing here hides an answer until the next good read; it never shows
 * one that was withdrawn.
 */
const PERSON_STEP_CODES: ReadonlySet<string | undefined> = new Set([
  MCP_HANDOFF_STEP_UP_REQUIRED,
  ORGANIZATION_SIGN_IN_REQUIRED_CODE,
  PROFESSIONAL_USE_REQUIRED_CODE,
  SSO_SIGN_IN_REQUIRED_CODE,
  TWO_FACTOR_SETUP_REQUIRED_CODE,
]);

/**
 * Which answer of a query a later read withdrew: its resource is gone or closed
 * to the reader. The answer itself stays cached, because pages that suspend on
 * the same query would otherwise fail with work open in them.
 */
const withdrawnAnswers = new WeakMap<WeakKey, number>();

/**
 * Called by the app's query cache for every read that failed, and by whoever
 * writes a refusal into a query without a read.
 */
export const noteWithdrawnAnswer = (
  error: unknown,
  query: { readonly state: { readonly dataUpdateCount: number } },
): void => {
  const isPersonStep = APIError.is(error) && PERSON_STEP_CODES.has(error.code);
  if (isMissingResourceError(error) && !isPersonStep) {
    withdrawnAnswers.set(query, query.state.dataUpdateCount);
  }
};

type VisibleQuery<TData> = { data: TData | undefined; error: unknown };

/**
 * What a view may still show of a query. The last answer survives a lost
 * connection or a server error. Once withdrawn it stays hidden, whatever fails
 * next and however often the view opens, until a read succeeds.
 */
export const useVisibleData = <TData>(
  queryKey: QueryKey,
  { data, error }: VisibleQuery<TData>,
): TData | undefined => {
  const query = useQueryClient()
    .getQueryCache()
    .find({ exact: true, queryKey });
  return error !== null &&
    query !== undefined &&
    withdrawnAnswers.get(query) === query.state.dataUpdateCount
    ? undefined
    : data;
};
