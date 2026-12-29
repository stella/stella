import type { ReactNode } from "react";

import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import { SettingsFoldLine } from "@/routes/_protected.settings/-components/settings-fold.pending";

/** One action's row: its line, then the action. */
export const OrganizationDangerZoneRow = ({
  action,
  title,
  description,
}: {
  title:
    | "settings.organization.accessSummary"
    | "settings.organization.organizationData";
  description:
    | "settings.organization.leaveSummary"
    | "settings.organization.deleteSummary";
  /** The action's button, or its face. */
  action: ReactNode;
}) => (
  <SettingsRow
    title={<PendingText barClassName="w-24" id={title} />}
    description={
      <PendingText barClassName="w-96 max-w-full" id={description} />
    }
  >
    {action}
  </SettingsRow>
);

export const OrganizationDangerZonePending = ({
  isOwner,
}: {
  isOwner: boolean;
}) => (
  <SettingsFoldLine>
    <PendingText
      barClassName="w-48"
      id={
        isOwner
          ? "settings.organization.leaveOrDelete"
          : "settings.organization.leaveOnly"
      }
    />
  </SettingsFoldLine>
);
