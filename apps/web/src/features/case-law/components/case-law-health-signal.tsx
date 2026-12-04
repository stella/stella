import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { ReviewStatusDot } from "@stll/ui/review-severity-dot";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";
import { cn } from "@stll/ui/utils";

import type { caseLawCorpusStatusOptions } from "@/features/case-law/queries/decisions";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { parseDeterministicDate } from "@/lib/deterministic-date";
import { CALENDAR_DATE_FORMAT } from "@/lib/relative-time";

/**
 * How current a country's or a source's case law is. The API derives it once,
 * for the coverage page and for the badge beside the search box alike, so the
 * two can never disagree about the same country.
 */
export type CaseLawHealth = CaseLawCorpusStatus["health"];

type CaseLawCorpusStatus = Awaited<
  ReturnType<
    NonNullable<ReturnType<typeof caseLawCorpusStatusOptions>["queryFn"]>
  >
>;

/**
 * One source's state, with what each state is dated by: a failing source
 * since when, a paused one when it asks again. The coverage page and the
 * badge receive the same value.
 */
export type CaseLawSourceHealth =
  CaseLawCorpusStatus["sources"][number]["health"];

/**
 * One word per freshness state. The dot beside it carries the same state as a
 * tone, never on its own: colour is the second reading of the word, not the
 * only one.
 */
export const CASE_LAW_HEALTH_LABEL_KEYS = {
  current: "caseLaw.coverage.healthCurrent",
  delayed: "caseLaw.coverage.healthDelayed",
  disabled: "caseLaw.coverage.healthDisabled",
  snapshot: "caseLaw.coverage.healthSnapshot",
  stalled: "caseLaw.coverage.healthStalled",
  unknown: "caseLaw.coverage.healthUnknown",
} as const satisfies Record<CaseLawHealth, TranslationKey>;

/**
 * `disabled`, `snapshot` and `unknown` are neutral on purpose: a source
 * switched off on purpose, a fixed release, and one that has never run, are
 * not faults and must not read as one beside a court that genuinely stopped
 * answering.
 */
export const CASE_LAW_HEALTH_TONES = {
  current: "success",
  delayed: "warning",
  disabled: "neutral",
  snapshot: "neutral",
  stalled: "destructive",
  unknown: "neutral",
  // A source whose latest cycles fail is a fault, whatever its last
  // success; a paused one waits for its daily attempt.
  failing: "destructive",
  parked: "warning",
  // Nothing asks it while the rest run: not broken, not scheduled.
  "not-run": "warning",
} as const satisfies Record<CaseLawSourceHealth["state"], ReviewStatusTone>;

/** An instant as the calendar day a state is dated by; unreadable, as given. */
export const caseLawStateDay = (
  format: ReturnType<typeof useFormatter>,
  instant: string,
): string => {
  const date = parseDeterministicDate(instant);
  return date === null ? instant : format.dateTime(date, CALENDAR_DATE_FORMAT);
};

/** A source's state as words, dated where the state carries a date. */
export const CaseLawSourceHealthLabel = ({
  health,
}: {
  health: CaseLawSourceHealth;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const day = (instant: string) => caseLawStateDay(format, instant);
  switch (health.state) {
    case "current":
    case "delayed":
    case "stalled":
    case "disabled":
    case "snapshot":
    case "unknown":
      return t(CASE_LAW_HEALTH_LABEL_KEYS[health.state]);
    case "failing":
      return t("caseLaw.coverage.healthFailing", { date: day(health.since) });
    case "parked":
      return t("caseLaw.coverage.healthParked", {
        date: day(health.nextAttemptAt),
      });
    case "not-run":
      return health.lastAttemptAt === null
        ? t("caseLaw.coverage.healthNotRunYet")
        : t("caseLaw.coverage.healthNotRun", {
            date: day(health.lastAttemptAt),
          });
    default:
      health satisfies never;
      return panic("Unhandled case-law source health");
  }
};

/** Freshness as a word, with the dot as its second reading and never its only one. */
export const CaseLawHealthSignal = ({
  className,
  health,
}: {
  className?: string;
  health: CaseLawHealth;
}) => {
  const t = useTranslations();

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap",
        className,
      )}
    >
      <ReviewStatusDot tone={CASE_LAW_HEALTH_TONES[health]} />
      {t(CASE_LAW_HEALTH_LABEL_KEYS[health])}
    </span>
  );
};

/** A source's state as words, with the dot as its second reading. */
export const CaseLawSourceHealthSignal = ({
  className,
  health,
}: {
  className?: string;
  health: CaseLawSourceHealth;
}) => (
  <span
    className={cn(
      "inline-flex items-center gap-1.5 whitespace-nowrap",
      className,
    )}
  >
    <ReviewStatusDot tone={CASE_LAW_HEALTH_TONES[health.state]} />
    <CaseLawSourceHealthLabel health={health} />
  </span>
);
