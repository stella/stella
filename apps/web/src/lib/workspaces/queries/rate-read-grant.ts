import type { OrganizationRoleName } from "@stll/auth-model";
import {
  BILLING_MATTER_READ_PERMISSION,
  memberHasPermissions,
} from "@stll/permissions";

const RATE_READ_GRANT: unique symbol = Symbol("rate-read-grant");

/**
 * Proof that the signed-in member may read rates. The symbol stays in this
 * module, so only `rateReadGrantFor` can make one and a rate lookup cannot be
 * built without asking.
 */
export type RateReadGrant = { readonly [RATE_READ_GRANT]: true };

type RateReader = { role: OrganizationRoleName; billingAccess: boolean };

export const rateReadGrantFor = ({
  role,
  billingAccess,
}: RateReader): RateReadGrant | null =>
  memberHasPermissions({
    role,
    billingAccess,
    permissions: BILLING_MATTER_READ_PERMISSION,
  })
    ? { [RATE_READ_GRANT]: true }
    : null;
