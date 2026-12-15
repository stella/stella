import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import { MISSING_BODY_REASON } from "@stll/decision-reader/decision-body-state.logic";
import type { MissingBodyReason } from "@stll/decision-reader/decision-body-state.logic";

import { WebReaderPresentationProvider } from "@/components/legal-reader/web-reader-presentation";
import { MissingDecisionBody } from "@/features/case-law/components/case-viewer/decision-body-state";
import { FormattingProvider } from "@/i18n/formatting-context";
import messages from "@/i18n/langs/en.json";

const renderPane = (reason: MissingBodyReason): string =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <WebReaderPresentationProvider>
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
          reason === MISSING_BODY_REASON.emptyPayload ||
          reason === MISSING_BODY_REASON.leftCorpus,
      );
    }
  });
});
