import { useInfiniteQuery, useQuery } from "@tanstack/react-query";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { numberSeriesOptions } from "@/lib/organization/number-series";
import { sellerProfilesOptions } from "@/lib/organization/seller-profiles";
import { vatRatesOptions } from "@/lib/organization/vat-rates";
import { queryView } from "@/lib/query-view.logic";
import { organizationSettingsOptions } from "@/queries/organization-settings";

import {
  BillingSettingsPending,
  BillingSettingsShell,
} from "./-organization.billing.pending";
import { NumberSeriesCard } from "./organization/-components/organization/number-series-card";
import { RateCardSection } from "./organization/-components/organization/rate-card-section";
import { SellerProfilesCard } from "./organization/-components/organization/seller-profiles-card";
import { TimePolicyCard } from "./organization/-components/organization/time-policy-card";
import { VatRatesCard } from "./organization/-components/organization/vat-rates-card";

/** Who invoices, at what price, tax and number, then the rules for recording time:
 *  the one part that is saved as a whole, so its button ends the page. */
export const BillingSettingsPage = () => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  // The cards stand one under another, each as long as its list, so none is
  // drawn before all are read. Each card reports its own failure.
  const views = [
    queryView(useInfiniteQuery(sellerProfilesOptions(organizationId))),
    queryView(useInfiniteQuery(vatRatesOptions(organizationId))),
    queryView(useInfiniteQuery(numberSeriesOptions(organizationId))),
    queryView(
      useQuery(organizationSettingsOptions({ organizationId, userId })),
    ),
  ];
  if (views.some(({ type }) => type === "pending")) {
    return <BillingSettingsPending />;
  }
  return (
    <BillingSettingsShell>
      <SellerProfilesCard />
      <RateCardSection />
      <VatRatesCard />
      <NumberSeriesCard />
      <TimePolicyCard />
    </BillingSettingsShell>
  );
};
