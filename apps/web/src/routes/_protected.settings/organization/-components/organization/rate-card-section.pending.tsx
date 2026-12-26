import type { ReactNode } from "react";

import type { PermissionInput } from "@stll/permissions";
import { RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { usePendingCache } from "@/components/pending-cache";
import { useRowsLabel } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";

/*
 * The team's rates (`./rate-card-section.tsx`): each row opens its editor. The
 * page draws the rows live, the pending phase at rest, and both offer a row for
 * the same permissions.
 */

type RateRow = {
  title: PendingTextKey;
  description: PendingTextKey;
  /** Reading a card or the team's codes shows money, like a matter's rates. */
  permissions: PermissionInput;
};

export const RATE_ROWS = {
  rateCards: {
    title: "billing.rates.rateCards",
    description: "billing.rates.onlyDefaultCardApplies",
    permissions: { billing: ["read"], rate: ["read", "create"] },
  },
  teamCodes: {
    title: "billing.codes.teamCodes",
    description: "billing.codes.teamCodesDescription",
    permissions: {
      billing: ["read"],
      rate: ["read"],
      billingCode: ["create"],
      organizationSettings: ["update"],
    },
  },
} satisfies Record<"rateCards" | "teamCodes", RateRow>;

export const RateCardSectionShell = ({ children }: { children: ReactNode }) => {
  const label = useRowsLabel();
  return (
    <RowsSection
      description={label("billing.rates.rateCardSectionDescription")}
      title={label("billing.rates.rates")}
    >
      {children}
    </RowsSection>
  );
};

/** The rates before the page mounts, by the role the cache holds. */
export const RateCardSectionPending = () => {
  const label = useRowsLabel();
  const queryClient = usePendingCache();
  const rows =
    queryClient === null
      ? []
      : Object.values(RATE_ROWS).filter(({ permissions }) =>
          cachedRoleGrants(queryClient, permissions),
        );
  return rows.length === 0 ? null : (
    <RateCardSectionShell>
      {rows.map(({ description, title }) => (
        <RowsSkeleton
          control="link"
          description={label(description)}
          key={title}
          title={label(title)}
        />
      ))}
    </RateCardSectionShell>
  );
};
