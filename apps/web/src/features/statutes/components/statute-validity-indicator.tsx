import { useTranslations } from "use-intl";

import { legislationWindowEnd } from "@stll/api-contract/legislation-expression";
import type {
  LegislationExpressionEligibility,
  LegislationWindowEnd,
} from "@stll/api-contract/legislation-expression";
import { ReviewStatusDot } from "@stll/ui/review-severity-dot";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";
import { cn } from "@stll/ui/utils";

import type { PublicStatuteVersion } from "@/features/statutes/queries/statutes";
import { ineligibleExpressionLabelKey } from "@/features/statutes/statute-expression";
import {
  resolveStatuteDisplayStatus,
  STATUTE_STATUS_LABEL_KEYS,
  type StatuteDisplayStatus,
} from "@/features/statutes/statute-status";
import { useStatuteWindowFormat } from "@/lib/statutes/use-statute-window-format";

const STATUS_TONE = {
  current: "success",
  draft: "warning",
  future: "neutral",
  historical: "warning",
  repealed: "warning",
  unknown: "neutral",
} as const satisfies Record<StatuteDisplayStatus, ReviewStatusTone>;

const STATUS_DOT_CLASS = {
  current: undefined,
  draft: undefined,
  future: "bg-info",
  historical: undefined,
  repealed: undefined,
  unknown: undefined,
} as const satisfies Record<StatuteDisplayStatus, string | undefined>;

type StatuteValidityIndicatorProps = {
  expression: LegislationExpressionEligibility &
    Pick<PublicStatuteVersion, "claimCutoff" | "windowDispositionBasis">;
  status: string;
  statusDay: string;
  validFrom: string | null;
  validTo: string | null;
};

/**
 * One status signal shared by the reader header and version history. A
 * version that cannot apply is never drawn in an in-force colour, whatever
 * its stored status; `expression` is null where the surface does not know.
 */
export const StatuteStatusDot = ({
  end,
  expression,
  status,
  statusDay,
  validFrom,
}: {
  end: LegislationWindowEnd;
  expression: LegislationExpressionEligibility | null;
  status: string;
  statusDay: string;
  validFrom: string | null;
}) => {
  const displayStatus = resolveStatuteDisplayStatus({
    status,
    statusDay,
    validFrom,
    end,
  });

  if (
    expression === null ||
    ineligibleExpressionLabelKey(expression) !== null
  ) {
    return <ReviewStatusDot tone="neutral" />;
  }

  return (
    <ReviewStatusDot
      className={cn(
        displayStatus === null ? undefined : STATUS_DOT_CLASS[displayStatus],
      )}
      tone={displayStatus === null ? "warning" : STATUS_TONE[displayStatus]}
    />
  );
};

/**
 * Current-or-old signal and the exact validity window, shared by readers. A
 * version that cannot apply is named for what it is, and its window reads as
 * the dates its publisher stated.
 */
export const StatuteValidityIndicator = ({
  expression,
  status,
  statusDay,
  validFrom,
  validTo,
}: StatuteValidityIndicatorProps) => {
  const t = useTranslations();
  const { versionRange } = useStatuteWindowFormat();
  const end = legislationWindowEnd({ ...expression, versionValidTo: validTo });
  const displayStatus = resolveStatuteDisplayStatus({
    status,
    statusDay,
    validFrom,
    end,
  });
  const ineligibleLabel = ineligibleExpressionLabelKey(expression);
  const range = versionRange(expression, { validFrom, end });
  const lifecycleLabel =
    displayStatus === null
      ? status
      : t(STATUTE_STATUS_LABEL_KEYS[displayStatus]);
  const statusLabel =
    ineligibleLabel === null ? lifecycleLabel : t(ineligibleLabel);

  return (
    <div className="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      <StatuteStatusDot
        end={end}
        expression={expression}
        status={status}
        statusDay={statusDay}
        validFrom={validFrom}
      />
      <span className="text-foreground font-medium">{statusLabel}</span>
      <span>
        {ineligibleLabel === null
          ? range
          : t("statutes.statedWindow", { range })}
      </span>
    </div>
  );
};
