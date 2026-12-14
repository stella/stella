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
  APPEAL_REVIEWS_COUNTRY,
  DECISION_REVIEWS_CLASS_NAMES,
} from "@/features/case-law/components/case-viewer/decision-appeal-reviews.pending";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { formatDecisionDate } from "@/lib/decision-date";

// A decision that no other decision reviews shows no status: the row exists
// only for the reviews it lists.
type ShownStatus = Exclude<
  DecisionReviews["status"],
  "none_found" | "not_read"
>;

const STATUS_LABEL = {
  upheld: "caseLaw.viewer.appealReviews.upheld",
  overturned: "caseLaw.viewer.appealReviews.overturned",
  partly: "caseLaw.viewer.appealReviews.partly",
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
  under_review: "neutral",
  pending: "neutral",
  unknown: "neutral",
} as const satisfies Record<
  ShownStatus | DecisionReviewLink["outcome"],
  ReviewStatusTone
>;

/** Whether a decision is reviewed by, or itself reviews, another decision. */
const hasAppealReviews = (reviews: DecisionReviews): boolean =>
  reviews.reviewedBy.length > 0 || reviews.reviews.length > 0;

type DecisionAppealReviewsProps = {
  reviews: DecisionReviews;
  country: string;
};

/**
 * Procedural review evidence, distinct from the authority citator. It shows
 * only the reviews found: a decision with none has no row at all.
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
  if (country !== APPEAL_REVIEWS_COUNTRY || !hasAppealReviews(reviews)) {
    return null;
  }
  return (
    <section
      aria-label={t("caseLaw.viewer.appealReviews.title")}
      className={DECISION_REVIEWS_CLASS_NAMES.section}
    >
      <div className={DECISION_REVIEWS_CLASS_NAMES.headingRow}>
        <h2 className={DECISION_REVIEWS_CLASS_NAMES.heading}>
          {t("caseLaw.viewer.appealReviews.title")}
        </h2>
        {reviews.status !== "not_read" && reviews.status !== "none_found" && (
          <ReviewStatusBadge tone={STATUS_TONE[reviews.status]}>
            {t(STATUS_LABEL[reviews.status])}
          </ReviewStatusBadge>
        )}
      </div>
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
                <ReviewStatusBadge
                  tone={
                    STATUS_TONE[
                      review.evidenceStatus === "conflict"
                        ? "unknown"
                        : review.outcome
                    ]
                  }
                >
                  {t(
                    STATUS_LABEL[
                      review.evidenceStatus === "conflict"
                        ? "unknown"
                        : review.outcome
                    ],
                  )}
                </ReviewStatusBadge>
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
                <ReviewStatusBadge
                  tone={
                    STATUS_TONE[
                      review.evidenceStatus === "conflict"
                        ? "unknown"
                        : review.outcome
                    ]
                  }
                >
                  {t(
                    STATUS_LABEL[
                      review.evidenceStatus === "conflict"
                        ? "unknown"
                        : review.outcome
                    ],
                  )}
                </ReviewStatusBadge>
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
  if (country !== APPEAL_REVIEWS_COUNTRY || !hasAppealReviews(reviews)) {
    return null;
  }
  const title = t("caseLaw.viewer.appealReviews.title");
  const status =
    reviews.status === "not_read" || reviews.status === "none_found"
      ? null
      : {
          label: t(STATUS_LABEL[reviews.status]),
          tone: STATUS_TONE[reviews.status],
        };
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
