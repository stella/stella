import { BillingSettingsShell } from "./-organization.billing.pending";
import { NumberSeriesCard } from "./organization/-components/organization/number-series-card";
import { RateCardSection } from "./organization/-components/organization/rate-card-section";
import { SellerProfilesCard } from "./organization/-components/organization/seller-profiles-card";
import { TimePolicyCard } from "./organization/-components/organization/time-policy-card";
import { VatRatesCard } from "./organization/-components/organization/vat-rates-card";

/** Who invoices, at what price, tax and number, then the rules for recording time:
 *  the one part that is saved as a whole, so its button ends the page. */
export const BillingSettingsPage = () => (
  <BillingSettingsShell>
    <SellerProfilesCard />
    <RateCardSection />
    <VatRatesCard />
    <NumberSeriesCard />
    <TimePolicyCard />
  </BillingSettingsShell>
);
