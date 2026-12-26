import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending, InputFace } from "@stll/ui/control-face";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";
import { Skeleton } from "@stll/ui/skeleton";

import { PendingText } from "@/components/pending-text";

/*
 * The organization's profile (`./profile-card.tsx`): a row with its logo and
 * the logo's actions, and a row with its name in a field. The live rows and
 * `OrganizationProfileCardPending` fill the same two frames.
 */

/** The logo's size (`UserIdentityAvatar`'s box). */
export const ORGANIZATION_LOGO_CLASS = "size-8 text-xs";

const NAME_ROW_ID = "organization-name";
/** Names the field by its row's title. */
export const ORGANIZATION_NAME_LABEL_ID = settingsRowIds(NAME_ROW_ID).label;

/** The logo's row: the logo, then its actions at the end. */
export const OrganizationLogoRow = ({
  actions,
  logo,
}: {
  actions: ReactNode;
  logo: ReactNode;
}) => (
  <SettingsRow
    media={logo}
    title={<PendingText barClassName="w-12" id="settings.organization.logo" />}
  >
    {actions}
  </SettingsRow>
);

/** The name's row, with the field at its end. */
export const OrganizationNameRow = ({ children }: { children: ReactNode }) => (
  <SettingsRow
    control="fill"
    id={NAME_ROW_ID}
    title={<PendingText barClassName="w-12" id="common.name" />}
  >
    <div className="w-64 max-w-full">{children}</div>
  </SettingsRow>
);

/**
 * The profile before the organization is read: the logo's circle with the
 * upload action (every member who reaches the page may change the profile)
 * and the name's field. The remove action joins once there is a logo.
 */
export const OrganizationProfileCardPending = () => (
  <>
    <OrganizationLogoRow
      actions={
        <ButtonFace size="sm" variant="ghost">
          <PendingText
            barClassName="w-20"
            id="settings.organization.uploadLogo"
          />
        </ButtonFace>
      }
      logo={<Skeleton className="size-8 shrink-0 rounded-full" />}
    />
    <OrganizationNameRow>
      <InputFace>
        <FaceLabelPending className="w-40" />
      </InputFace>
    </OrganizationNameRow>
  </>
);
