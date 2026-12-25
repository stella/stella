import type { ReactNode } from "react";

import { Heading } from "@stll/ui/heading";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";

/** `sections` is a page of titled sections: it takes the reading column, and on
 *  a phone leaves its name to the settings menu above it. `page` takes the
 *  room a table needs and always shows its heading. */
type SettingsPageLayout = "page" | "sections";

type SettingsPageHeaderProps = {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  /** Read by `SettingsContent`, which holds the page. */
  layout?: SettingsPageLayout;
};

/** A settings page's heading and its one line, with an optional action. */
export const SettingsPageHeader = ({
  title,
  description,
  action,
  layout = "page",
}: SettingsPageHeaderProps) => (
  <header
    className={cn(
      "flex flex-wrap items-start justify-between gap-3",
      action !== undefined && "bg-background sticky top-0 z-10 py-2",
      // With only its name to say, it leaves the phone's column altogether.
      layout === "sections" &&
        action === undefined &&
        (description === undefined || description === "") &&
        "max-md:sr-only",
    )}
    data-settings-layout={layout}
  >
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <Heading
        className={cn(layout === "sections" && "max-md:sr-only")}
        level={1}
        variant="title"
      >
        {title}
      </Heading>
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
}: {
  title: PendingTextKey;
  description?: PendingTextKey | undefined;
  action?: ReactNode;
}) => (
  <SettingsPageHeader
    action={action}
    description={
      description === undefined ? undefined : (
        <PendingText barClassName="w-80 max-w-full" id={description} />
      )
    }
    title={<PendingText barClassName="w-32" id={title} />}
  />
);
