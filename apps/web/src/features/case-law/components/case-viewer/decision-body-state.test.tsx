import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import {
  decisionHasNoDocument,
  decisionShowsNoText,
  MISSING_BODY_REASON,
} from "@stll/decision-reader/decision-body-state.logic";
import type { MissingBodyReason } from "@stll/decision-reader/decision-body-state.logic";

import { OpenOriginalButton } from "@/components/legal-reader/open-original-button";
import { WebReaderPresentationProvider } from "@/components/legal-reader/web-reader-presentation";
import { MissingDecisionBody } from "@/features/case-law/components/case-viewer/decision-body-state";
import { buildDecisionFacts } from "@/features/case-law/components/case-viewer/decision-facts.logic";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";

const renderPane = (
  reason: MissingBodyReason,
  originalUrl?: string | null,
): string =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <WebReaderPresentationProvider>
          <OpenOriginalButton href={originalUrl} />
          <MissingDecisionBody onRetry={() => undefined} reason={reason} />
        </WebReaderPresentationProvider>
      </FormattingProvider>
    </IntlProvider>,
  );

describe("MissingDecisionBody", () => {
  test("a failed read says so, and offers to ask again", () => {
    const markup = renderPane(MISSING_BODY_REASON.readFailed);

    expect(markup).toContain(messages.caseLaw.viewer.textReadFailed);
    expect(markup).toContain(messages.common.retry);
  });

  test("a document still being fetched says that instead", () => {
    const markup = renderPane(MISSING_BODY_REASON.pending);

    expect(markup).toContain(messages.caseLaw.viewer.textPending);
    expect(markup).toContain(messages.common.retry);
  });

  test("a decision the publisher offers no text for has nothing to retry", () => {
    const markup = renderPane(MISSING_BODY_REASON.unavailable);

    expect(markup).toContain(messages.caseLaw.viewer.textUnavailable);
    expect(markup).not.toContain(messages.common.retry);
  });

  test("publisher top matter without a judgment names the missing body", () => {
    const markup = renderPane(MISSING_BODY_REASON.emptyPayload);

    expect(markup).toContain(messages.caseLaw.viewer.textUnavailable);
    expect(markup).toContain(
      messages.caseLaw.research.answers.failureReasons.noText,
    );
    expect(markup).not.toContain(messages.common.retry);
  });

  test("a text the source's terms keep back says so, and is not marked missing", () => {
    const markup = renderPane(MISSING_BODY_REASON.withheld);

    expect(markup).toContain(messages.caseLaw.viewer.textWithheld);
    expect(markup).not.toContain(
      messages.caseLaw.research.answers.failureReasons.noText,
    );
    expect(markup).not.toContain(messages.common.retry);
  });

  test("a decision that left the corpus has nothing to retry", () => {
    const markup = renderPane(MISSING_BODY_REASON.leftCorpus);

    expect(markup).toContain(messages.caseLaw.viewer.textLeftCorpus);
    expect(markup).not.toContain(messages.common.retry);
  });

  test("an identity without a publisher page offers no original link", () => {
    const facts = buildDecisionFacts({
      decisionType: null,
      judges: [],
      metadata: {},
      source: { name: "Court" },
      sourceUrl: null,
    });
    const markup = renderPane(
      MISSING_BODY_REASON.leftCorpus,
      facts.source?.url ?? null,
    );
    expect(markup).toContain(messages.caseLaw.viewer.textLeftCorpus);
    expect(markup).not.toContain(messages.inspector.external.openOriginal);
    expect(markup).not.toContain("href=");
  });

  // The list page's "configure a source and run a sync" line used to stand
  // here, telling a reader of one decision to go administer an import.
  test("never the case-law list's empty state", () => {
    for (const reason of Object.values(MISSING_BODY_REASON)) {
      expect(renderPane(reason)).not.toContain(messages.caseLaw.emptyState);
      expect(
        renderPane(reason).includes(
          messages.caseLaw.research.answers.failureReasons.noText,
        ),
      ).toBe(
        reason === MISSING_BODY_REASON.absent ||
          reason === MISSING_BODY_REASON.unavailable ||
          reason === MISSING_BODY_REASON.emptyPayload,
      );
    }
  });
});

const PAGE_BODY = {
  /** The public page's notice that the court has published no text. */
  noTextNotice: "no-text-notice",
  /** The reader's own pane, naming the reason. */
  pane: "pane",
} as const;

const viewer = messages.caseLaw.viewer;

// What the public page and the reader show for every reason a body is
// missing. Only a publisher that offers no text gets the public notice and
// the "no decision text" mark; a held text and one still on its way name
// their own reason. Total over the reasons, so a new one fails to compile
// until it is placed here.
const MISSING_BODY_ANSWERS = {
  absent: {
    page: PAGE_BODY.noTextNotice,
    message: viewer.textUnavailable,
    marksNoText: true,
    retry: false,
    indexed: false,
  },
  unavailable: {
    page: PAGE_BODY.noTextNotice,
    message: viewer.textUnavailable,
    marksNoText: true,
    retry: false,
    indexed: false,
  },
  emptyPayload: {
    page: PAGE_BODY.noTextNotice,
    message: viewer.textUnavailable,
    marksNoText: true,
    retry: false,
    indexed: false,
  },
  pending: {
    page: PAGE_BODY.pane,
    message: viewer.textPending,
    marksNoText: false,
    retry: true,
    indexed: true,
  },
  readFailed: {
    page: PAGE_BODY.pane,
    message: viewer.textReadFailed,
    marksNoText: false,
    retry: true,
    indexed: true,
  },
  withheld: {
    page: PAGE_BODY.pane,
    message: viewer.textWithheld,
    marksNoText: false,
    retry: false,
    indexed: false,
  },
  leftCorpus: {
    page: PAGE_BODY.pane,
    message: viewer.textLeftCorpus,
    marksNoText: false,
    retry: false,
    indexed: false,
  },
} as const satisfies Record<
  MissingBodyReason,
  {
    page: (typeof PAGE_BODY)[keyof typeof PAGE_BODY];
    message: string;
    marksNoText: boolean;
    retry: boolean;
    indexed: boolean;
  }
>;

test.each(Object.values(MISSING_BODY_REASON))(
  "a body missing for %s shows its own answer on the public page and in the reader",
  (reason) => {
    const answer = MISSING_BODY_ANSWERS[reason];
    const decision = {
      hasDocument: false,
      documentPending: false,
      documentReadFailed: false,
      bodyUnavailableReason: reason,
    };
    expect(decisionHasNoDocument(decision)).toBe(
      answer.page === PAGE_BODY.noTextNotice,
    );
    expect(decisionShowsNoText(decision)).toBe(!answer.indexed);
    const markup = renderPane(reason);
    expect(markup).toContain(answer.message);
    expect(
      markup.includes(messages.caseLaw.research.answers.failureReasons.noText),
    ).toBe(answer.marksNoText);
    expect(markup.includes(messages.common.retry)).toBe(answer.retry);
  },
);
