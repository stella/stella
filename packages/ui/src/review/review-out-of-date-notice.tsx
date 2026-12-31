import type { ReactNode } from "react";

import { Button } from "../components/button";
import { cn } from "../lib/utils";

export type ReviewOutOfDateTone = "warning" | "muted";

/**
 * One reason a review has fallen behind. Carries its own key so the list is
 * never rendered by array index: reasons come and go independently (the
 * document changed, the playbook moved on, the source was deleted) and each
 * one has a stable identity at its call site.
 */
export type ReviewOutOfDateReason = {
  id: string;
  label: ReactNode;
};

type ReviewOutOfDateNoticeProps = {
  reasons: readonly ReviewOutOfDateReason[];
  actionLabel?: ReactNode;
  onAction?: (() => void) | undefined;
  /** The action is running: its button shows it and takes no second press. */
  actionPending?: boolean;
  /** Why the action is not available now, shown on hover over it. */
  actionDisabledReason?: string | undefined;
  /** Another way on, shown before the action or alone; sized `xs` like it. */
  secondaryAction?: ReactNode;
  tone?: ReviewOutOfDateTone;
  className?: string;
};

/**
 * What a review no longer reflects. Every applicable reason is listed
 * together: they are different reasons to run again, and a reviewer working
 * through findings should see each one rather than the first.
 */
export const ReviewOutOfDateNotice = ({
  reasons,
  actionLabel,
  onAction,
  actionPending = false,
  actionDisabledReason,
  secondaryAction,
  tone = "warning",
  className,
}: ReviewOutOfDateNoticeProps) => {
  if (reasons.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "mb-2 rounded-lg border px-3 py-2",
        TONE_CLASS[tone],
        // A named notice container opts into side-by-side actions.
        "@3xl/notice:flex @3xl/notice:items-center @3xl/notice:justify-between @3xl/notice:gap-4",
        className,
      )}
      data-slot="review-out-of-date-notice"
    >
      <ul className="space-y-1 text-xs">
        {reasons.map((reason) => (
          <li key={reason.id}>{reason.label}</li>
        ))}
      </ul>
      {(onAction !== undefined || secondaryAction !== undefined) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 @3xl/notice:mt-0 @3xl/notice:max-w-1/2 @3xl/notice:shrink-0 @3xl/notice:justify-end">
          {secondaryAction}
          {onAction !== undefined && (
            <Button
              disabled={actionDisabledReason !== undefined}
              disabledReason={actionDisabledReason}
              loading={actionPending}
              onClick={onAction}
              size="xs"
              variant="outline"
            >
              {actionLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
};

const TONE_CLASS = {
  warning: "border-warning/30 bg-warning/10 text-warning-foreground",
  muted: "border-border bg-muted-subtle text-muted-foreground",
} as const satisfies Record<ReviewOutOfDateTone, string>;
