import type { Ref } from "react";

import { useTranslations } from "use-intl";

import { Sparkline } from "@stll/ui/sparkline";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";
import type { LibraryUsage } from "@/lib/knowledge/intelligence-library.logic";

/** The sentence that says an item's use over the last 90 days: how often
 *  and by how many people, never who. */
export const useLibraryUsageLabel = () => {
  const t = useTranslations();
  return (usage: LibraryUsage) =>
    usage.uses === 0
      ? t("knowledge.library.usageNone")
      : t("knowledge.library.usage", {
          uses: usage.uses,
          people: usage.people,
        });
};

/**
 * An item's use over the last 90 days at a glance: its weekly line, then how
 * often it was used, with `label` (from `useLibraryUsageLabel`) naming the
 * line. It takes no focus of its own: its row is the tooltip's trigger and
 * anchors the tooltip here through `ref`, so the sentence shows on hovering
 * or focusing the row without a second keyboard stop in every row.
 */
export const LibraryUsageMark = ({
  className,
  label,
  ref,
  usage,
}: {
  className?: string | undefined;
  label: string;
  ref?: Ref<HTMLSpanElement> | undefined;
  usage: LibraryUsage;
}) => {
  const format = useFormatter();
  return (
    <span
      className={cn("flex shrink-0 items-center", className)}
      data-slot="library-usage"
      ref={ref}
    >
      <Sparkline className="h-4 w-12" label={label} values={usage.weekly} />
      {/* The line's label already says the number. */}
      <span aria-hidden="true" className="ms-1.5 min-w-6 text-end tabular-nums">
        {format.number(usage.uses)}
      </span>
    </span>
  );
};
