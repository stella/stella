import { afterAll, afterEach, expect, mock, test } from "bun:test";

import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import type { ReviewSuggestionAcceptance } from "./review-store";

registerDomEnvironment({ url: "http://localhost:3000/document" });

const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { AcceptedSuggestion } = await import("./accepted-suggestion");
const messages = await loadLocaleMessages("en");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const CONTINUE = messages.inspector.review.continueDraft;

const show = (suggestion: ReviewSuggestionAcceptance) => {
  const continueDraft = mock(() => undefined);
  const ui = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <AcceptedSuggestion
        continueDraft={continueDraft}
        suggestion={suggestion}
      />
    </IntlProvider>,
  );
  return { continueDraft, ui };
};

test("a suggestion in the reader's own unfinished draft offers to go on", () => {
  const { continueDraft, ui } = show({
    status: "accepted",
    resumedFromDraft: true,
  });
  ui.getByText(messages.inspector.review.acceptedInDraft);
  fireEvent.click(ui.getByRole("button", { name: CONTINUE }));
  expect(continueDraft).toHaveBeenCalledTimes(1);
});

test("one in a colleague's unfinished draft says so and offers nothing", () => {
  const { ui } = show({ status: "accepted-by-other" });
  ui.getByText(messages.inspector.review.acceptedInOthersDraft);
  expect(ui.queryByRole("button")).toBeNull();
});

test("one a version holds is accepted, without more", () => {
  const { ui } = show({ status: "accepted" });
  ui.getByText(messages.inspector.review.decisions.accepted);
  expect(ui.queryByRole("button")).toBeNull();
});
