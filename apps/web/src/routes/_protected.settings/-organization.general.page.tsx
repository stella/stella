import { useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";

import { CopyControl } from "@/components/copy-control";
import { usePermissions } from "@/hooks/use-permissions";
import { leaveOrganizationPage } from "@/lib/account/session-change";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { organizationOptions } from "@/lib/organization/queries";
import { DELETE_ORGANIZATION } from "@/routes/_protected.settings/-components/settings-availability.logic";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";
import { SettingsFoldLine } from "@/routes/_protected.settings/-components/settings-fold.pending";
import { OrganizationDangerZone } from "@/routes/_protected.settings/organization/-components/organization-danger-zone";
import { OrganizationCitationStyleCard } from "@/routes/_protected.settings/organization/-components/organization/citation-style-card";
import { CopyActionSlot } from "@/routes/_protected.settings/organization/-components/organization/copy-control-face.pending";
import { OrganizationDataBoxesSection } from "@/routes/_protected.settings/organization/-components/organization/data-boxes-card";
import { IdentifierRow } from "@/routes/_protected.settings/organization/-components/organization/identifier-panel.pending";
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
          <CollapsibleTrigger
            render={
              <Button className="group/fold block w-full" variant="plain" />
            }
          >
            <SettingsFoldLine>
              {isOwner
                ? t("settings.organization.leaveOrDelete")
                : t("settings.organization.leaveOnly")}
            </SettingsFoldLine>
          </CollapsibleTrigger>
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
        <SettingsFold label={t("settings.organization.handleAndId")}>
          <ul className="divide-y">
            <IdentifierRow
              action={
                <CopyIdentifier
                  label={t("settings.organization.copyHandle")}
                  text={organization.slug}
                />
              }
              title={t("settings.organization.slug.title")}
              value={organization.slug}
            />
            <IdentifierRow
              action={
                <CopyIdentifier
                  label={t("settings.organization.copyOrganizationId")}
                  text={organization.id}
                />
              }
              description={t("settings.organization.organizationIdHint")}
              title={t("admin.organizationId")}
              value={organization.id}
            />
          </ul>
        </SettingsFold>
      }
      profile={<OrganizationProfileCard />}
      timeZone={<OrganizationTimeZoneCard />}
    />
  );
}

/** Reads Copy, and says what it copies: the page has one for each identifier. */
const CopyIdentifier = ({ label, text }: { label: string; text: string }) => (
  <CopyActionSlot>
    <CopyControl
      accessibleLabel={label}
      labelWidth="shown"
      size="sm"
      text={text}
      variant="ghost"
    />
  </CopyActionSlot>
);
