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
  title,
  children,
}: {
  title?: ReactNode;
  /** The field that opens the picker, or its face. */
  children: ReactNode;
}) => (
  <SettingsRow
    control="value"
    footer={
      <div className="text-muted-foreground flex flex-col gap-1 text-xs">
        <span>
          <PendingText
            barClassName="w-52 max-w-full"
            id="settings.organization.practiceJurisdictionsDescription"
          />
        </span>
      </div>
    }
    title={
      title ?? (
        <PendingText
          barClassName="w-24"
          id="settings.organization.practiceCountries"
        />
      )
    }
  >
    {children}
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
