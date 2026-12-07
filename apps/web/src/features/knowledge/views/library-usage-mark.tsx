import { useTranslations } from "use-intl";

import { Sparkline } from "@stll/ui/sparkline";
import { cn } from "@stll/ui/utils";

import Tooltip from "@/components/tooltip";
import { useFormatter } from "@/i18n/formatting-context";
import type { LibraryUsage } from "@/lib/knowledge/intelligence-library.logic";

/**
 * An item's use over the last 90 days at a glance: its weekly line, then how
 * often it was used. The sentence the tooltip shows names the line for
 * assistive technology; it counts people, never names them.
 */
export const LibraryUsageMark = ({
  className,
  usage,
}: {
  className?: string | undefined;
  usage: LibraryUsage;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const label =
    usage.uses === 0
      ? t("knowledge.library.usageNone")
      : t("knowledge.library.usage", {
          uses: usage.uses,
          people: usage.people,
        });
  return (
    <Tooltip
      content={label}
      render={
        <span
          className={cn("flex shrink-0 items-center", className)}
          data-slot="library-usage"
        />
      }
    >
      <Sparkline className="h-4 w-12" label={label} values={usage.weekly} />
      {/* The line's label already says the number. */}
      <span aria-hidden="true" className="ms-1.5 min-w-6 text-end tabular-nums">
        {format.number(usage.uses)}
      </span>
    </Tooltip>
  );
};
