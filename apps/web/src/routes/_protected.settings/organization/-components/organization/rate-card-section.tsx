import { lazy, Suspense, useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import {
  ListItem,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import { SettingsSection } from "@stll/ui/settings";

import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { RATE_OWNER_SCOPE } from "@/lib/workspaces/queries/rate-owner";
import type { RateOwner } from "@/lib/workspaces/queries/rate-owner";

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
      title={t("billing.rates.rates")}
    >
      {canManageRateCards && (
        <TeamRateCardsRow onManage={() => setOpen("rate-cards")} />
      )}
      {canManageTeamCodes && (
        <EditorRow
          description={t("billing.codes.teamCodesDescription")}
          onOpen={() => setOpen("team-codes")}
          title={t("billing.codes.teamCodes")}
        />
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

// The cards load when the editor opens, so the settings page reads nothing
// for a section most visits never open.
const TeamRateCardsRow = ({ onManage }: { onManage: () => void }) => {
  const t = useTranslations();
  return (
    <EditorRow
      description={t("billing.rates.onlyDefaultCardApplies")}
      onOpen={onManage}
      title={t("billing.rates.rateCards")}
    />
  );
};

/** A row that opens its editor: the whole row is the button. */
const EditorRow = ({
  description,
  onOpen,
  title,
}: {
  description: string;
  onOpen: () => void;
  title: string;
}) => (
  <ListItem onClick={onOpen} render={<Button variant="plain" />}>
    <ListItemContent>
      <ListItemTitle>{title}</ListItemTitle>
      <ListItemDescription variant="paragraph">
        {description}
      </ListItemDescription>
    </ListItemContent>
    <DirectionalIcon
      className="text-muted-foreground size-4 shrink-0"
      icon={ChevronRightIcon}
    />
  </ListItem>
);
