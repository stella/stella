import {
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
import type { PageMember } from "@stll/api-contract/page-member";

// The member this page last read. A session read that finds nobody leaves it:
// the page may still hold what that member typed. A visitor who never signed
// in has no session to lose.
let pageMember: PageMember | null = null;

export const readPageMember = (): PageMember | null => pageMember;

export const setPageMember = (member: PageMember | null): void => {
  pageMember = member;
};

export const isSameMember = (
  one: PageMember | null,
  other: PageMember | null,
): boolean =>
  one?.userId === other?.userId &&
  one?.organizationId === other?.organizationId;

/**
 * The headers by which a request names its member. `sessionFetch` adds the
 * page's; work that can outlast its page names the member it was started for.
 */
export const pageMemberHeaders = ({
  userId,
  organizationId,
}: PageMember): Record<string, string> => ({
  [PAGE_USER_HEADER]: userId,
  ...(organizationId === null
    ? {}
    : { [PAGE_ORGANIZATION_HEADER]: organizationId }),
});
