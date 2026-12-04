import { expect, test } from "bun:test";
import { createTranslator, IntlError, IntlErrorCode } from "use-intl/core";

import { intlErrorHandlers, messageDomainOf } from "@/i18n/intl-errors";
import enBilling from "@/i18n/namespaces/en/billing.json";
import enCore from "@/i18n/namespaces/en/core.json";

test("a key resolves to the domain namespaces.json files it under", () => {
  expect(messageDomainOf("common.accept")).toBe("core");
  expect(messageDomainOf("billing.amount")).toBe("billing");
  expect(messageDomainOf("noSuchNamespace.key")).toBe("unmapped");
});

test("a message outside the loaded domains fails the test with its key, domain and locale", () => {
  // The fixture reaches the fault: the key resolves once its domain loads.
  const withBilling = createTranslator({
    locale: "cs",
    messages: { ...enCore, ...enBilling },
    ...intlErrorHandlers("cs"),
  });
  expect(withBilling("billing.amount")).toBe(enBilling.billing.amount);

  const shellOnly = createTranslator({
    locale: "cs",
    messages: enCore,
    ...intlErrorHandlers("cs"),
  });
  expect(shellOnly("common.accept")).toBe(enCore.common.accept);
  expect(() =>
    // @ts-expect-error -- the shell catalog does not type a billing key; the runtime path is what is under test
    shellOnly("billing.amount"),
  ).toThrow(
    'Message "billing.amount" (domain "billing") is not loaded for locale "cs".',
  );
});

test("other intl errors keep the key path as their fallback", () => {
  const { getMessageFallback } = intlErrorHandlers("en");
  expect(
    getMessageFallback({
      error: new IntlError(IntlErrorCode.FORMATTING_ERROR),
      key: "amount",
      namespace: "billing",
    }),
  ).toBe("billing.amount");
});
