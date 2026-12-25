import { APIError } from "@better-auth/core/error";
import { getSessionFromCtx } from "better-auth/api";
import { Result } from "better-result";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
import type { PageMember } from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_FOR_PAGE_READ,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";

import type { RequestContext } from "@/api/http/context";
import { status } from "@/api/http/status";
import { comparedForPage } from "@/api/lib/auth/page-comparison";

/**
 * A page names the member it shows (`@stll/api-contract/page-member`). The
 * session decides who a request runs as; a page that shows somebody else is
 * refused before anything runs. It never selects the member.
 */

export const PAGE_MEMBER_REJECTION_BODY = {
  code: PAGE_MEMBER_CHANGED_CODE,
  message:
    "Another organization or account is now open in this browser. Open this page's organization again, or reload the page.",
} as const;

/** Whether the request names the member its page shows. */
const namesPageMember = (headers: Headers): boolean =>
  headers.has(PAGE_USER_HEADER) || headers.has(PAGE_ORGANIZATION_HEADER);

/** Whether the page shows another account than the session's. */
export const pageShowsAnotherUser = (
  headers: Headers,
  { userId }: Pick<PageMember, "userId">,
): boolean => {
  const shown = headers.get(PAGE_USER_HEADER);
  return shown !== null && shown !== userId;
};

/** Whether the page shows another account or organization than the session's. */
export const pageShowsAnotherMember = (
  headers: Headers,
  member: PageMember,
): boolean => {
  const shown = headers.get(PAGE_ORGANIZATION_HEADER);
  return (
    pageShowsAnotherUser(headers, member) ||
    (shown !== null && shown !== member.organizationId)
  );
};

/**
 * The answer to a page that shows another member, before anything ran. It says
 * whether the route only reads, which its method does not: a search is a POST.
 */
export const refusePageMember = ({
  routeEntry,
  set,
}: Pick<RequestContext, "routeEntry" | "set">) => {
  set.headers[SESSION_REFUSED_HEADER] =
    routeEntry?.definition.config.effect === "read"
      ? SESSION_REFUSED_FOR_PAGE_READ
      : SESSION_REFUSED_FOR_PAGE;
  return status(412, PAGE_MEMBER_REJECTION_BODY);
};

/**
 * Holds the auth endpoints to the page's member, as the product's own routes
 * are held: each by what it acts on (`page-comparison.ts`).
 */
export const requirePageMember = async (
  ctx: Parameters<typeof getSessionFromCtx>[0],
): Promise<Result<void, APIError>> => {
  const { headers } = ctx;
  const compared = comparedForPage(ctx.path);
  if (headers === undefined || compared === null || !namesPageMember(headers)) {
    return Result.ok();
  }
  const current = await getSessionFromCtx(ctx);
  if (current === null) {
    return Result.ok();
  }
  const active: unknown = current.session["activeOrganizationId"];
  const member = {
    userId: current.user.id,
    organizationId: typeof active === "string" ? active : null,
  };
  const isPageElsewhere =
    compared === "member"
      ? pageShowsAnotherMember(headers, member)
      : pageShowsAnotherUser(headers, member);
  return isPageElsewhere
    ? Result.err(
        new APIError("PRECONDITION_FAILED", PAGE_MEMBER_REJECTION_BODY, {
          [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE,
        }),
      )
    : Result.ok();
};
