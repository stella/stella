import type { ReactNode } from "react";

import { SwitchFace } from "@stll/ui/control-face";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * The organization's notification details setting
 * (`./notification-details-card.tsx`): one switch row that keeps details out
 * of notification emails and push alerts. While the organization's settings
 * load, and in the General page's pending phase, the switch is its face.
 */

const ROW_ID = "organization-notification-details";
export const NOTIFICATION_DETAILS_ROW_IDS = settingsRowIds(ROW_ID);

/** The row in both phases. */
export const OrganizationNotificationDetailsRow = ({
  children,
}: {
  /** The switch, or its face. */
  children: ReactNode;
}) => (
  <SettingsRow
    description={
      <PendingText
        barClassName="w-80 max-w-full"
        id="settings.organization.notificationDetails.description"
      />
    }
    id={ROW_ID}
    interaction="label"
    title={
      <PendingText
        barClassName="w-40"
        id="settings.organization.notificationDetails.title"
      />
    }
  >
    {children}
  </SettingsRow>
);

/** The row while the organization's settings are on their way. */
export const OrganizationNotificationDetailsCardPending = () => (
  <OrganizationNotificationDetailsRow>
    <SwitchFace />
  </OrganizationNotificationDetailsRow>
);
