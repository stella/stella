import type { ReactNode } from "react";

import {
  ButtonFace,
  FaceLabelPending,
  FieldTriggerFace,
  FormFace,
} from "@stll/ui/control-face";
import {
  RowsPage,
  RowsPanel,
  RowsSection,
  RowsSkeleton,
} from "@stll/ui/rows-shell";

import { PendingText, useRowsLabel } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { FormFieldSkeleton } from "@/routes/_protected.settings/-components/settings-section.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

/** The width of the display name and the preferred name fields. */
export const PROFILE_NAME_FIELD_CLASS = "max-w-lg";

/** The width of the Word edit shortcut field. */
export const PROFILE_SHORTCUT_FIELD_CLASS = "max-w-xs";

/** The locale preferences in order, by the caption each row shows. */
export const LOCALE_PREFERENCE_LABELS = {
  language: "common.language",
  regionalFormat: "appearance.regionalFormat",
  calendar: "appearance.calendar",
  weekStart: "appearance.weekStart",
  numbers: "appearance.numbers",
} as const;

type ProfilePageShellProps = {
  /** The display name form. */
  displayName: ReactNode;
  /** The time zone picker. */
  timeZone: ReactNode;
  /** The preferred name and Word edit shortcut form. */
  wordEditIdentity: ReactNode;
  /** The locale preference rows. */
  localePreferences: ReactNode;
  /** The chat preference rows: technical details. */
  chatPreferences: ReactNode;
  /** The account deletion action. */
  deleteAccount: ReactNode;
  /** What the page mounts beside its cards (the deletion dialog). */
  children?: ReactNode;
};

/** The profile page's layout, in both phases. */
export const ProfilePageShell = ({
  chatPreferences,
  children,
  deleteAccount,
  displayName,
  localePreferences,
  timeZone,
  wordEditIdentity,
}: ProfilePageShellProps) => {
  const label = useRowsLabel();
  return (
    <>
      <RowsPage title={label("common.profile")}>
        <RowsSection
          description={label("settings.account.displayNameDescription")}
          title={label("common.displayName")}
        >
          <RowsPanel>{displayName}</RowsPanel>
        </RowsSection>
        <RowsSection
          description={label("settings.account.timezoneDescription")}
          title={label("settings.account.timezone")}
        >
          <RowsPanel>
            <div className="flex flex-col gap-2">{timeZone}</div>
          </RowsPanel>
        </RowsSection>
        <RowsSection
          description={label("settings.account.wordEditIdentityDescription")}
          title={label("settings.account.wordEditIdentity")}
        >
          <RowsPanel>{wordEditIdentity}</RowsPanel>
        </RowsSection>
        <RowsSection title={label("settings.account.localePreferences")}>
          {localePreferences}
        </RowsSection>
        <RowsSection title={label("navigation.chat")}>
          {chatPreferences}
        </RowsSection>
        <RowsSection title={label("settings.account.title")}>
          {deleteAccount}
        </RowsSection>
      </RowsPage>
      {children}
    </>
  );
};

/** A form's save button, unavailable until the page is there. */
const SaveButtonPending = () => (
  <ButtonFace className="w-fit" size="default" variant="default">
    <PendingText barClassName="w-10" id="common.save" />
  </ButtonFace>
);

const ProfilePendingView = () => {
  const label = useRowsLabel();
  return (
    <SettingsPagePending area="account">
      <ProfilePageShell
        chatPreferences={
          <RowsSkeleton
            control="toggle"
            description={label(
              "settings.account.chatTechnicalDetailsDescription",
            )}
            title={label("settings.account.chatTechnicalDetails")}
          />
        }
        deleteAccount={
          <RowsSkeleton
            control="button"
            title={label("settings.account.deleteAccount")}
            description={label("settings.account.deleteAccountWarning")}
          />
        }
        displayName={
          <FormFace>
            <FormFieldSkeleton className={PROFILE_NAME_FIELD_CLASS} />
            <SaveButtonPending />
          </FormFace>
        }
        localePreferences={Object.values(LOCALE_PREFERENCE_LABELS).map((id) => (
          <RowsSkeleton key={id} title={label(id)} control="select" />
        ))}
        timeZone={
          <FieldTriggerFace>
            <FaceLabelPending className="w-48" />
          </FieldTriggerFace>
        }
        wordEditIdentity={
          <FormFace>
            <FormFieldSkeleton
              className={PROFILE_NAME_FIELD_CLASS}
              description="settings.account.preferredNameDescription"
              label="settings.account.preferredName"
            />
            <FormFieldSkeleton
              className={PROFILE_SHORTCUT_FIELD_CLASS}
              description="settings.account.wordEditShortcutDescription"
              label="settings.account.wordEditShortcut"
            />
            <SaveButtonPending />
          </FormFace>
        }
      />
    </SettingsPagePending>
  );
};

export const ProfilePending = framePendingView(ProfilePendingView);
