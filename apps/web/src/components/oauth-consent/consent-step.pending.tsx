import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { PlugIcon } from "@stll/ui/icons";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";

import {
  SignInChoices,
  SignInHeading,
  SignInStepShell,
} from "@/components/auth/sign-in-panel-face.pending";
import { PendingText } from "@/components/pending-text";

/**
 * The step that connects an app: who asks, as whom and where it will work,
 * what it gets, and the answer. It is a sign-in step like the ones before it.
 */
export const ConsentStepShell = ({
  title,
  line,
  children,
  decision,
  setup,
}: {
  title: ReactNode;
  line: ReactNode;
  children: ReactNode;
  decision: ReactNode;
  setup?: ReactNode;
}) => (
  <div
    className="flex w-full max-w-md flex-col lg:my-auto"
    data-slot="consent-step"
  >
    <SignInStepShell
      className="lg:gap-1"
      heading={
        <SignInHeading line={line} lineState="account-reserved" title={title} />
      }
    >
      {children}
      {decision}
      {setup}
    </SignInStepShell>
  </div>
);

/** An icon beside up to three short lines about the app. */
export const ConsentClientOriginShell = ({
  children,
  icon,
}: {
  children: ReactNode;
  icon: ReactNode;
}) => (
  <div
    className="mb-1 flex min-h-10 gap-2 text-sm lg:mb-2 lg:[@media(height>=48rem)]:mt-2"
    data-slot="consent-client"
  >
    <span
      aria-hidden="true"
      className="flex h-5 shrink-0 items-center [&_svg]:size-4"
    >
      {icon}
    </span>
    <div className="min-w-0">{children}</div>
  </div>
);

/** The permission rows and the full list behind them. */
export const ConsentPermissionsLayout = ({
  all,
  note,
  rows,
}: {
  all: ReactNode;
  /** Why the rows stand as they do, right under them. */
  note?: ReactNode;
  rows: ReactNode;
}) => (
  <div className="flex flex-col gap-1">
    <List className="max-sm:min-h-18.5">{rows}</List>
    {note !== undefined && (
      <p
        className="text-muted-foreground pt-2 text-sm text-pretty"
        data-slot="consent-permissions-note"
      >
        {note}
      </p>
    )}
    {all}
  </div>
);

/** The answers share a row on desktop and stack on smaller screens. On a phone
 *  they stay in view at the bottom, across the page: what the app asks for
 *  goes under the page's own background. */
export const ConsentDecisionFace = ({
  allow,
  choices,
  error,
}: {
  allow: ReactNode;
  choices: ReactNode;
  error?: ReactNode;
}) => (
  <div
    className="max-sm:to-background flex flex-col gap-3 max-sm:sticky max-sm:bottom-0 max-sm:z-10 max-sm:-mx-8 max-sm:bg-linear-to-b max-sm:from-transparent max-sm:to-20% max-sm:px-8 max-sm:pt-4 max-sm:pb-(--safe-area-bottom) lg:grid lg:grid-cols-[1fr_auto] lg:items-center lg:gap-6"
    data-slot="consent-decision"
  >
    {error !== undefined && error !== null && (
      <div className="col-span-full">{error}</div>
    )}
    {allow}
    <div className="px-3 max-sm:pb-2 lg:ps-0">
      <SignInChoices>{choices}</SignInChoices>
    </div>
  </div>
);

export const consentTitlePending = (
  <span className="flex">
    <FaceLabelPending className="w-52" />
  </span>
);

export const consentLinePending = <FaceLabelPending className="w-full" />;

export const consentClientPending = (
  <ConsentClientOriginShell icon={<PlugIcon />}>
    <FaceLabelPending className="w-40" />
  </ConsentClientOriginShell>
);

export const ConsentPermissionsPending = () => (
  <ConsentPermissionsLayout
    all={
      <div aria-hidden="true" className="flex min-h-11 items-center text-sm">
        <FaceLabelPending className="w-36" />
      </div>
    }
    rows={<ListItemSkeleton index={0} media />}
  />
);

export const ConsentDecisionPending = () => (
  <ConsentDecisionFace
    allow={
      <ButtonFace className="w-full" size="lg" variant="default">
        <PendingText id="consent.allow" barClassName="w-10" />
      </ButtonFace>
    }
    choices={
      <>
        <ButtonFace size="default" variant="ghost">
          <PendingText id="common.decline" barClassName="w-12" />
        </ButtonFace>
        <ButtonFace size="default" variant="ghost">
          <PendingText id="consent.useAnotherAccount" barClassName="w-32" />
        </ButtonFace>
      </>
    }
  />
);
