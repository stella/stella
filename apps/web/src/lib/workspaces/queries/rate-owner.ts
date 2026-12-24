import { panic } from "better-result";

import type {
  BillingCodeScope,
  RateTableScope,
} from "@stll/api-contract/billing";

import type { RateCardReadGrant } from "@/lib/organization/permissions/permission-grant";

export const RATE_OWNER_SCOPE = {
  MATTER: "matter",
  ORGANIZATION: "organization",
  CLIENT: "client",
} as const satisfies Record<string, RateTableScope>;

type MissingRateOwnerScope = Exclude<
  RateTableScope,
  (typeof RATE_OWNER_SCOPE)[keyof typeof RATE_OWNER_SCOPE]
>;
true satisfies MissingRateOwnerScope extends never ? true : never;

/**
 * Who owns a rate table, with what identifies it: one matter, the team
 * (organization) or one client. A time entry's rate comes from the matter's
 * default table, then its client's default card, then the team's.
 */
export type RateOwner =
  | { scope: typeof RATE_OWNER_SCOPE.MATTER; workspaceId: string }
  | { scope: typeof RATE_OWNER_SCOPE.ORGANIZATION; organizationId: string }
  | {
      scope: typeof RATE_OWNER_SCOPE.CLIENT;
      organizationId: string;
      clientId: string;
    };

/** A firm or client table: the rate-cards API owns it. */
export type RateCardOwner = Exclude<
  RateOwner,
  { scope: typeof RATE_OWNER_SCOPE.MATTER }
>;

/** Who owns a billing code: one matter, or the team. Clients have none. */
export type BillingCodeListOwner = Extract<
  RateOwner,
  { scope: BillingCodeScope }
>;

/**
 * Whose billing codes to list. Any member lists a matter's; the team's own
 * list is part of its rate cards, and is read with their grant.
 */
export type BillingCodeSource =
  | Extract<BillingCodeListOwner, { scope: typeof RATE_OWNER_SCOPE.MATTER }>
  | (Extract<
      BillingCodeListOwner,
      { scope: typeof RATE_OWNER_SCOPE.ORGANIZATION }
    > & { grant: RateCardReadGrant });

/**
 * The owner whose code list a rate line of `owner` picks from: a matter's
 * list holds its own codes and the team's; a card names only team codes.
 */
export const activityCodeOwnerFor = (
  owner: RateOwner,
  grant: RateCardReadGrant,
): BillingCodeSource => {
  switch (owner.scope) {
    case RATE_OWNER_SCOPE.MATTER:
      return owner;
    case RATE_OWNER_SCOPE.ORGANIZATION:
    case RATE_OWNER_SCOPE.CLIENT:
      return {
        scope: RATE_OWNER_SCOPE.ORGANIZATION,
        organizationId: owner.organizationId,
        grant,
      };
    default:
      owner satisfies never;
      return panic("Unknown rate owner scope");
  }
};
