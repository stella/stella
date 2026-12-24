import type { ReactNode } from "react";

import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/** A page of rows and forms can take the reading column; a page people compare
 *  columns on (members, the audit log) takes the room its table needs. */
type SettingsPageWidth = "column" | "table";

type SettingsPageHeaderProps = {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  /** Read by `SettingsContent`, which holds the page. */
  width?: SettingsPageWidth;
};

/** A settings page's heading and its one line, with an optional action. */
export const SettingsPageHeader = ({
  title,
  description,
  action,
  width = "table",
}: SettingsPageHeaderProps) => (
  <header
    className={cn(
      "flex flex-wrap items-start justify-between gap-3",
      action !== undefined && "bg-background sticky top-0 z-10 py-2",
      // With only its name to say, it leaves the phone's column altogether.
      action === undefined &&
        (description === undefined || description === "") &&
        "max-md:sr-only",
    )}
    data-settings-width={width}
  >
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      {/* On a phone the settings menu above already names the page. */}
      <h1 className="text-xl font-semibold max-md:sr-only">{title}</h1>
      {description !== undefined && description !== "" && (
        <p className="text-muted-foreground text-sm">{description}</p>
      )}
    </div>
    {action}
  </header>
);

/**
 * The heading in a pending phase: the same header with its title and line
 * through `PendingText`, so the heading that loads keeps its box.
 */
export const SettingsPageHeaderPending = ({
  action,
  description,
  title,
  width = "table",
}: {
  title: PendingTextKey;
  description?: PendingTextKey | undefined;
  action?: ReactNode;
  width?: SettingsPageWidth;
}) => (
  <SettingsPageHeader
    action={action}
    description={
      description === undefined ? undefined : (
        <PendingText barClassName="w-80 max-w-full" id={description} />
      )
    }
    title={<PendingText barClassName="w-32" id={title} />}
    width={width}
  />
);
