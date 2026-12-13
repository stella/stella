import type { MatterVisibility } from "@stll/api-contract/matter-visibility";
import {
  SHAREPOINT_ACCESS_POLICIES,
  SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE,
  type SharepointAccessPolicy,
} from "@stll/api-contract/sharepoint-access";

import type { TranslationKey } from "@/i18n/types";
import { APIError } from "@/lib/errors/api";

/** The API refused because the member has not confirmed who will read the files. */
export const isSharepointAccessWarningRefusal = (error: unknown): boolean =>
  APIError.is(error) &&
  error.code === SHAREPOINT_ACCESS_WARNING_UNCONFIRMED_CODE;

/** Who the matter's visibility lets in, said before the names. */
export const SHAREPOINT_ACCESS_AUDIENCE = {
  all_members: "sharepoint.accessWarning.audience.allMembers",
  admins_and_assigned: "sharepoint.accessWarning.audience.adminsAndAssigned",
  assigned_only: "sharepoint.accessWarning.audience.assignedOnly",
} as const satisfies Record<MatterVisibility, TranslationKey>;

export const SHAREPOINT_ACCESS_POLICY_LABELS = {
  off: "sharepoint.admin.accessPolicy.off",
  warn: "sharepoint.admin.accessPolicy.warn",
} as const satisfies Record<SharepointAccessPolicy, TranslationKey>;

export const isSharepointAccessPolicy = (
  value: unknown,
): value is SharepointAccessPolicy =>
  SHAREPOINT_ACCESS_POLICIES.some((policy) => policy === value);

/** How many names the confirmation lists before it counts the rest. */
const SHAREPOINT_ACCESS_NAMES_SHOWN = 8;

type ReadersPreview<TReader> = { shown: readonly TReader[]; more: number };

/** The first names to list, and how many more there are. */
export const sharepointReadersPreview = <TReader>(
  readers: readonly TReader[],
  limit: number = SHAREPOINT_ACCESS_NAMES_SHOWN,
): ReadersPreview<TReader> => {
  // One leftover name takes the line "and 1 other" would.
  const shown = readers.length <= limit + 1 ? readers : readers.slice(0, limit);
  return { shown, more: readers.length - shown.length };
};
