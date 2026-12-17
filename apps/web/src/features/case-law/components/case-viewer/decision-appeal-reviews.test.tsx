import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import type {
  DecisionReviewLink,
  DecisionReviews,
} from "@stll/api-contract/case-law-reviews";

import { FormattingProvider } from "@/i18n/formatting-context";
import en from "@/i18n/langs/en.json";

import {
  DecisionAppealReviews,
  DecisionAppealReviewsHeaderButton,
} from "./decision-appeal-reviews";

const reviews = {
  status: "unknown",
  basis: "available_corpus",
  reviewedBy: [],
  reviewedByTruncated: false,
  reviewsTruncated: false,
  reviews: [
    {
      kind: "appeal",
      reviewingDecisionId: "00000000-0000-4000-8000-000000000701",
      reviewingCaseNumber: "SYN 2/2026",
      reviewingCourt: "Synthetic reviewing court",
      reviewedDecisionId: null,
      reviewedCaseNumber: "SYN 1/2026",
      reviewedCourt: "Synthetic regional court",
      reviewedDecisionDate: "2026-01-16",
      outcome: "unknown",
      source: "metadata",
      evidenceStatus: "conflict",
    },
  ],
} as const satisfies DecisionReviews;

const renderReviews = (country: string, evidence: DecisionReviews = reviews) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={en} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <DecisionAppealReviews country={country} reviews={evidence} />
      </FormattingProvider>
    </IntlProvider>,
  );

test("unresolved review targets retain court and calendar date", () => {
  const html = renderReviews("CZE");
  expect(html).toContain("Synthetic regional court");
  expect(html).toContain("SYN 1/2026");
  expect(html).toContain('dateTime="2026-01-16"');
  expect(html).toContain("Jan 16, 2026");
  expect(html).not.toContain("href=");
});

test("incomplete review evidence does not assert a publisher-opening disagreement", () => {
  const html = renderReviews("CZE");
  expect(html).toContain("The review evidence is incomplete or conflicting.");
  expect(html).not.toContain(
    "publisher metadata and opening paragraph disagree",
  );
  expect(renderReviews("EU")).toContain("SYN 1/2026");
  expect(renderReviews("SVK")).toBe("");
});

test("a decision with no appeal review has no row at all", () => {
  expect(
    renderReviews("CZE", {
      status: "none_found",
      reason: "no_link_in_corpus",
      basis: "available_corpus",
      reviewedBy: [],
      reviewedByTruncated: false,
      reviews: [],
      reviewsTruncated: false,
    }),
  ).toBe("");
});

test("a decision another decision reviews shows the row with its outcome", () => {
  const html = renderReviews("CZE", {
    status: "upheld",
    basis: "available_corpus",
    reviewedBy: [
      {
        ...reviews.reviews[0],
        reviewedDecisionId: "00000000-0000-4000-8000-000000000702",
        outcome: "upheld",
        evidenceStatus: "consistent",
      },
    ],
    reviewedByTruncated: false,
    reviews: [],
    reviewsTruncated: false,
  });
  expect(html).toContain("Appeal review");
  expect(html).toContain("Left standing");
  expect(html).toContain("SYN 2/2026");
  expect(html).toContain("href=");
});

test("a decision that only reviews another shows that review, with no claim about its own", () => {
  const html = renderReviews("CZE", {
    status: "none_found",
    reason: "no_link_in_corpus",
    basis: "available_corpus",
    reviewedBy: [],
    reviewedByTruncated: false,
    reviews: reviews.reviews,
    reviewsTruncated: false,
  });
  expect(html).toContain("Appeal review");
  expect(html).toContain("SYN 1/2026");
  expect(html).not.toContain("reviewing decision found");
  expect(html).not.toContain("available corpus");
});

const renderHeaderButton = (
  country: string,
  evidence: DecisionReviews = reviews,
) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={en} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <DecisionAppealReviewsHeaderButton
          country={country}
          reviews={evidence}
        />
      </FormattingProvider>
    </IntlProvider>,
  );

