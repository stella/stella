import { useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { LinkRow } from "@stll/ui/rows";

import { controlledDialog, frameDialog } from "@/components/frame-dialog";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import type { RateOwner } from "@/lib/workspaces/queries/rate-owner";
import {
  RATE_ROWS,
  RateCardSectionShell,
} from "@/routes/_protected.settings/organization/-components/organization/rate-card-section.pending";

const RateManagementDialog = frameDialog(async () => {
  const module = await import("@/components/billing/rate-management-dialog");
  return { default: module.RateManagementDialog };
}, controlledDialog("billing.rates.rateCards"));

const BillingCodesDialog = frameDialog(async () => {
  const module = await import("@/components/billing/billing-codes-dialog");
  return { default: module.BillingCodesDialog };
}, controlledDialog("billing.codes.teamCodes"));

type OpenEditor = "none" | "rate-cards" | "team-codes";

/**
 * The team's rate cards and billing codes: what prices time in a matter
 * without a default table of its own, and the codes every matter offers.
 */
export const RateCardSection = () => {
  const preview = useTimeBillingPreviewEnabled();
  const canManageRateCards = usePermissions(RATE_ROWS.rateCards.permissions);
  const canManageTeamCodes = usePermissions(RATE_ROWS.teamCodes.permissions);
  const user = useAuthenticatedUser();
  if (!preview || (!canManageRateCards && !canManageTeamCodes)) {
    return null;
  }
  return (
    <RateCardSectionBody
      canManageRateCards={canManageRateCards}
      canManageTeamCodes={canManageTeamCodes}
      key={user.activeOrganizationId}
      organizationId={user.activeOrganizationId}
    />
  );
};

const RateCardSectionBody = ({
  canManageRateCards,
  canManageTeamCodes,
  organizationId,
}: {
  canManageRateCards: boolean;
  canManageTeamCodes: boolean;
  organizationId: string;
}) => {
  const t = useTranslations();
  const [open, setOpen] = useState<OpenEditor>("none");
  const team = {
    scope: RATE_OWNER_SCOPE.ORGANIZATION,
    organizationId,
  } as const satisfies RateOwner;
  const close = (next: boolean) => {
    if (!next) {
      setOpen("none");
    }
  };
  return (
    <RateCardSectionShell>
      {/* The cards load when the editor opens, so the settings page reads
          nothing for a section most visits never open. */}
      {canManageRateCards && (
        <LinkRow
          description={t(RATE_ROWS.rateCards.description)}
          onOpen={() => setOpen("rate-cards")}
          title={t(RATE_ROWS.rateCards.title)}
        />
      )}
      {canManageTeamCodes && (
        <LinkRow
          description={t(RATE_ROWS.teamCodes.description)}
          onOpen={() => setOpen("team-codes")}
          title={t(RATE_ROWS.teamCodes.title)}
        />
      )}
      <OpenRateCardEditor onOpenChange={close} open={open} owner={team} />
    </RateCardSectionShell>
  );
};

const OpenRateCardEditor = ({
  open,
  owner,
  onOpenChange,
}: {
  open: OpenEditor;
  owner: Extract<RateOwner, { scope: typeof RATE_OWNER_SCOPE.ORGANIZATION }>;
  onOpenChange: (open: boolean) => void;
}) => {
  switch (open) {
    case "none":
      return null;
    case "rate-cards":
      return (
        <RateManagementDialog onOpenChange={onOpenChange} open owner={owner} />
      );
    case "team-codes":
      return (
        <BillingCodesDialog onOpenChange={onOpenChange} open owner={owner} />
      );
    default:
      open satisfies never;
      return panic("Unknown rate card editor");
  }
};
