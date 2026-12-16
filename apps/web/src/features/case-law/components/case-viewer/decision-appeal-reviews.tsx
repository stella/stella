import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  createCaseLawDecisionPath,
  createCaseLawDecisionRouteParams,
} from "@stll/api-contract/case-law-decision-route";
import type {
  DecisionReviewLink,
  DecisionReviews,
} from "@stll/api-contract/case-law-reviews";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "@stll/ui/popover";
import { ReviewStatusDot } from "@stll/ui/review-severity-dot";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import type { ReviewStatusTone } from "@stll/ui/review-status-badge";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  APPEAL_REVIEWS_COUNTRIES,
  DECISION_REVIEWS_CLASS_NAMES,
} from "@/features/case-law/components/case-viewer/decision-appeal-reviews.pending";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { formatDecisionDate } from "@/lib/decision-date";

// A decision that no other decision reviews shows no status: the row exists
// only for the reviews it lists, or for what an EU ruling's answer says of
// itself (`answerNoteOf`).
type ShownStatus = Exclude<
  DecisionReviews["status"],
  "none_found" | "not_read" | "none_recorded" | "not_applicable"
>;

const STATUS_LABEL = {
  upheld: "caseLaw.viewer.appealReviews.upheld",
  overturned: "caseLaw.viewer.appealReviews.overturned",
  partly: "caseLaw.viewer.appealReviews.partly",
  set_aside_in_whole_or_part:
    "caseLaw.viewer.appealReviews.setAsideInWholeOrPart",
  under_review: "caseLaw.viewer.appealReviews.underReview",
  pending: "caseLaw.viewer.appealReviews.underReview",
  unknown: "caseLaw.viewer.appealReviews.unknown",
} as const satisfies Record<
  ShownStatus | DecisionReviewLink["outcome"],
  TranslationKey
>;

const SOURCE_LABEL = {
  metadata: "caseLaw.viewer.appealReviews.sourceMetadata",
  opening: "caseLaw.viewer.appealReviews.sourceOpening",
  history: "caseLaw.viewer.appealReviews.sourceHistory",
} as const satisfies Record<DecisionReviewLink["source"], TranslationKey>;

const STATUS_TONE = {
  upheld: "neutral",
  overturned: "warning",
  partly: "warning",
  set_aside_in_whole_or_part: "warning",
  under_review: "neutral",
  pending: "neutral",
  unknown: "neutral",
} as const satisfies Record<
  ShownStatus | DecisionReviewLink["outcome"],
  ReviewStatusTone
>;

/** What a revision decided, by the outcome the link records. */
const REVISION_RESULT = {
  upheld: "refused",
  overturned: "granted",
  partly: "granted",
  set_aside_in_whole_or_part: "granted",
  pending: "sought",
  unknown: "sought",
} as const satisfies Record<
  DecisionReviewLink["outcome"],
  "granted" | "refused" | "sought"
>;

/**
 * Remedy wording, seen from the ruling (`reviewedBy`) and from the remedy
 * (`reviews`). A remedy never reads as an appeal.
 */
const REMEDY_LABEL = {
  reviewedBy: {
    rectification: "caseLaw.viewer.appealReviews.remedyRectifiedBy",
    unclassified: "caseLaw.viewer.appealReviews.remedyUnclassified",
    revision: {
      granted: "caseLaw.viewer.appealReviews.remedyRevisedBy",
      refused: "caseLaw.viewer.appealReviews.remedyRevisionRefused",
      sought: "caseLaw.viewer.appealReviews.remedyRevisionSought",
    },
  },
  reviews: {
    rectification: "caseLaw.viewer.appealReviews.remedyRectifies",
    unclassified: "caseLaw.viewer.appealReviews.remedyConcerns",
    revision: {
      granted: "caseLaw.viewer.appealReviews.remedyRevises",
      refused: "caseLaw.viewer.appealReviews.remedyRefusesRevision",
      sought: "caseLaw.viewer.appealReviews.remedySeeksRevision",
    },
  },
} as const satisfies Record<
  "reviewedBy" | "reviews",
  {
    rectification: TranslationKey;
    unclassified: TranslationKey;
    revision: Record<"granted" | "refused" | "sought", TranslationKey>;
  }
>;

/** The remedy wording of a link, or null for an appeal or review. */
const remedyLabelOf = (
  review: DecisionReviewLink,
  direction: keyof typeof REMEDY_LABEL,
): TranslationKey | null => {
  const labels = REMEDY_LABEL[direction];
  switch (review.kind) {
    case "appeal":
    case "review":
      return null;
    case "rectification":
      return labels.rectification;
    case "unclassified":
      return labels.unclassified;
    case "revision":
      return labels.revision[REVISION_RESULT[review.outcome]];
    default:
      review.kind satisfies never;
      return panic("Unhandled review kind");
  }
};

