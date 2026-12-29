import type { ReactNode } from "react";

import { SwitchFace } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * Billing drafts (`BillingDraftsCard`), beside their pending phase: the
 * switch's row, then whose guideline files are chosen and the files. The live
 * section puts its switch, client picker and files in; the pending phase the
 * switch's face, off, while the configuration is read.
 */

/** Names the switch's row (`settingsRowIds`). */
export const BILLING_DRAFTS_ROW_ID = "ai-billing-drafts";

/** The switch's row in both phases. */
export const BillingDraftsSwitchFrame = ({
  children,
}: {
  /** The switch, or its face. */
  children: ReactNode;
}) => (
  <SettingsRow
    description={
      <PendingText
        barClassName="w-48"
        id="settings.organization.billingDrafts.consent"
      />
    }
    id={BILLING_DRAFTS_ROW_ID}
    interaction="label"
    title={
      <PendingText
        barClassName="w-32"
        id="settings.organization.billingDrafts.toggle"
      />
    }
  >
    {children}
  </SettingsRow>
);

/** The section's rows while its configuration is read. */
export const BillingDraftsControlsPending = () => (
  <BillingDraftsSwitchFrame>
    <SwitchFace />
  </BillingDraftsSwitchFrame>
);
