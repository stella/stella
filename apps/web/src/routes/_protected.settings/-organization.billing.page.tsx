import { BillingSettingsShell } from "./-organization.billing.pending";
import { RateCardSection } from "./organization/-components/organization/rate-card-section";
import { SellerProfilesCard } from "./organization/-components/organization/seller-profiles-card";

export const BillingSettingsPage = () => (
  <BillingSettingsShell>
    <SellerProfilesCard />
    <RateCardSection />
  </BillingSettingsShell>
);
