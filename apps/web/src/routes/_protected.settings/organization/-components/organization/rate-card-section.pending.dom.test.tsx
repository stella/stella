import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import type { OrganizationRoleName } from "@stll/auth-model";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/billing",
});

const { cleanup, render } = await import("@testing-library/react");
const { QueryClient } = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { PendingCacheScope } = await import("@/components/pending-cache");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const en = (await import("@/i18n/langs/en.json")).default;
const { rootKeys } = await import("@/lib/account/auth-query-keys.logic");
const { RateCardSectionPending } = await import("./rate-card-section.pending");

afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderFor = (role: OrganizationRoleName) => {
  const client = new QueryClient();
  client.setQueryData(rootKeys.role, role);
  const view = render(
    <PendingCacheScope client={client}>
      <IntlProvider locale="en" messages={en} timeZone="UTC">
        <PendingTextIntlScope formattingLocale="en">
          <RateCardSectionPending />
        </PendingTextIntlScope>
      </IntlProvider>
    </PendingCacheScope>,
  );
  client.clear();
  return view;
};

test("the loading rates have the rows the role gets, and no section without one", () => {
  const { rates, codes } = en.billing;
  const manager = renderFor("owner");
  expect(manager.getByText(rates.rates)).toBeDefined();
  expect(manager.getByText(rates.rateCards)).toBeDefined();
  expect(manager.getByText(codes.teamCodes)).toBeDefined();
  manager.unmount();

  expect(renderFor("external").container.childElementCount).toBe(0);
});
