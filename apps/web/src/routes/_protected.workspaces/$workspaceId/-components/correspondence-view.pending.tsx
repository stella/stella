import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { Heading } from "@stll/ui/heading";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";

import { PendingText } from "@/components/pending-text";

const CORRESPONDENCE_SKELETON_ROWS = 5;

/** The view's one column, in both phases. */
export const CorrespondenceViewBody = ({
  children,
}: {
  children: ReactNode;
}) => (
  <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-8">
    {children}
  </div>
);

/** What can be done with the matter's address; first, if there is none yet,
 *  that there is none. */
export const MatterAddressFrame = ({
  children,
  label,
}: {
  children: ReactNode;
  label?: ReactNode;
}) => (
  <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-2 text-sm">
    {label !== undefined && (
      <span className="text-muted-foreground">{label}</span>
    )}
    <div className="flex min-h-8 min-w-0 items-center gap-1">{children}</div>
  </div>
);

export const MatterAddressPending = () => (
  <MatterAddressFrame>
    <PendingText barClassName="w-48" id="correspondence.copyAddress" />
  </MatterAddressFrame>
);

/** The correspondence view while it loads: its line, the address, the rows. */
export const CorrespondenceViewSkeleton = () => (
  <CorrespondenceViewBody>
    <div className="flex flex-col gap-1">
      <Heading level={2} variant="title">
        <FaceLabelPending className="w-64 max-w-full" />
      </Heading>
      <MatterAddressPending />
    </div>
    <List aria-hidden="true">
      {Array.from({ length: CORRESPONDENCE_SKELETON_ROWS }, (_, row) => (
        <ListItemSkeleton index={row} key={row} trailing="text" />
      ))}
    </List>
  </CorrespondenceViewBody>
);
