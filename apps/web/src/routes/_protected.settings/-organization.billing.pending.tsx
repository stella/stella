import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { PlusIcon } from "@stll/ui/icons";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import { SettingsSection } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import { RateCardSectionPending } from "@/routes/_protected.settings/organization/-components/organization/rate-card-section.pending";
import { TimePolicyCardPending } from "@/routes/_protected.settings/organization/-components/organization/time-policy-card.pending";

export const BillingSettingsShell = ({ children }: { children: ReactNode }) => (
  <>
    <SettingsPageHeader page="/settings/organization/billing" />
    {children}
  </>
);

export const SellerProfilesCardShell = ({
  action,
  children,
}: {
  action: ReactNode;
  children: ReactNode;
}) => (
  <SettingsSection
    action={action}
    description={
      <PendingText
        barClassName="w-64"
        id="billing.sellerProfiles.description"
      />
    }
    title={
      <PendingText barClassName="w-28" id="billing.sellerProfiles.title" />
    }
  >
    {children}
  </SettingsSection>
);

export const VatRatesCardShell = ({
  action,
  children,
}: {
  action: ReactNode;
  children: ReactNode;
}) => (
  <SettingsSection
    action={action}
    description={
      <PendingText barClassName="w-56" id="billing.vatRates.description" />
    }
    title={<PendingText barClassName="w-20" id="billing.vatRates.title" />}
  >
    {children}
  </SettingsSection>
);

/** Most countries have a standard rate and a reduced one. */
export const VatRateRowsPending = () => (
  <>
    <ListItemSkeleton index={0} />
    <ListItemSkeleton index={1} />
  </>
);

export const NumberSeriesCardShell = ({
  action,
  children,
}: {
  action: ReactNode;
  children: ReactNode;
}) => (
  <SettingsSection
    action={action}
    description={
      <PendingText barClassName="w-64" id="billing.numberSeries.description" />
    }
    title={<PendingText barClassName="w-28" id="billing.numberSeries.title" />}
  >
    {children}
  </SettingsSection>
);

export const NumberSeriesRowsPending = () => <ListItemSkeleton index={0} />;

export const BillingSettingsPending = framePendingView(() => (
  <SettingsPagePending area="organization">
    <BillingSettingsShell>
      <SellerProfilesCardShell
        action={
          <ButtonFace size="sm" variant="ghost">
            <PlusIcon />
            <PendingText id="billing.sellerProfiles.add" />
          </ButtonFace>
        }
      >
        <ListItemSkeleton index={0} />
      </SellerProfilesCardShell>
      <RateCardSectionPending />
      <VatRatesCardShell
        action={
          <ButtonFace size="sm" variant="ghost">
            <PlusIcon />
            <PendingText id="billing.vatRates.add" />
          </ButtonFace>
        }
      >
        <VatRateRowsPending />
      </VatRatesCardShell>
      <NumberSeriesCardShell
        action={
          <ButtonFace size="sm" variant="ghost">
            <PlusIcon />
            <PendingText id="billing.numberSeries.add" />
          </ButtonFace>
        }
      >
        <NumberSeriesRowsPending />
      </NumberSeriesCardShell>
      <TimePolicyCardPending />
    </BillingSettingsShell>
  </SettingsPagePending>
));
