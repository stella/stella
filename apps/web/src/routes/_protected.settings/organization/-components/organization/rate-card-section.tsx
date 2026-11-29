import { lazy, Suspense, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import type { RateOwner } from "@/lib/workspaces/queries/rate-owner";
import { rateTablesOptions } from "@/lib/workspaces/queries/rates";

const RateManagementDialog = lazy(async () => {
  const module = await import("@/components/billing/rate-management-dialog");
  return { default: module.RateManagementDialog };
});

const BillingCodesDialog = lazy(async () => {
  const module = await import("@/components/billing/billing-codes-dialog");
  return { default: module.BillingCodesDialog };
});

type OpenEditor = "none" | "rate-cards" | "team-codes";

/**
 * The team's rate cards and billing codes: what prices time in a matter
 * without a default table of its own, and the codes every matter offers.
 */
export const RateCardSection = () => {
  const preview = useTimeBillingPreviewEnabled();
  // Reading a card or the team's codes shows money, like a matter's rates.
  const canManageRateCards = usePermissions({
    billing: ["read"],
    rate: ["read", "create"],
  });
  const canManageTeamCodes = usePermissions({
    billing: ["read"],
    rate: ["read"],
    billingCode: ["create"],
    organizationSettings: ["update"],
  });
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
    <SettingsSection
      description={t("billing.rates.rateCardSectionDescription")}
      title={t("billing.rates.rateCard")}
    >
      {canManageRateCards && (
        <TeamRateCardsRow onManage={() => setOpen("rate-cards")} owner={team} />
      )}
      {canManageTeamCodes && (
        <SettingsRow
          description={t("billing.codes.teamCodesDescription")}
          title={t("billing.codes.teamCodes")}
        >
          <Button onClick={() => setOpen("team-codes")} variant="outline">
            {t("billing.codes.manageCodes")}
          </Button>
        </SettingsRow>
      )}
      <Suspense fallback={null}>
        <OpenRateCardEditor onOpenChange={close} open={open} owner={team} />
      </Suspense>
    </SettingsSection>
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

const TeamRateCardsRow = ({
  owner,
  onManage,
}: {
  owner: RateOwner;
  onManage: () => void;
}) => {
  const t = useTranslations();
  const view = queryView(useQuery(rateTablesOptions(owner)));
  const defaultCard =
    view.type === "items"
      ? view.items.find((card) => card.isDefault)?.name
      : undefined;
  const loadedDescription =
    defaultCard === undefined
      ? t("billing.rates.noRateCards")
      : t("billing.rates.defaultRateCard", { cardName: defaultCard });
  // Pending and failed reads say nothing here; the footer reports a failure.
  const description =
    view.type === "items" || view.type === "empty"
      ? loadedDescription
      : undefined;
  return (
    <SettingsRow
      description={description}
      footer={<QueryViewFeedback view={view} />}
      title={t("billing.rates.rateCards")}
    >
      <Button onClick={onManage} variant="outline">
        {t("billing.rates.manageRateCards")}
      </Button>
    </SettingsRow>
  );
};