test("the top row names the review status and keeps the section for its popover", () => {
  const html = renderHeaderButton("CZE");
  expect(html).toContain('aria-label="Appeal review: Outcome unknown"');
  expect(html).toContain("Outcome unknown");
  // The section itself opens on demand, so the page holds no band for it.
  expect(html).not.toContain("Synthetic regional court");
});

test("the top row shows the section's name when the decision has no status of its own", () => {
  const html = renderHeaderButton("CZE", {
    ...reviews,
    status: "none_found",
    reason: "no_link_in_corpus",
  });
  expect(html).toContain('aria-label="Appeal review"');
});

test("the top row holds nothing for a decision without reviews or outside the corpus", () => {
  expect(renderHeaderButton("SVK")).toBe("");
  expect(
    renderHeaderButton("CZE", { ...reviews, reviews: [], reviewedBy: [] }),
  ).toBe("");
});

test("an EU ruling set aside says so without claiming whether entirely", () => {
  const html = renderReviews("EU", {
    status: "set_aside_in_whole_or_part",
    basis: "available_corpus",
    reviewedBy: [
      {
        ...reviews.reviews[0],
        reviewedDecisionId: "00000000-0000-4000-8000-000000000702",
        outcome: "set_aside_in_whole_or_part",
        evidenceStatus: "metadata_only",
      },
    ],
    reviewedByTruncated: false,
    reviews: [],
    reviewsTruncated: false,
  });
  expect(html).toContain("Set aside in whole or in part");
  expect(html).not.toContain("Overturned");
  expect(html).not.toContain("Partly overturned");
});

test("an EU ruling with no appeal in the Court's data says exactly that, never that none exists", () => {
  const silent = {
    status: "none_recorded",
    reason: "none_in_court_data_held",
    basis: "available_corpus",
    reviewedBy: [],
    reviews: [],
    reviewedByTruncated: false,
    reviewsTruncated: false,
  } satisfies DecisionReviews;
  const html = renderReviews("EU", silent);
  expect(html).toContain("No appeal recorded in the Court&#x27;s data we hold");
  expect(html).not.toContain("Left standing");
  expect(renderHeaderButton("EU", silent)).toContain(
    'aria-label="Appeal review"',
  );
});

test("a Court of Justice ruling says nothing about appeals against it and still lists the rulings it reviewed", () => {
  const silent = {
    status: "not_applicable",
    reason: "last_instance_court",
    basis: "available_corpus",
    reviewedBy: [],
    reviews: [],
    reviewedByTruncated: false,
    reviewsTruncated: false,
  } satisfies DecisionReviews;
  expect(renderReviews("EU", silent)).toBe("");
  expect(renderHeaderButton("EU", silent)).toBe("");
  // A reading that may lack a remedy is no appeal status either.
  const partial = {
    ...silent,
    reason: "remedies_partial",
  } satisfies DecisionReviews;
  expect(renderReviews("EU", partial)).toBe("");
  expect(renderHeaderButton("EU", partial)).toBe("");
  const reviewing = {
    ...silent,
    reviews: [
      {
        ...reviews.reviews[0],
        outcome: "set_aside_in_whole_or_part",
        evidenceStatus: "metadata_only",
      },
    ],
  } satisfies DecisionReviews;
  const html = renderReviews("EU", reviewing);
  expect(html).toContain("Set aside in whole or in part");
  expect(html).not.toContain("No appeal recorded");
  expect(html).not.toContain("Left standing");
});

