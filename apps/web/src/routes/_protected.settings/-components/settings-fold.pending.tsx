import type { ReactNode } from "react";

import { ChevronDownIcon } from "@stll/ui/icons";
import { SettingsPanel } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/*
 * The closed fold that ends a section's surface (`SettingsFold`), beside its
 * pending phase: its name and a chevron on one quiet row.
 */

/** The fold's row: its name, an optional status, the chevron. */
export const SettingsFoldLine = ({
  children,
  status,
}: {
  children: ReactNode;
  status?: ReactNode;
}) => (
  <span className="text-muted-foreground hover:text-foreground flex min-h-11 items-center gap-2 px-4 py-2 text-sm">
    <span className="min-w-0 flex-1">{children}</span>
    {status}
    <ChevronDownIcon
      aria-hidden="true"
      className="size-4 shrink-0 transition-transform group-data-panel-open/fold:rotate-180 motion-reduce:transition-none"
    />
  </span>
);

/** The closed fold while the section's data is read. */
export const SettingsFoldPending = ({
  label = "common.details",
}: {
  label?: PendingTextKey;
}) => (
  <SettingsPanel inset="flush">
    <SettingsFoldLine>
      <PendingText barClassName="w-14" id={label} />
    </SettingsFoldLine>
  </SettingsPanel>
);
