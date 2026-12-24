import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import ar from "@/i18n/langs/ar.json";
import en from "@/i18n/langs/en.json";

GlobalRegistrator.register();
const { cleanup, render, screen } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { EmailFilingNotice } = await import("./email-filing-notice");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

for (const [locale, messages] of Object.entries({ en, ar })) {
  test(`shows the filing refusal only on the affected email in ${locale}`, () => {
    const refusal = { fieldId: "draft", reason: "no_sender" as const };
    const view = (fieldId: string) => (
      <IntlProvider locale={locale} messages={messages}>
        <EmailFilingNotice refusal={refusal} fieldId={fieldId} />
      </IntlProvider>
    );
    const { rerender } = render(view("letter"));
    expect(screen.queryByRole("status")).toBeNull();
    rerender(view("draft"));
    expect(screen.getByRole("status").textContent).toBe(
      messages.emailViewer.filingNoSender,
    );
    rerender(view("replacement"));
    expect(screen.queryByRole("status")).toBeNull();
  });
}
