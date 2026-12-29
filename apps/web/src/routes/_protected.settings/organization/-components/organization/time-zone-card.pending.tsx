import type { ReactNode } from "react";

import { FaceLabelPending, FieldTriggerFace } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * The organization's time zone (`./time-zone-card.tsx`): one row with the
 * picker at its end. While the organization's settings load, and in the
 * General page's pending phase, it is `OrganizationTimeZoneCardPending`, the
 * picker's trigger face with a bar where the zone will be.
 */

/** The row in both phases. */
export const OrganizationTimeZoneRow = ({
  title,
  children,
}: {
  title?: ReactNode;
  /** The picker, which names itself, or its face. */
  children: ReactNode;
}) => (
  <SettingsRow
    control="value"
    title={
      title ?? (
        <PendingText
          barClassName="w-20"
          id="settings.organization.timeZone.title"
        />
      )
    }
  >
    {children}
  </SettingsRow>
);

/** The row while the organization's settings are on their way. */
export const OrganizationTimeZoneCardPending = () => (
  <OrganizationTimeZoneRow>
    <FieldTriggerFace>
      <FaceLabelPending className="w-48" />
    </FieldTriggerFace>
  </OrganizationTimeZoneRow>
);
