import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { SettingsSection } from "@stll/ui/settings";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { OrganizationCitationStyleCardPending } from "@/features/organization/components/citation-style-card.pending";
import { cachedRoleGrants } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPageHeader } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";
import { OrganizationDangerZonePending } from "@/routes/_protected.settings/organization/-components/organization-danger-zone.pending";
import { CopyControlFace } from "@/routes/_protected.settings/organization/-components/organization/copy-control-face.pending";
import { OrganizationDataBoxesCardPending } from "@/routes/_protected.settings/organization/-components/organization/data-boxes-card.pending";
import { IdentifierRowPending } from "@/routes/_protected.settings/organization/-components/organization/identifier-panel.pending";
import { OrganizationJurisdictionsCardPending } from "@/routes/_protected.settings/organization/-components/organization/jurisdictions-card.pending";
import { OrganizationNotificationDetailsCardPending } from "@/routes/_protected.settings/organization/-components/organization/notification-details-card.pending";
import { OrganizationProfileCardPending } from "@/routes/_protected.settings/organization/-components/organization/profile-card.pending";
import { OrganizationTimeZoneCardPending } from "@/routes/_protected.settings/organization/-components/organization/time-zone-card.pending";

/*
 * The organization's General page, drawn by both phases: who the
 * organization is (its logo, name, handle, letterhead and id) on one surface
 * under the page's title, then where it practises, its notifications, its
 * data boxes and the danger zone. The page fills the slots with the live
 * rows; the pending phase with their faces, so each row that loads lands in
 * its own box.
 */

type OrganizationGeneralPageShellProps = {
  /** The logo's and the name's rows. */
  profile: ReactNode;
  /** The handle's row. */
  slug: ReactNode;
  /** The organization id's row. */
  organizationId: ReactNode;
  jurisdictions: ReactNode;
  citationStyle: ReactNode;
  timeZone: ReactNode;
  /** Whether notification emails and alerts name what they are about. */
  notificationDetails: ReactNode;
  letterhead: ReactNode;
  dataBoxes: ReactNode;
  dangerZone: ReactNode;
};

/** The General page's layout, in both phases. */
export const OrganizationGeneralPageShell = ({
  citationStyle,
  dangerZone,
  dataBoxes,
  jurisdictions,
  letterhead,
  notificationDetails,
  organizationId,
  profile,
  slug,
  timeZone,
}: OrganizationGeneralPageShellProps) => (
  <>
    <SettingsPageHeader
      layout="sections"
      title={<PendingText id="admin.general" />}
    />
    <SettingsSection>
      {profile}
      {slug}
      {letterhead}
      {organizationId}
    </SettingsSection>
    <SettingsSectionPending title="settings.organization.legalPractice">
      {jurisdictions}
      {citationStyle}
      {timeZone}
    </SettingsSectionPending>
    <SettingsSectionPending title="notifications.title">
      {notificationDetails}
    </SettingsSectionPending>
    <SettingsSectionPending
      description="settings.organization.dataBoxes.description"
      title="settings.organization.dataBoxes.title"
    >
      {dataBoxes}
    </SettingsSectionPending>
    {dangerZone}
  </>
);

const OrganizationGeneralPendingView = () => {
  const queryClient = usePendingCache();
  // Every manager may change the profile, the slug and the settings; only
  // an owner may delete the organization.
  const isOwner =
    queryClient !== null &&
    cachedRoleGrants(queryClient, { organization: ["delete"] });
  return (
    <SettingsPagePending area="organization">
      <OrganizationGeneralPageShell
        citationStyle={<OrganizationCitationStyleCardPending />}
        dangerZone={<OrganizationDangerZonePending isOwner={isOwner} />}
        dataBoxes={<OrganizationDataBoxesCardPending />}
        jurisdictions={<OrganizationJurisdictionsCardPending />}
        letterhead={
          <IdentifierRowPending
            action={
              <ButtonFace size="sm" variant="ghost">
                <PendingText barClassName="w-24" id="common.chooseFile" />
              </ButtonFace>
            }
            description="settings.organization.letterheadHint"
            title="common.letterhead.title"
          />
        }
        notificationDetails={<OrganizationNotificationDetailsCardPending />}
        organizationId={
          <IdentifierRowPending
            action={<CopyControlFace />}
            description="settings.organization.organizationIdHint"
            title="admin.organizationId"
          />
        }
        profile={<OrganizationProfileCardPending />}
        slug={
          <IdentifierRowPending
            action={
              <ButtonFace size="sm" variant="ghost">
                <PendingText
                  barClassName="w-24"
                  id="settings.organization.slug.change"
                />
              </ButtonFace>
            }
            description="settings.organization.slug.hint"
            title="settings.organization.slug.title"
          />
        }
        timeZone={<OrganizationTimeZoneCardPending />}
      />
    </SettingsPagePending>
  );
};

export const OrganizationGeneralPending = framePendingView(
  OrganizationGeneralPendingView,
);
