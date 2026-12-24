import { Result } from "better-result";
import * as v from "valibot";

import { ORGANIZATION_LEAVE_REFUSAL_CODE } from "@stll/api-contract/error";
import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";

import {
  authProviderIdSchema,
  userIdSchema,
  withDescription,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * Pages opened, and command-line clients installed, before a page named its
 * member by header (`page-member.ts`) send the member as an input. It is
 * compared when present, with the answers those callers know, until this date:
 * by then the pages have been loaded again and the clients updated.
 */
export const FORMER_PAGE_INPUTS_END = "2027-01-31";

const formerInput = (field: string) =>
  `Optional since pages name their member by header; accepted until ${FORMER_PAGE_INPUTS_END}. The ${field} from search-history.list.scope. A different signed-in one rejects the request; this never selects another owner.`;

/** The inputs of the search history routes. */
export const formerHistoryScope = {
  expectedOrganizationId: v.optional(
    withDescription(authProviderIdSchema, formerInput("organizationId")),
  ),
  expectedUserId: v.optional(
    withDescription(userIdSchema, formerInput("userId")),
  ),
};
export const formerHistoryScopeQuery = v.object(formerHistoryScope);

type FormerHistoryScope = {
  query: v.InferOutput<typeof formerHistoryScopeQuery>;
  userId: string;
  organizationId: string;
};

/** Compared before encryption, persistence or auditing. */
export const checkFormerHistoryScope = ({
  query: { expectedOrganizationId, expectedUserId },
  userId,
  organizationId,
}: FormerHistoryScope): Result<void, HandlerError> =>
  (expectedUserId ?? userId) === userId &&
  (expectedOrganizationId ?? organizationId) === organizationId
    ? Result.ok()
    : Result.err(
        new HandlerError({
          status: 409,
          code: PAGE_MEMBER_CHANGED_CODE,
          message:
            "Your signed-in scope changed. List history again with search-history.list and use its scope for this mutation.",
        }),
      );

const formerLeaveBody = v.object({
  expectedOrganizationId: authProviderIdSchema,
});

type FormerLeaveBody = { body: unknown; organizationId: string };

/** The organization the person confirmed to leave. A page that names its
 *  member by header sends no body. */
export const checkFormerLeaveBody = ({
  body,
  organizationId,
}: FormerLeaveBody): Result<void, HandlerError> => {
  const confirmed = v.safeParse(formerLeaveBody, body);
  return !confirmed.success ||
    confirmed.output.expectedOrganizationId === organizationId
    ? Result.ok()
    : Result.err(
        new HandlerError({
          status: 409,
          code: ORGANIZATION_LEAVE_REFUSAL_CODE.organizationChanged,
          message:
            "The active organization changed. Reload the page, then try again.",
        }),
      );
};
