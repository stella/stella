import { useId, useRef } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { FollowUpIcon } from "@stll/ui/icons";
import { Text } from "@stll/ui/text";
import { cn } from "@stll/ui/utils";

import type { ChatThreadId } from "@/features/chat/chat-thread-ref-types";
import { useAnalytics } from "@/lib/analytics/provider";
import type { FollowupSurface } from "@/lib/analytics/types";

/** More than three reads as a menu to scan, not a next step to take. */
const MAX_FOLLOWUPS = 3;

/**
 * A suggestion's type, one step below the answer it follows (`text-base`
 * prose, or the compact overlay's 13px), so the answer stays the thing read.
 */
const FOLLOWUP_TEXT_CLASS = {
  compact: "text-xs sm:text-xs",
  default: "text-sm sm:text-sm",
} as const;

/** How dense the transcript's answers are set; the suggestions follow. */
type SuggestedFollowupsDensity = keyof typeof FOLLOWUP_TEXT_CLASS;

export type SuggestedFollowupsProps = {
  analyticsSurface: FollowupSurface;
  /** The answer the suggestions continue; it keys the shown set. */
  messageId: string;
  /**
   * Called when a suggestion is chosen. The caller sets the composer content
   * and submits through `controller.submit`, so the normal `clearDraft` /
   * `clearContent` path runs.
   */
  onSelect: (prompt: string) => void;
  /** Prompts already gated by `resolveSuggestedPromptsAvailability`. */
  prompts: readonly string[];
  threadId: ChatThreadId;
};

/**
 * What to ask next, at the end of the answer it follows: a small heading and
 * up to three quiet rows that wrap like text. They sit in the transcript's
 * flow after the answer's actions, so they never float over the answer or
 * scroll sideways above the composer.
 */
export const SuggestedFollowups = ({
  analyticsSurface,
  density,
  messageId,
  onSelect,
  prompts,
  threadId,
}: SuggestedFollowupsProps & { density: SuggestedFollowupsDensity }) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const headingId = useId();
  const shownSuggestionSetsRef = useRef(new Set<string>());
  const shown = prompts.slice(0, MAX_FOLLOWUPS);
  // Dedupe stays client-side: the thread keys the shown set, never an event.
  const suggestionSetKey = `${threadId}:${messageId}:${JSON.stringify(shown)}`;

  useExternalSyncEffect(() => {
    if (
      shown.length === 0 ||
      shownSuggestionSetsRef.current.has(suggestionSetKey)
    ) {
      return;
    }
    shownSuggestionSetsRef.current.add(suggestionSetKey);
    analytics.captureFollowupShown({
      count: shown.length,
      source: "generated",
      surface: analyticsSurface,
    });
  }, [analytics, analyticsSurface, shown.length, suggestionSetKey]);

  if (shown.length === 0) {
    return null;
  }

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-0.5 pt-3"
      data-chat-follow-ups=""
    >
      <h3 id={headingId}>
        <Text variant="meta">{t("chat.nextSteps")}</Text>
      </h3>
      <ul className="flex flex-col">
        {shown.map((prompt, index) => (
          // The message keys each row, so the next answer's set is new rows
          // even when it has as many prompts; the position is what we measure.
          <li key={`${messageId}:${String(index)}`}>
            <Button
              // The row's padding sits outside the column, so its arrow lines
              // up with the answer's text above it. Rows are list rows, not
              // touch tiles: compact on a fine pointer, 44px on a coarse one.
              className={cn(
                "-ms-2.5 min-h-8 pointer-coarse:min-h-11",
                FOLLOWUP_TEXT_CLASS[density],
              )}
              layout="wrap"
              onClick={() => {
                const selected =
                  shown.at(index) ??
                  panic(`Unknown suggested follow-up index: ${String(index)}`);
                analytics.captureFollowupSelected({
                  index,
                  source: "generated",
                  surface: analyticsSurface,
                  via: "row",
                });
                onSelect(selected);
              }}
              size="sm"
              variant="muted"
            >
              <DirectionalIcon icon={FollowUpIcon} />
              <span dir="auto">{prompt}</span>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
};
