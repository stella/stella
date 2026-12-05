import { expect, spyOn, test } from "bun:test";
import { createTranslator, IntlError, IntlErrorCode } from "use-intl/core";

import {
  intlErrorHandlers,
  MissingMessageError,
  reportMissingMessage,
} from "@/i18n/intl-errors";
import enBilling from "@/i18n/namespaces/en/billing.json";
import enCore from "@/i18n/namespaces/en/core.json";
import { messageDomainOf } from "@/i18n/translator";
import { getAnalytics } from "@/lib/analytics/provider";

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

test("a missing message is reported once per locale and key", () => {
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  const missing = (locale: string, key: string) =>
    new MissingMessageError({
      message: `Message "${key}" is not loaded for locale "${locale}".`,
      key,
      domain: messageDomainOf(key),
      locale,
    });
  try {
    for (let render = 0; render < 3; render += 1) {
      reportMissingMessage(missing("de", "billing.amount"));
    }
    reportMissingMessage(missing("fr", "billing.amount"));
    reportMissingMessage(missing("de", "billing.rate"));

    expect(
      capture.mock.calls.map(([error]) =>
        error instanceof MissingMessageError
          ? `${error.locale} ${error.key}`
          : "other",
      ),
    ).toEqual(["de billing.amount", "fr billing.amount", "de billing.rate"]);
  } finally {
    capture.mockRestore();
  }
});
