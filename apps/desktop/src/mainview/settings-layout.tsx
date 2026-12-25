import type { ReactNode } from "react";

import { Heading } from "@stll/ui/heading";
import { TriangleAlertIcon } from "@stll/ui/icons";

/**
 * A Settings page's header. The page under it is composed from
 * `@stll/ui/settings`: sections of rows on one surface each.
 */

/** The page's title, one quiet line under it, and an optional control that
 *  governs the whole page (such as the switch that turns a feature on). */
export const SettingsPageHeader = ({
  action,
  description,
  title,
}: {
  action?: ReactNode;
  description?: ReactNode;
  title: string;
}) => (
  <header className="flex items-start gap-4">
    <div className="min-w-0 flex-1">
      <Heading level={1} variant="title">
        {title}
      </Heading>
      {description === undefined ? null : (
        <p className="text-muted-foreground mt-1 text-sm text-pretty">
          {description}
        </p>
      )}
    </div>
    {action === undefined ? null : (
      <div className="mt-1 shrink-0">{action}</div>
    )}
  </header>
);

/** A page's one accent: what the reader should know before going on. The
 *  caller chooses how a screen reader hears it. */
export const SettingsWarning = ({
  children,
  title,
}: {
  children: ReactNode;
  title: string;
}) => (
  <div className="border-warning/32 bg-warning/8 text-warning-foreground flex gap-2.5 rounded-lg border px-3 py-2.5">
    <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
    <div className="flex min-w-0 flex-col gap-0.5 text-xs text-pretty">
      <p className="font-semibold">{title}</p>
      <p>{children}</p>
    </div>
  </div>
);