test("a final ruling whose docket holds an unlinked remedy says so, alone and beside the remedies it lists", () => {
  const line = "A later proceeding in this case may concern this ruling.";
  const unlinked = {
    status: "not_applicable",
    reason: "remedy_unlinked",
    basis: "available_corpus",
    reviewedBy: [],
    reviews: [],
    reviewedByTruncated: false,
    reviewsTruncated: false,
  } satisfies DecisionReviews;
  const alone = renderReviews("EU", unlinked);
  expect(alone).toContain(line);
  expect(renderHeaderButton("EU", unlinked)).toContain(
    'aria-label="Related proceedings"',
  );
  const rectified = {
    ...unlinked,
    reviewedBy: [
      {
        ...reviews.reviews[0],
        kind: "rectification",
        evidenceStatus: "metadata_only",
      },
    ],
  } satisfies DecisionReviews;
  const beside = renderReviews("EU", rectified);
  expect(beside).toContain(line);
  expect(beside).toContain("Rectified by");
  for (const html of [alone, beside]) {
    expect(html).toContain("Related proceedings");
    expect(html).not.toContain("Appeal review");
  }
  // The same remedies with nothing left unlinked add no such line.
  expect(
    renderReviews("EU", { ...rectified, reason: "last_instance_court" }),
  ).not.toContain(line);
});

test("unread reviewers add neither a row nor a status chip", () => {
  const unread = {
    status: "not_read",
    reason: "reviews_not_extracted_check_court_register",
    basis: "available_corpus",
    reviewedBy: [],
    reviews: [],
    reviewedByTruncated: false,
    reviewsTruncated: false,
  } satisfies DecisionReviews;
  expect(renderReviews("CZE", unread)).toBe("");
  expect(renderHeaderButton("CZE", unread)).toBe("");
});

test("a rectified or revised ruling says which remedy, in both directions, never in appeal wording", () => {
  const final = {
    status: "not_applicable",
    reason: "last_instance_court",
    basis: "available_corpus",
    reviewedByTruncated: false,
    reviewsTruncated: false,
  } as const;
  const remedy = (
    kind: DecisionReviewLink["kind"],
    outcome: DecisionReviewLink["outcome"],
    reviewingCaseNumber: string,
  ) =>
    ({
      ...reviews.reviews[0],
      kind,
      outcome,
      reviewingCaseNumber,
      reviewedDecisionId: "00000000-0000-4000-8000-000000000702",
      reviewedCaseNumber: "C-1/20",
      reviewedCourt: "Court of Justice",
      source: "metadata",
      evidenceStatus: "metadata_only",
    }) satisfies DecisionReviewLink;
  const remedies = [
    remedy("rectification", "unknown", "C-1/20 P-REC"),
    remedy("revision", "set_aside_in_whole_or_part", "C-1/20 P-REV"),
    remedy("revision", "upheld", "C-1/20 P-REV"),
    remedy("revision", "unknown", "C-1/20 P-REV"),
    remedy("unclassified", "unknown", "C-1/20 P TO"),
  ];
  const ruling = renderReviews("EU", {
    ...final,
    reviewedBy: remedies,
    reviews: [],
  });
  for (const wording of [
    "Rectified by",
    "Revised by",
    "Revision refused, the ruling stands:",
    "Revision sought, outcome unknown:",
    "Later proceeding of a kind not stated:",
    "Related proceedings",
  ]) {
    expect({ wording, shown: ruling.includes(wording) }).toEqual({
      wording,
      shown: true,
    });
  }
  const remedyPage = renderReviews("EU", {
    ...final,
    reviewedBy: [],
    reviews: remedies,
  });
  for (const wording of [
    "Rectifies",
    "Revises",
    "Refuses to revise",
    "Seeks revision of",
    "Concerns",
  ]) {
    expect({ wording, shown: remedyPage.includes(wording) }).toEqual({
      wording,
      shown: true,
    });
  }
  for (const html of [
    ruling,
    remedyPage,
    renderHeaderButton("EU", { ...final, reviewedBy: remedies, reviews: [] }),
  ]) {
    for (const appealWording of [
      "Appeal review",
      "Left standing",
      "Set aside in whole or in part",
      "Outcome unknown",
    ]) {
      expect({ appealWording, shown: html.includes(appealWording) }).toEqual({
        appealWording,
        shown: false,
      });
    }
  }
  // An appeal beside nothing else keeps its appeal title and outcome.
  expect(renderReviews("EU")).toContain("Appeal review");
});
