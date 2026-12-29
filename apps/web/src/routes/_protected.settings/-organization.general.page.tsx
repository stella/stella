import { useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Collapsible, CollapsiblePanel } from "@stll/ui/collapsible";

import { CopyControl } from "@/components/copy-control";
import { usePermissions } from "@/hooks/use-permissions";
import { leaveOrganizationPage } from "@/lib/account/session-change";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { organizationOptions } from "@/lib/organization/queries";
import { DELETE_ORGANIZATION } from "@/routes/_protected.settings/-components/settings-availability.logic";
import { SettingsFoldTrigger } from "@/routes/_protected.settings/-components/settings-fold";
import { OrganizationDangerZone } from "@/routes/_protected.settings/organization/-components/organization-danger-zone";
import { OrganizationCitationStyleCard } from "@/routes/_protected.settings/organization/-components/organization/citation-style-card";
import { CopyActionSlot } from "@/routes/_protected.settings/organization/-components/organization/copy-control-face.pending";
import { OrganizationDataBoxesSection } from "@/routes/_protected.settings/organization/-components/organization/data-boxes-card";
import { OrganizationJurisdictionsCard } from "@/routes/_protected.settings/organization/-components/organization/jurisdictions-card";
import { OrganizationNotificationDetailsCard } from "@/routes/_protected.settings/organization/-components/organization/notification-details-card";
import { OrganizationProfileCard } from "@/routes/_protected.settings/organization/-components/organization/profile-card";
import { OrganizationTimeZoneCard } from "@/routes/_protected.settings/organization/-components/organization/time-zone-card";

import { OrganizationGeneralPageShell } from "./-organization.general.pending";

export function OrganizationGeneralPage() {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  const { data: organization } = useSuspenseQuery(
    organizationOptions(activeOrganizationId),
  );
  const isOwner = usePermissions(DELETE_ORGANIZATION);

  return (
    <OrganizationGeneralPageShell
      citationStyle={<OrganizationCitationStyleCard />}
      dangerZone={
        <Collapsible>
          <SettingsFoldTrigger
            label={
              isOwner
                ? t("settings.organization.leaveOrDelete")
                : t("settings.organization.leaveOnly")
            }
          />
          <CollapsiblePanel hiddenUntilFound>
            <OrganizationDangerZone
              organizationId={organization.id}
              organizationName={organization.name}
              isOwner={isOwner}
              onSuccess={leaveOrganizationPage}
            />
          </CollapsiblePanel>
        </Collapsible>
      }
      dataBoxes={<OrganizationDataBoxesSection />}
      jurisdictions={<OrganizationJurisdictionsCard />}
      notificationDetails={<OrganizationNotificationDetailsCard />}
      identifiers={
        <CopyActionSlot>
          <CopyControl
            accessibleLabel={t("settings.organization.copyOrganizationId")}
            labelWidth="shown"
            size="sm"
            text={organization.id}
            variant="ghost"
          />
        </CopyActionSlot>
      }
      profile={<OrganizationProfileCard />}
      timeZone={<OrganizationTimeZoneCard />}
    />
  );
}