/** A section holding only remedies is titled without appeal wording. */
const sectionTitleOf = (reviews: DecisionReviews): TranslationKey =>
  [...reviews.reviewedBy, ...reviews.reviews].every(
    (review) => remedyLabelOf(review, "reviews") !== null,
  ) && reviews.status !== "none_recorded"
    ? "caseLaw.viewer.appealReviews.remediesTitle"
    : "caseLaw.viewer.appealReviews.title";

/**
 * What a ruling no appeal lies against says of itself beside the remedies it
 * lists: nothing about appeals, and that a remedy on its docket may be
 * against it. A list that was cut says so below the list.
 */
const finalRulingNoteOf = (
  reason: Extract<DecisionReviews, { status: "not_applicable" }>["reason"],
): TranslationKey | null => {
  switch (reason) {
    case "last_instance_court":
    case "remedies_partial":
      return null;
    case "remedy_unlinked":
      return "caseLaw.viewer.appealReviews.remedyUnlinked";
    default:
      reason satisfies never;
      return panic("Unhandled reason of a final ruling");
  }
};

/** The line the answer itself adds, whatever links it lists, or null. */
const answerNoteOf = (reviews: DecisionReviews): TranslationKey | null => {
  if (reviews.status === "none_recorded") {
    return "caseLaw.viewer.appealReviews.noneRecorded";
  }
  return reviews.status === "not_applicable"
    ? finalRulingNoteOf(reviews.reason)
    : null;
};

/**
 * Whether the row has something to say: a decision reviewed by, or itself
 * reviewing, another decision, or an EU ruling whose answer adds a line.
 */
const hasAppealReviews = (reviews: DecisionReviews): boolean =>
  reviews.reviewedBy.length > 0 ||
  reviews.reviews.length > 0 ||
  answerNoteOf(reviews) !== null;

/** The status chip each status shows, total over the contract's statuses. */
const SHOWN_STATUS = {
  none_found: null,
  not_read: null,
  none_recorded: null,
  not_applicable: null,
  upheld: "upheld",
  overturned: "overturned",
  partly: "partly",
  set_aside_in_whole_or_part: "set_aside_in_whole_or_part",
  under_review: "under_review",
  unknown: "unknown",
} as const satisfies Record<DecisionReviews["status"], ShownStatus | null>;

const shownStatus = (status: DecisionReviews["status"]): ShownStatus | null =>
  SHOWN_STATUS[status];

/** The remedy wording printed before the linked decision, if any. */
const RemedyLabel = ({ label }: { label: TranslationKey | null }) => {
  const t = useTranslations();
  return label === null ? null : (
    <span className="text-muted-foreground text-xs">{t(label)}</span>
  );
};

/** An appeal's or review's outcome; a remedy says its result in words. */
const OutcomeBadge = ({ review }: { review: DecisionReviewLink }) => {
  const t = useTranslations();
  if (remedyLabelOf(review, "reviews") !== null) {
    return null;
  }
  const outcome =
    review.evidenceStatus === "conflict" ? "unknown" : review.outcome;
  return (
    <ReviewStatusBadge tone={STATUS_TONE[outcome]}>
      {t(STATUS_LABEL[outcome])}
    </ReviewStatusBadge>
  );
};

type DecisionAppealReviewsProps = {
  reviews: DecisionReviews;
  country: string;
};

/**
 * Procedural review evidence, distinct from the authority citator. It shows
 * the reviews found and the line an EU ruling's answer adds; a decision with
 * neither has no row at all.
 */
