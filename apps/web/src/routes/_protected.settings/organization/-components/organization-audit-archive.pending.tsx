import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * The activity-log archive (`./organization-audit-archive.tsx`): one line on
 * why an owner keeps one, over the archive's state. The archive renders
 * `OrganizationAuditArchiveFrame` with its state; while that state is read,
 * the danger zone shows `OrganizationAuditArchivePending`, the line over the
 * face of the request action an organization without an archive gets.
 */

/** The archive's row in both phases: the line over its state, and its action
 *  at the end. */
export const OrganizationAuditArchiveFrame = ({
  action,
  children,
}: {
  /** What the state offers next, or that button's face. */
  action?: ReactNode;
  /** The archive's state: its progress, or what became of it. */
  children?: ReactNode;
}) => (
  <SettingsRow
    title={
      <PendingText barClassName="w-32" id="settings.organization.activityLog" />
    }
    description={
      <PendingText
        barClassName="w-80 max-w-full"
        id="settings.organization.archiveSummary"
      />
    }
    footer={children}
  >
    {action}
  </SettingsRow>
);

/** The archive while its state is read. */
export const OrganizationAuditArchivePending = () => (
  <OrganizationAuditArchiveFrame
    action={
      <ButtonFace size="default" variant="outline">
        <FaceLabelPending className="w-32" />
      </ButtonFace>
    }
  />
);
