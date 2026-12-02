import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";

/**
 * A screen heading that starts on the sign-in frame's anchor line like every
 * other sign-in step's. The eyebrow hangs above that line from `lg`, in the
 * space the frame keeps there, so the heading does not move between steps;
 * the organization's logo sits beside the heading, on the line.
 */
export const SsoScreenHeading = ({
  above,
  children,
}: {
  above: ReactNode;
  children: ReactNode;
}) => (
  <div className="relative flex flex-col">
    <div className="flex flex-col gap-2.5 pb-2.5 lg:absolute lg:inset-x-0 lg:bottom-full">
      {above}
    </div>
    <div data-auth-heading="">{children}</div>
  </div>
);

/** The screen while the organization's providers load. */
export const SsoScreenPending = () => (
  <div aria-hidden="true" className="flex w-full max-w-md flex-col gap-7">
    <div className="flex flex-col gap-2.5">
      <SsoScreenHeading above={<FaceLabelPending className="w-32" />}>
        <FaceLabelPending className="h-9 w-64" />
      </SsoScreenHeading>
      <FaceLabelPending className="w-full" />
    </div>
    <ButtonFace className="w-full" size="lg" variant="default">
      <FaceLabelPending className="w-44" />
    </ButtonFace>
  </div>
);
