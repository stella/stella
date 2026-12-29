import type { ReactNode } from "react";

import {
  ButtonFace,
  FaceLabelPending,
  InputFace,
  SwitchFace,
} from "@stll/ui/control-face";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ChevronRightIcon } from "@stll/ui/icons";
import { SettingsPanel, SettingsRow, SettingsSection } from "@stll/ui/settings";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { env } from "@/env";
import { betaFeaturesAvailable } from "@/lib/beta-features";
import {
  cachedCallerFeatureEnabled,
  cachedRoleGrants,
} from "@/lib/organization/cached-permissions.logic";
import { framePendingView } from "@/routes/-pending-view.logic";
import { BetaFeaturesSectionPending } from "@/routes/_protected.settings/-components/account/beta-features-section.pending";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";
import { SettingsPagePending } from "@/routes/_protected.settings/-components/settings-shell/settings-shell.pending";

import { SettingsFoldPending } from "./-components/settings-fold.pending";

export const PROFILE_FIELDS = {
  name: {
    controlId: "display-name-input",
    title: "common.displayName",
    description: "settings.account.displayNameDescription",
  },
  preferredName: {
    controlId: "preferred-name-input",
    title: "settings.account.nameInWord",
    description: "settings.account.preferredNameDescription",
  },
  wordEditShortcut: {
    controlId: "word-edit-shortcut-input",
    title: "settings.account.initialsInWord",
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
  language: ReactNode;
  localePreferences: ReactNode;
  /** The chat preference rows: technical details. */
  chatPreferences: ReactNode;
  activity: ReactNode;
  /** The beta features, where this deployment offers them. */
  betaFeatures: ReactNode;
  /** The account deletion action. */
  deleteAccount: ReactNode;
  /** What the page mounts beside its cards (the deletion dialog). */
  children?: ReactNode;
};

/** The profile page's layout, in both phases. */
export const ProfilePageShell = ({
  activity,
  betaFeatures,
  chatPreferences,
  children,
  deleteAccount,
  displayName,
  documentPreferences,
  language,
  localePreferences,
  timeZone,
}: ProfilePageShellProps) => (
  <>
    <SettingsPageHeaderPending page="/settings/account/profile" />
    <SettingsSection>
      {displayName}
      {language}
      {timeZone}
      {localePreferences}
    </SettingsSection>
    <SettingsSection
      title={<PendingText id="settings.account.documentsAndChat" />}
    >
      {documentPreferences}
      {chatPreferences}
      {activity}
    </SettingsSection>
    {betaFeatures}
    <ul>{deleteAccount}</ul>
    {children}
  </>
);

const PendingField = ({ name }: { name: keyof typeof PROFILE_FIELDS }) => (
  <SettingsRow
    control="value"
    title={<PendingText id={PROFILE_FIELDS[name].title} />}
  >
    <div className="w-40 sm:w-64">
      <InputFace>
        <FaceLabelPending className="w-32" />
      </InputFace>
    </div>
  </SettingsRow>
);

export const ProfileActivityLine = () => (
  <span className="flex min-h-14 items-center justify-between gap-2 px-4 py-2.5 text-start text-sm font-medium">
    <PendingText id="settings.organization.activity.own" />
    <DirectionalIcon
      icon={ChevronRightIcon}
      className="text-muted-foreground size-4 shrink-0"
    />
  </span>
);

const ProfilePendingView = () => {
  const queryClient = usePendingCache();
  const admitsCitationCheck =
    queryClient !== null &&
    cachedCallerFeatureEnabled(queryClient, "citationCheck");
  return (
    <SettingsPagePending area="account">
      <ProfilePageShell
        activity={
          env.VITE_FEATURE_USAGE &&
          queryClient !== null &&
          cachedRoleGrants(queryClient, { chat: ["create"] }) && (
            <SettingsPanel inset="flush">
              <ProfileActivityLine />
            </SettingsPanel>
          )
        }
        betaFeatures={betaFeaturesAvailable() && <BetaFeaturesSectionPending />}
        chatPreferences={
          <SettingsRow
            title={<PendingText id="settings.account.chatTechnicalDetails" />}
            control="end"
          >
            <SwitchFace />
          </SettingsRow>
        }
        deleteAccount={
          <SettingsRow
            title={<PendingText id="settings.account.deleteAccount" />}
            description={<PendingText id="common.cannotBeUndone" />}
            control="end"
          >
            <ButtonFace
              className="relative -end-2.5 opacity-100"
              size="sm"
              variant="destructive-ghost"
            >
              <PendingText id="common.delete" />
            </ButtonFace>
          </SettingsRow>
        }
        displayName={<PendingField name="name" />}
        language={
          <SettingsRow
            title={<PendingText id={LOCALE_PREFERENCE_LABELS.language} />}
            control="value"
          >
            <FaceLabelPending className="w-20" />
          </SettingsRow>
        }
        localePreferences={
          <SettingsFoldPending label="settings.account.datesAndNumbers" />
        }
        timeZone={
          <SettingsRow
            control="value"
            title={<PendingText id="settings.organization.timeZone.title" />}
          >
            <FaceLabelPending className="w-28" />
          </SettingsRow>
        }
        documentPreferences={
          <>
            <PendingField name="preferredName" />
            <PendingField name="wordEditShortcut" />
            {admitsCitationCheck && (
              <SettingsRow
                control="end"
                title={
                  <PendingText id="settings.account.checkCitationsWhileWriting" />
                }
              >
                <SwitchFace />
              </SettingsRow>
            )}
          </>
        }
      />
    </SettingsPagePending>
  );
};
export const ProfilePending = framePendingView(ProfilePendingView);
