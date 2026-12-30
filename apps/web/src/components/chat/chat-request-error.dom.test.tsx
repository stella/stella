import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { createWebTestEnvironment } from "../../../tests/environment.test-fixtures";

GlobalRegistrator.register({ url: "https://app.example.test/chat" });

const testEnvironment = createWebTestEnvironment({ file: import.meta.path });
testEnvironment.setEnvIfAbsent("VITE_API_URL", "https://api.example.test");

const { cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { default: en } = await import("@/i18n/langs/en.json");
const { default: cs } = await import("@/i18n/langs/cs.json");
const { ChatRequestError } = await import("@/features/chat/chat-request-error");
const { ChatErrorMessage } =
  await import("@/components/chat/chat-thread-messages");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const ERROR_COPY = {
  preparation_failed: {
    kind: "preparation_failed",
    text: ({ chat }) => chat.sendErrorPreparationFailed,
  },
  connection_failed: {
    kind: "connection_failed",
    text: ({ chat }) => chat.sendErrorConnectionFailed,
  },
  timed_out: {
    kind: "timed_out",
    text: ({ chat }) => chat.sendErrorTimedOut,
  },
  not_started: {
    kind: "not_started",
    text: ({ chat }) => chat.sendErrorNotStarted,
  },
  computer_cannot_take: {
    kind: "computer_cannot_take",
    text: ({ chat }) => chat.localRun.refusalHarnessUnavailable,
  },
  shared_chat_on_computer: {
    kind: "shared_chat_on_computer",
    text: ({ errors }) =>
      errors.apiCodes.chatShareLocalRunUnavailableWhileCoworking,
  },
} as const satisfies Record<
  InstanceType<typeof ChatRequestError>["kind"],
  {
    kind: InstanceType<typeof ChatRequestError>["kind"];
    text: (messages: typeof en | typeof cs) => string;
  }
>;

for (const { locale, messages } of [
  { locale: "en", messages: en },
  { locale: "cs", messages: cs },
]) {
  for (const { kind, text } of Object.values(ERROR_COPY)) {
    test(`${locale} assistant bubble explains ${kind} through a wrapped cause`, () => {
      const error = new ChatRequestError({
        kind,
        message: "Internal request diagnostic",
        cause: new TypeError("Private transport detail"),
      });
      const wrapped = new TypeError("SDK wrapper diagnostic", {
        cause: error,
      });
      const view = render(
        <IntlProvider locale={locale} messages={messages} timeZone="UTC">
          <FormattingProvider locale={locale} timeZone="UTC">
            <ChatErrorMessage error={wrapped} isGenerating={false} />
          </FormattingProvider>
        </IntlProvider>,
      );

      expect(view.getByText(text(messages))).toBeDefined();
      expect(view.queryByText(messages.chat.sendError)).toBeNull();
      expect(view.container.textContent).not.toContain("diagnostic");
      expect(view.container.textContent).not.toContain("Private transport");
    });
  }
}
