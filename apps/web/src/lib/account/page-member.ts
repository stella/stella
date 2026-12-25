import {
  PAGE_ORGANIZATION_HEADER,
  PAGE_USER_HEADER,
} from "@stll/api-contract/page-member";
import type { PageMember } from "@stll/api-contract/page-member";

export const isSameMember = (
  one: PageMember | null,
  other: PageMember | null,
): boolean =>
  one?.userId === other?.userId &&
  one?.organizationId === other?.organizationId;

/** The headers by which `sessionFetch` names the document's member. */
export const pageMemberHeaders = ({
  userId,
  organizationId,
}: PageMember): Record<string, string> => ({
  [PAGE_USER_HEADER]: userId,
  ...(organizationId === null
    ? {}
    : { [PAGE_ORGANIZATION_HEADER]: organizationId }),
});
