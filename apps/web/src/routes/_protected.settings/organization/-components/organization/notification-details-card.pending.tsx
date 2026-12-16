import { FaceLabelPending, SwitchFace } from "@stll/ui/control-face";

import { PendingText } from "@/components/pending-text";

/*
 * The organization's notification details card
 * (`./notification-details-card.tsx`): one switch row that keeps details out
 * of notification emails and push alerts. While the organization's settings
 * load, and in the General page's pending phase, it is this face: the row's
 * title, a bar for its description and the switch.
 */
export const OrganizationNotificationDetailsCardPending = () => (
  <ul
    aria-hidden="true"
    className="bg-card ring-border flex flex-col overflow-hidden rounded-xl shadow-xs/5 ring-1"
  >
    <li className="flex min-h-14 items-center gap-3 px-4 py-3">
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="text-sm font-medium">
          <PendingText
            barClassName="w-40"
            id="settings.organization.notificationDetails.title"
          />
        </span>
        <FaceLabelPending className="w-72 max-w-full" />
      </span>
      <SwitchFace />
    </li>
  </ul>
);
