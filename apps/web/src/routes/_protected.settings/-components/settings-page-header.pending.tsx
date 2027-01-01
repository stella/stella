import type { ReactNode } from "react";

import { Heading } from "@stll/ui/heading";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import type { SettingsPath } from "@/routes/_protected.settings/-components/settings-shell/settings-map.logic";
import { settingsPosition } from "@/routes/_protected.settings/-components/settings-shell/settings-pages.logic";

/** The width a page takes: the reading column every page of sections shares,
 *  or the room a table with many columns needs. */
type SettingsPageLayout = "sections" | "table";

type SettingsPageHeaderProps = {
  /** The page, which the settings map names: the menu, the crumbs and this
   *  heading say the same word. */
  page: SettingsPath;
  /** A step inside the page (choosing a provider) names itself instead. */
  step?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  /** Read by `SettingsContent`, which holds the page. */
  layout?: SettingsPageLayout | undefined;
};

/** A settings page's heading and its one line, with an optional action. On a
 *  phone the settings menu above says the page's name, so the heading leaves
 *  it to that. */
export const SettingsPageHeader = ({
  action,
  description,
  layout = "sections",
  page,
  step,
}: SettingsPageHeaderProps) => (
  <header
    className={cn(
      "flex flex-wrap items-start justify-between gap-3",
      // The strip behind a sticky action reaches past the heading without
      // moving it.
      action !== undefined && "bg-background sticky top-0 z-10 -my-2 py-2",
      // With only its name to say, it leaves the phone's column altogether.
      step === undefined &&
        action === undefined &&
        description === undefined &&
        "max-md:sr-only",
    )}
    data-settings-layout={layout}
  >
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <Heading
        className={cn(step === undefined && "max-md:sr-only")}
        level={1}
        variant="title"
      >
        {step ?? (
          <PendingText
            barClassName="w-32"
            id={settingsPosition(page).page.labelKey}
          />
        )}
      </Heading>
      {description !== undefined && (
        <p className="text-muted-foreground text-sm">{description}</p>
      )}
    </div>
    {action}
  </header>
);

type SettingsPageHeaderPendingProps = Omit<
  SettingsPageHeaderProps,
  "description" | "step"
> & { description?: PendingTextKey | undefined };

/** The heading of a page whose one line is a static message. */
export const SettingsPageHeaderPending = ({
  action,
  description,
  layout,
  page,
}: SettingsPageHeaderPendingProps) => (
  <SettingsPageHeader
    action={action}
    description={
      description === undefined ? undefined : (
        <PendingText barClassName="w-80 max-w-full" id={description} />
      )
    }
    layout={layout}
    page={page}
  />
);
