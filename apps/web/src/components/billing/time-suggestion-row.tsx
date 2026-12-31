import { useTranslations } from "use-intl";

import type { TimeEntrySuggestion } from "@stll/api-contract/time-entry-types";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { MAX_DAY_MINUTES } from "@stll/ui/duration-field";
import { PencilIcon } from "@stll/ui/icons";
import { ReviewDecisionActions } from "@stll/ui/review-decision-actions";
import { TruncatedText } from "@stll/ui/truncated-text";
import { typedCharacter } from "@stll/ui/typed-character";

import { timeEntryActionLabel } from "@/components/billing/time-entry-copy.logic";
import { composeSuggestionNarrative } from "@/components/billing/time-suggestion-copy.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { formatMinutes } from "@/lib/workspaces/format-duration";

const DETAIL_SEPARATOR = " · ";

/** Work inside one minute shows a single time: "8:19 – 8:19" says nothing
 *  and seconds say more than anyone bills. */
const suggestionTimeRange = (
  formatTime: (date: Date) => string,
  start: Date,
  end: Date,
) => {
  const startLabel = formatTime(start);
  const endLabel = formatTime(end);
  return startLabel === endLabel ? startLabel : `${startLabel} – ${endLabel}`;
};

export type TimeSuggestionRowActions = {
  onAccept: (suggestion: TimeEntrySuggestion, narrative: string) => void;
  onEdit: (suggestion: TimeEntrySuggestion, narrative: string) => void;
  onDismiss: (suggestion: TimeEntrySuggestion) => void;
};

type TimeSuggestionRowProps = TimeSuggestionRowActions & {
  suggestion: TimeEntrySuggestion;
  /** Disabled while this suggestion's own decision is in flight. */
  busy: boolean;
  /** Why the day takes no time; null when it does. Dismissing stays open. */
  acceptRefusal: string | null;
  /** Shown above the narrative where suggestions from several matters mix. */
  matterName?: string;
};

/**
 * One suggested entry: what was done, how long it took, and the decision.
 * Accept names itself, so time is never logged by a press on the row; Edit
 * and Dismiss answer as shortcuts (E, Delete) while the actions have focus,
 * so a keyboard pass over a day needs no pointer.
 */
export const TimeSuggestionRow = ({
  suggestion,
  busy,
  acceptRefusal,
  matterName,
  onAccept,
  onEdit,
  onDismiss,
}: TimeSuggestionRowProps) => {
  const t = useTranslations("billing.suggestions");
  const tCommon = useTranslations("common");
  const tDuration = useTranslations("billing.durationField");
  const format = useFormatter();
  const narrative = composeSuggestionNarrative(suggestion.evidence, {
    unnamedRecord: t("unnamedRecord"),
  });
  const timeRange = suggestionTimeRange(
    (date) => format.dateTime(date, { timeStyle: "short" }),
    new Date(suggestion.startedAt),
    new Date(suggestion.endedAt),
  );

  const detail = (() => {
    if (suggestion.alreadyCovered) {
      return t("alreadyCovered");
    }
    const duration = formatMinutes(suggestion.engagedMinutes);
    return suggestion.durationMinutes > suggestion.engagedMinutes
      ? t("engagedTimeRounded", {
          duration,
          rounded: formatMinutes(suggestion.durationMinutes),
        })
      : t("engagedTime", { duration });
  })();

  return (
    <li className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 sm:flex-nowrap">
      <span className="min-w-0 flex-1 max-sm:basis-full">
        {matterName !== undefined && (
          <TruncatedText
            className="text-muted-foreground text-xs"
            render={<BidiText as="span" />}
          >
            {matterName}
          </TruncatedText>
        )}
        <TruncatedText
          className="text-sm font-medium"
          render={<BidiText as="span" />}
        >
          {narrative}
        </TruncatedText>
        <span className="text-muted-foreground block text-xs tabular-nums">
          <bdi>{timeRange}</bdi>
          {DETAIL_SEPARATOR}
          {detail}
        </span>
      </span>
      <span className="shrink-0 text-sm font-medium tabular-nums max-sm:me-auto">
        {formatMinutes(suggestion.durationMinutes)}
      </span>
      <div
        aria-keyshortcuts="E Delete Backspace"
        aria-label={narrative}
        className="flex shrink-0 items-center gap-1.5"
        onKeyDown={(event) => {
          // A held key never dismisses more than one suggestion.
          if (busy || event.repeat) {
            return;
          }
          const character = typedCharacter(event.nativeEvent);
          // Modified deletes stay with the browser and assistive technology.
          const plainDelete =
            (event.key === "Delete" || event.key === "Backspace") &&
            !(event.altKey || event.ctrlKey || event.metaKey);
          if (character === "e" || character === "E") {
            event.preventDefault();
            if (acceptRefusal === null) {
              onEdit(suggestion, narrative);
            }
          } else if (plainDelete) {
            event.preventDefault();
            onDismiss(suggestion);
          }
        }}
        role="toolbar"
        tabIndex={-1}
      >
        <Button
          aria-label={timeEntryActionLabel(tCommon("edit"), narrative)}
          disabled={busy || acceptRefusal !== null}
          disabledReason={acceptRefusal ?? tCommon("saving")}
          onClick={() => onEdit(suggestion, narrative)}
          size="icon-sm"
          variant="ghost"
        >
          <PencilIcon />
        </Button>
        <ReviewDecisionActions
          acceptDisabledReason={
            acceptRefusal ??
            (suggestion.durationMinutes > MAX_DAY_MINUTES
              ? tDuration("tooLong")
              : undefined)
          }
          acceptLabel={tCommon("accept")}
          acceptName={timeEntryActionLabel(tCommon("accept"), narrative)}
          // The shortcuts the row answers, shown on hover and on focus.
          acceptTooltip={t("keyboardHint")}
          applyingReason={tCommon("saving")}
          emphasis="quiet"
          onAccept={() => onAccept(suggestion, narrative)}
          onReject={() => onDismiss(suggestion)}
          rejectLabel={tCommon("dismiss")}
          rejectName={timeEntryActionLabel(tCommon("dismiss"), narrative)}
          state={busy ? "applying" : "pending"}
        />
      </div>
    </li>
  );
};
