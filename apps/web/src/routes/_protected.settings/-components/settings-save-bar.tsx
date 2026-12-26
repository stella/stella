import type { ReactNode } from "react";

import { cn } from "@stll/ui/utils";

import { FLOATING_SURFACE_CLASS } from "@/components/floating-surface";

type SettingsSaveBarProps = {
  /** What waits to be saved, or why it was not. */
  status: ReactNode;
  /** The save button. */
  children: ReactNode;
};

/**
 * The page's one save, mounted only while something is unsaved. It stays at
 * the foot of the view wherever its form stands in the page: last in the
 * column's visual order, so it rests under the last section once the page is
 * scrolled to its end, and next to its form in the tab order.
 */
export const SettingsSaveBar = ({ children, status }: SettingsSaveBarProps) => (
  <div
    className={cn(
      FLOATING_SURFACE_CLASS,
      "sticky bottom-[max(--spacing(4),var(--safe-area-bottom))] z-10 order-last flex flex-wrap items-center justify-end gap-x-4 gap-y-2 rounded-xl px-4 py-3",
    )}
    data-slot="settings-save-bar"
  >
    <p className="text-muted-foreground min-w-0 flex-1 text-sm" role="status">
      {status}
    </p>
    {children}
  </div>
);
