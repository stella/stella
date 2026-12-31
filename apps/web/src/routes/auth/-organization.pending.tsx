import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";

import {
  SignInChoices,
  SignInHeading,
  SignInStepShell,
} from "@/components/auth/sign-in-panel-face.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

export const OrganizationPageShell = ({
  children,
}: {
  children: ReactNode;
}) => <div className="flex w-full max-w-md flex-col gap-3">{children}</div>;

/** The step that asks where to work: whose account it is, and one list. */
export const OrganizationPickerShell = ({
  account,
  children,
  switchAccount,
}: {
  account: ReactNode;
  children: ReactNode;
  switchAccount: ReactNode;
}) => (
  <SignInStepShell
    heading={
      <SignInHeading
        line={account}
        title={<PendingText id="auth.selectOrganization" barClassName="w-48" />}
      />
    }
  >
    <List>{children}</List>
    <SignInChoices>{switchAccount}</SignInChoices>
  </SignInStepShell>
);

export const OrganizationPendingBody = ({ rowCount }: { rowCount: number }) => (
  <OrganizationPickerShell
    account={<FaceLabelPending className="w-56" />}
    switchAccount={
      <ButtonFace size="default" variant="ghost">
        <PendingText id="consent.useAnotherAccount" barClassName="w-32" />
      </ButtonFace>
    }
  >
    {Array.from({ length: rowCount }, (_, index) => (
      <ListItemSkeleton description={false} index={index} key={index} media />
    ))}
  </OrganizationPickerShell>
);

export const OrganizationPending = framePendingView(() => (
  <OrganizationPageShell>
    <OrganizationPendingBody rowCount={2} />
  </OrganizationPageShell>
));
