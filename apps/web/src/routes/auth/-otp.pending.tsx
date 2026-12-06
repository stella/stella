import type { PropsWithChildren, ReactNode } from "react";

import { useSearch } from "@tanstack/react-router";

import { OTPPanelPendingContent } from "@/components/auth/otp-panel-face.pending";
import { SignInHeading } from "@/components/auth/sign-in-panel-face.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

/**
 * The code step of the sign-in page: the page's heading over a flat panel,
 * the same heading and surface as the email step before it.
 */
export const OTPRouteShell = ({
  children,
  heading,
}: PropsWithChildren<{ heading: ReactNode }>) => (
  <div className="flex w-full max-w-md flex-col gap-3">
    {heading}
    {children}
  </div>
);

const OTPPendingView = () => {
  const email = useSearch({
    strict: false,
    select: (search) => (typeof search.email === "string" ? search.email : ""),
  });
  return (
    <OTPRouteShell
      heading={
        <SignInHeading
          title={<PendingText barClassName="w-24" id="session.signIn" />}
        />
      }
    >
      <OTPPanelPendingContent email={email} isBare professionalUse="frame" />
    </OTPRouteShell>
  );
};

export const OTPPending = framePendingView(OTPPendingView);
