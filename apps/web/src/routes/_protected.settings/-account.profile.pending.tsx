import type { ReactNode } from "react";

import { FaceLabelPending, FieldTriggerFace } from "@stll/ui/control-face";
import {
  RowsPage,
  RowsPanel,
  RowsSection,
  RowsSkeleton,
} from "@stll/ui/rows-shell";

import { usePendingCache } from "@/components/pending-cache";
import { useRowsLabel } from "@/components/pending-text";
import { cachedCallerFeatureEnabled } from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

export const PROFILE_FIELDS = {
  name: {
    controlId: "display-name-input",
    title: "common.displayName",
    description: "settings.account.displayNameDescription",
  },
  preferredName: {
    controlId: "preferred-name-input",
    title: "settings.account.preferredName",
    description: "settings.account.preferredNameDescription",
  },
  wordEditShortcut: {
    controlId: "word-edit-shortcut-input",
    title: "settings.account.wordEditShortcut",
    description: "settings.account.wordEditShortcutDescription",
  },
} as const;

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
  /** The preferred name and Word edit shortcut form, then, where the feature
   *  is on, the automatic citation check. */
  documentPreferences: ReactNode;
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
  documentPreferences,
  localePreferences,
  timeZone,
}: ProfilePageShellProps) => {
  const label = useRowsLabel();
  return (
    <>
      <RowsPage title={label("common.profile")}>
        <RowsSection>
          {displayName}
          <RowsPanel
            field={{
              controlId: "timezone-select",
              title: label("settings.account.timezone"),
              description: label("settings.account.timezoneDescription"),
            }}
          >
            {timeZone}
          </RowsPanel>
        </RowsSection>
        <RowsSection title={label("common.documents")}>
          {documentPreferences}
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

const PendingField = ({ name }: { name: keyof typeof PROFILE_FIELDS }) => {
  const label = useRowsLabel();
  const field = PROFILE_FIELDS[name];
  return (
    <RowsPanel
      field={{
        controlId: field.controlId,
        title: label(field.title),
        description: label(field.description),
      }}
    >
      <FieldTriggerFace>
        <FaceLabelPending className="w-32" />
      </FieldTriggerFace>
    </RowsPanel>
  );
};

const ProfilePendingView = () => {
  const label = useRowsLabel();
  const queryClient = usePendingCache();
  const admitsCitationCheck =
    queryClient !== null &&
    cachedCallerFeatureEnabled(queryClient, "citationCheck");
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
        displayName={<PendingField name="name" />}
        localePreferences={Object.values(LOCALE_PREFERENCE_LABELS).map((id) => (
          <RowsSkeleton key={id} title={label(id)} control="select" />
        ))}
        timeZone={
          <FieldTriggerFace>
            <FaceLabelPending className="w-48" />
          </FieldTriggerFace>
        }
        documentPreferences={
          <>
            <PendingField name="preferredName" />
            <PendingField name="wordEditShortcut" />
            {admitsCitationCheck && (
              <RowsSkeleton
                control="toggle"
                description={label(
                  "settings.account.checkCitationsWhileWritingDescription",
                )}
                title={label("settings.account.checkCitationsWhileWriting")}
              />
            )}
          </>
        }
      />
    </SettingsPagePending>
  );
};

export const ProfilePending = framePendingView(ProfilePendingView);
