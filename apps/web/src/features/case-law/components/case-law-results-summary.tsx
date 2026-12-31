import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { SEARCH_TOTAL_TYPE, type SearchTotal } from "@stll/api-contract/search";
import { InlineSkeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

import { DECISION_LIST_HEADING_KEYS } from "@/features/case-law/decision-order.logic";
import type { DecisionOrder } from "@/features/case-law/decision-order.logic";

type CaseLawResultsSummaryProps = {
  exactCount: number;
  /** The result set shown and its order, which a listing's heading names. */
  order: DecisionOrder;
  /** The count still answers the previous search; say so without hiding it. */
  isRefreshing: boolean;
  relaxedHitCount: number | undefined;
  total: SearchTotal;
  /**
   * The count is on its way in the search's own description request: the
   * line holds its place, shimmering, rather than growing once it arrives.
   */
  totalPending: boolean;
};

export const CaseLawResultsSummary = ({
  isRefreshing,
  ...summary
}: CaseLawResultsSummaryProps) => {
  const text = useResultsSummaryText(summary);
  // Nothing to say takes no place in the row, not even a gap.
  if (text === null) {
    return null;
  }
  return (
    <div
      aria-busy={isRefreshing}
      className={cn(
        "transition-opacity duration-200",
        isRefreshing && "opacity-56",
      )}
    >
      {text}
    </div>
  );
};

const useResultsSummaryText = ({
  exactCount,
  order,
  relaxedHitCount = 0,
  total,
  totalPending,
}: Omit<CaseLawResultsSummaryProps, "isRefreshing">) => {
  const t = useTranslations();

  if (order.type === "browse") {
    return (
      <h2 className="text-muted-foreground text-xs font-medium">
        {t(DECISION_LIST_HEADING_KEYS[order.sort])}
      </h2>
    );
  }
  if (order.type === "identity" && exactCount > 1) {
    return (
      <p className="text-xs">
        {t("caseLaw.sameCaseNumber", { count: exactCount })}
      </p>
    );
  }
  if (relaxedHitCount > 0) {
    if (total.type === SEARCH_TOTAL_TYPE.NOT_COUNTED) {
      return (
        <p aria-busy={totalPending} className="text-xs tabular-nums">
          {t("caseLaw.pagination.partialMatchCount", {
            relaxedCount: relaxedHitCount,
          })}
          {totalPending && (
            <InlineSkeleton className="ms-2 inline-block h-3 w-24 align-middle" />
          )}
        </p>
      );
    }
    if (total.type === SEARCH_TOTAL_TYPE.ESTIMATE) {
      return (
        <p className="text-xs tabular-nums">
          {t("caseLaw.pagination.estimatedMatchCounts", {
            exactCount: total.count,
            relaxedCount: relaxedHitCount,
          })}
        </p>
      );
    }
    return (
      <p className="text-xs tabular-nums">
        {t("caseLaw.pagination.matchCounts", {
          exactCount: total.count,
          relaxedCount: relaxedHitCount,
        })}
      </p>
    );
  }
  switch (total.type) {
    case SEARCH_TOTAL_TYPE.EXACT:
      return (
        <p className="text-xs tabular-nums">
          {t("search.resultCount", {
            count: total.count,
          })}
        </p>
      );
    case SEARCH_TOTAL_TYPE.ESTIMATE:
      return (
        <p className="text-xs tabular-nums">
          {t("caseLaw.pagination.estimatedResultCount", {
            count: total.count,
          })}
        </p>
      );
    case SEARCH_TOTAL_TYPE.NOT_COUNTED:
      return totalPending ? (
        <p aria-busy className="text-xs">
          <InlineSkeleton className="inline-block h-3 w-24 align-middle" />
        </p>
      ) : null;
    default:
      total satisfies never;
      return panic("Unhandled search total");
  }
};
