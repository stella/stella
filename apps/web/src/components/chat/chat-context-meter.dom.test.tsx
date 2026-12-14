import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, render, fireEvent, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ChatContextMeter } =
  await import("@/components/chat/chat-context-meter");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/cs.json")).default;

afterEach(cleanup);
afterAll(async () => unregisterDomEnvironment());

test("the reported window rounds down to whole thousands while usage keeps its precision", async () => {
  render(
    <IntlProvider locale="cs" messages={messages} timeZone="UTC">
      <FormattingProvider locale="cs" timeZone="UTC">
        <ChatContextMeter
          status="ready"
          usage={{
            source: "harness",
            reported: { usedTokens: 15_290, windowTokens: 258_950 },
          }}
        />
      </FormattingProvider>
    </IntlProvider>,
  );
  const trigger = screen.getByRole("button");
  expect(trigger.getAttribute("aria-label")).toContain("6");
  fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toMatch(
    /15,3\s*tis\.?\s*\/\s*258\s*tis\.?\s*tokenů/u,
  );
});
