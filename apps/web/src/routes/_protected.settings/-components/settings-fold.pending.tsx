import type { ReactNode } from "react";

import { ChevronDownIcon } from "@stll/ui/icons";
import { SettingsPanel } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/*
 * The closed fold that ends a section's surface (`SettingsFold`), beside its
 * pending phase: its name and a chevron on one settings row.
 */

/** The fold's row: its name, an optional status, the chevron. */
export const SettingsFoldLine = ({
  children,
  status,
}: {
  children: ReactNode;
  status?: ReactNode;
}) => (
  <span className="text-muted-foreground flex min-h-14 items-center gap-2 px-4 py-2.5 text-start text-sm">
    <span className="text-foreground min-w-0 flex-1 font-medium">
      {children}
    </span>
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
