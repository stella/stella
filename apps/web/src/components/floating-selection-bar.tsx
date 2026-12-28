import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { FLOATING_SURFACE_CLASS } from "@/components/floating-surface";

type FloatingSelectionBarProps = {
  count: number;
  onClear: () => void;
  children: ReactNode;
  placement?: "bottom" | "above-footer";
};

/** Anchor to the pane, outside its scroller, so selecting rows never moves the list. */
export const FloatingSelectionBar = ({
  count,
  onClear,
  children,
  placement = "bottom",
}: FloatingSelectionBarProps) => {
  const t = useTranslations();
  if (count === 0) {
    return null;
  }
  const label = t("common.selectedCount", { count });
  return (
    <div
      className={cn(
        "@container/selection pointer-events-none absolute inset-x-2 z-30 flex justify-center",
        placement === "above-footer" ? "bottom-16" : "bottom-4",
      )}
    >
      <div
        className={cn(
          FLOATING_SURFACE_CLASS,
          "pointer-events-auto flex max-w-full items-center gap-1 rounded-xl p-1 whitespace-nowrap",
        )}
        data-slot="floating-selection-bar"
        role="group"
        aria-label={label}
      >
        <div className="flex items-center gap-1 border-e ps-2 pe-1">
          <span className="text-xs font-medium tabular-nums" aria-live="polite">
            {label}
          </span>
          <Button
            aria-label={t("common.clearSelection")}
            tooltip={t("common.clearSelection")}
            size="icon-sm"
            variant="ghost"
            onClick={onClear}
          >
            <XIcon />
          </Button>
        </div>
        {children}
      </div>
    </div>
  );
};
