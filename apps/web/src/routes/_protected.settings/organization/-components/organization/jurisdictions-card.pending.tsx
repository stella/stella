import type { ReactNode } from "react";

import { FaceLabelPending, FieldTriggerFace } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * The practice jurisdictions (`./jurisdictions-card.tsx`): one row with the
 * chosen countries in a field that opens the picker. While the
 * organization's settings load, and in the General page's pending phase, it
 * is `OrganizationJurisdictionsCardPending`, the field's face.
 */

/** The row in both phases. */
export const OrganizationJurisdictionsRow = ({
  children,
}: {
  /** The field that opens the picker, or its face. */
  children: ReactNode;
}) => (
  <SettingsRow
    control="fill"
    description={
      <PendingText
        barClassName="w-72 max-w-full"
        id="settings.organization.practiceJurisdictionsDescription"
      />
    }
    title={
      <PendingText
        barClassName="w-24"
        id="settings.organization.practiceJurisdictions"
      />
    }
  >
    <div className="w-64 max-w-full">{children}</div>
  </SettingsRow>
);

/** The row while the organization's jurisdictions are on their way. */
export const OrganizationJurisdictionsCardPending = () => (
  <OrganizationJurisdictionsRow>
    <FieldTriggerFace>
      <FaceLabelPending className="w-24" />
    </FieldTriggerFace>
  </OrganizationJurisdictionsRow>
);