export const DecisionAppealReviews = ({
  reviews,
  country,
}: DecisionAppealReviewsProps) => {
  const t = useTranslations();
  const format = useFormatter();
  type ReviewLinkOptions = { id: string; caseNumber: string; court: string };
  const link = ({ id, caseNumber, court }: ReviewLinkOptions) =>
    createCaseLawDecisionPath(
      createCaseLawDecisionRouteParams({
        caseNumber,
        country,
        court,
        decisionId: id,
        slug: null,
        language: null,
        languageAlternates: null,
      }),
    );
  const hasConflict = [...reviews.reviewedBy, ...reviews.reviews].some(
    ({ evidenceStatus }) => evidenceStatus === "conflict",
  );
  if (
    !APPEAL_REVIEWS_COUNTRIES.includes(country) ||
    !hasAppealReviews(reviews)
  ) {
    return null;
  }
  const status = shownStatus(reviews.status);
  const note = answerNoteOf(reviews);
  const title = t(sectionTitleOf(reviews));
  return (
    <section
      aria-label={title}
      className={DECISION_REVIEWS_CLASS_NAMES.section}
    >
      <div className={DECISION_REVIEWS_CLASS_NAMES.headingRow}>
        <h2 className={DECISION_REVIEWS_CLASS_NAMES.heading}>{title}</h2>
        {status !== null && (
          <ReviewStatusBadge tone={STATUS_TONE[status]}>
            {t(STATUS_LABEL[status])}
          </ReviewStatusBadge>
        )}
      </div>
      {note !== null && (
        <p className="text-muted-foreground text-xs">{t(note)}</p>
      )}
      {hasConflict && (
        <p className="text-warning-foreground text-xs">
          {t("caseLaw.viewer.appealReviews.conflict")}
        </p>
      )}
      {reviews.reviewedBy.length > 0 && (
        <div>
          <h3 className="text-muted-foreground text-xs">
            {t("caseLaw.viewer.appealReviews.reviewedBy")}
          </h3>
          <ul>
            {reviews.reviewedBy.map((review) => (
              <li
                key={`${review.reviewingDecisionId}:${review.reviewedCourt}:${review.reviewedCaseNumber}:${review.reviewedDecisionDate ?? "unknown"}`}
                className="flex flex-wrap items-center gap-2"
              >
                <RemedyLabel label={remedyLabelOf(review, "reviewedBy")} />
                <a
                  href={sanitizeHref(
                    link({
                      id: review.reviewingDecisionId,
                      caseNumber: review.reviewingCaseNumber,
                      court: review.reviewingCourt,
                    }),
                  )}
                  className="inline-flex min-h-11 items-center underline underline-offset-4"
                >
                  <BidiText>{review.reviewingCaseNumber}</BidiText>
                </a>
                <OutcomeBadge review={review} />
                <span className="text-muted-foreground text-xs">
                  {t(SOURCE_LABEL[review.source])}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {reviews.reviews.length > 0 && (
        <div>
          <h3 className="text-muted-foreground text-xs">
            {t("caseLaw.viewer.appealReviews.reviews")}
          </h3>
          <ul>
            {reviews.reviews.map((review) => (
              <li
                key={`${review.reviewedCourt}:${review.reviewedCaseNumber}:${review.reviewedDecisionDate ?? "unknown"}`}
                className="flex flex-wrap items-center gap-2"
              >
                <RemedyLabel label={remedyLabelOf(review, "reviews")} />
                {review.reviewedDecisionId === null ? (
                  <span className="inline-flex flex-wrap items-baseline gap-2">
                    <BidiText>{review.reviewedCourt}</BidiText>
                    <BidiText>{review.reviewedCaseNumber}</BidiText>
                    {review.reviewedDecisionDate !== null && (
                      <time dateTime={review.reviewedDecisionDate}>
                        {formatDecisionDate(
                          review.reviewedDecisionDate,
                          format,
                        )}
                      </time>
                    )}
                  </span>
                ) : (
                  <a
                    href={sanitizeHref(
                      link({
                        id: review.reviewedDecisionId,
                        caseNumber: review.reviewedCaseNumber,
                        court: review.reviewedCourt,
                      }),
                    )}
                    className="inline-flex min-h-11 items-center underline underline-offset-4"
                  >
                    <BidiText>{review.reviewedCaseNumber}</BidiText>
                  </a>
                )}
                <OutcomeBadge review={review} />
                <span className="text-muted-foreground text-xs">
                  {t(SOURCE_LABEL[review.source])}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {(reviews.reviewedByTruncated || reviews.reviewsTruncated) && (
        <p className="text-muted-foreground text-xs">
          {t("caseLaw.viewer.appealReviews.truncated")}
        </p>
      )}
    </section>
  );
};

/**
 * The review section folded into the page's top row: one quiet chip naming
 * the review status (or the section, when the decision has no status of its
 * own) that opens the section in a popover. The reader keeps its height on
 * every screen; on a phone a band above the text cost a third of it.
 */
export const DecisionAppealReviewsHeaderButton = ({
  reviews,
  country,
}: DecisionAppealReviewsProps) => {
  const t = useTranslations();
  if (
    !APPEAL_REVIEWS_COUNTRIES.includes(country) ||
    !hasAppealReviews(reviews)
  ) {
    return null;
  }
  const title = t(sectionTitleOf(reviews));
  const shown = shownStatus(reviews.status);
  const status =
    shown === null
      ? null
      : { label: t(STATUS_LABEL[shown]), tone: STATUS_TONE[shown] };
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            aria-label={status === null ? title : `${title}: ${status.label}`}
            // Narrow on a phone, where the top row also holds the
            // breadcrumb and the shell's own controls.
            className="max-w-28 sm:max-w-40"
            size="xs"
            variant="ghost"
          />
        }
      >
        {status !== null && <ReviewStatusDot tone={status.tone} />}
        <TruncatedText>{status?.label ?? title}</TruncatedText>
      </PopoverTrigger>
      <PopoverPopup
        align="end"
        aria-label={title}
        className="w-[min(24rem,calc(100vw-2rem))]"
      >
        <DecisionAppealReviews country={country} reviews={reviews} />
      </PopoverPopup>
    </Popover>
  );
};
