import type { PropsWithChildren } from "react";

import { useSearch } from "@tanstack/react-router";

import { OTPPanelPending } from "@/components/auth/otp-panel-face.pending";
import { framePendingView } from "@/routes/-pending-view.logic";

/** The code step's column. */
export const OTPRouteShell = ({ children }: PropsWithChildren) => (
  <div className="w-full max-w-md">{children}</div>
);

const OTPPendingView = () => {
  const email = useSearch({
    strict: false,
    select: (search) => (typeof search.email === "string" ? search.email : ""),
  });
  return (
    <OTPRouteShell>
      <OTPPanelPending email={email} />
    </OTPRouteShell>
  );
};

export const OTPPending = framePendingView(OTPPendingView);
