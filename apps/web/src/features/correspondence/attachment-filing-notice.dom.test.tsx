import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import en from "@/i18n/langs/en.json";
import it from "@/i18n/langs/it.json";

GlobalRegistrator.register();
const { cleanup, render, screen } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { AttachmentFilingNotice } = await import("./attachment-filing-notice");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

for (const [locale, messages] of Object.entries({ en, it })) {
  test(`a partial filing warns until replay links every attachment in ${locale}`, () => {
    const view = (expected: number | undefined, linked: number) => (
      <IntlProvider locale={locale} messages={messages}>
        <AttachmentFilingNotice expected={expected} linked={linked} />
      </IntlProvider>
    );
    const { rerender } = render(view(undefined, 1));
    expect(screen.queryByRole("status")).toBeNull();
    rerender(view(0, 0));
    expect(screen.queryByRole("status")).toBeNull();
    for (const linked of [0, 1]) {
      rerender(view(2, linked));
      const text = screen.getByRole("status").textContent;
      expect(text).toContain(String(linked));
      expect(text).toContain("2");
    }
    rerender(view(2, 2));
    expect(screen.queryByRole("status")).toBeNull();
  });
}
