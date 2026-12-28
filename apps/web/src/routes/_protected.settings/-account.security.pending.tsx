import type { ReactNode } from "react";

import { RowsSection, RowsSkeleton } from "@stll/ui/rows-shell";

import { useRowsLabel } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

import { PersonalDataExportCardPending } from "./-components/account/personal-data-export-card.pending";
import {
  SIGN_IN_METHODS_SECTION_ID,
  SignInMethodsRowsPending,
} from "./-components/account/sign-in-methods.pending";
import { TwoFactorCardPending } from "./-components/account/two-factor-card.pending";
import { SettingsPageHeaderPending } from "./-components/settings-page-header.pending";
import { SettingsPagePending } from "./-components/settings-shell/settings-shell.pending";

type SecurityPageShellProps = {
  review?: ReactNode;
  devices: ReactNode;
  signInMethods: ReactNode;
  twoFactor: ReactNode;
  securityEmails: ReactNode;
  dataExport: ReactNode;
};

export const SecurityPageShell = ({
  review,
  devices,
  signInMethods,
  twoFactor,
  securityEmails,
  dataExport,
}: SecurityPageShellProps) => {
  const t = useRowsLabel();
  return (
    <>
      <SettingsPageHeaderPending
        description="settings.account.security.description"
        page="/settings/account/security"
      />
      {review}
      <div id={SIGN_IN_METHODS_SECTION_ID} className="scroll-mt-6">
        <RowsSection title={t("settings.account.signInMethods.title")}>
          {signInMethods}
          {twoFactor}
        </RowsSection>
      </div>
      {devices}
      {securityEmails}
      {dataExport}
    </>
  );
};

export const SignedInDevicesPending = () => {
  const t = useRowsLabel();
  return (
    <RowsSection title={t("settings.account.security.devicesTitle")}>
      <RowsSkeleton media description={{ type: "skeleton" }} />
    </RowsSection>
  );
};

export const SecurityEmailsFrame = ({ children }: { children: ReactNode }) => {
  const t = useRowsLabel();
  return (
    <RowsSection
      title={t("settings.account.security.emails.title")}
      description={t("settings.account.security.emails.description")}
    >
      {children}
    </RowsSection>
  );
};

const SecurityPendingView = () => (
  <SettingsPagePending area="account">
    <SecurityPageShell
      dataExport={<PersonalDataExportCardPending />}
      devices={<SignedInDevicesPending />}
      signInMethods={<SignInMethodsRowsPending />}
      securityEmails={
        <SecurityEmailsFrame>
          <RowsSkeleton />
        </SecurityEmailsFrame>
      }
      twoFactor={<TwoFactorCardPending />}
    />
  </SettingsPagePending>
);

export const SecurityPending = framePendingView(SecurityPendingView);
