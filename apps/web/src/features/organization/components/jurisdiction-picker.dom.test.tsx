import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import type { PracticeJurisdiction } from "@/lib/jurisdictions";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { JurisdictionPicker } = await import("./jurisdiction-picker");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const CZECHIA = [
  { countryCode: "CZ", isPrimary: true },
] as const satisfies PracticeJurisdiction[];

const Host = ({ initial }: { initial: readonly PracticeJurisdiction[] }) => {
  const [selected, setSelected] = useState(initial);
  return (
    <JurisdictionPicker
      onChange={setSelected}
      selected={selected}
      suggestedCountryCodes={["CZ"]}
    />
  );
};

const show = (initial: readonly PracticeJurisdiction[]) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <Host initial={initial} />
      </FormattingProvider>
    </IntlProvider>,
  );

/** The countries in the list, by code, and which of them are chosen. */
const rows = () =>
  screen
    .queryAllByRole("button")
    .filter((button) => !button.hasAttribute("aria-label"))
    .map((button) => ({
      code: button.textContent.slice(-2),
      chosen: button.getAttribute("aria-pressed") === "true",
    }));
const codes = () => rows().map(({ code }) => code);

const search = (query: string) =>
  fireEvent.change(
    screen.getByRole("textbox", {
      name: messages.onboarding.jurisdictionSearchLabel,
    }),
    { target: { value: query } },
  );
const press = (name: RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));

test("the list opens with the chosen country and its neighbours, not the alphabet", () => {
  show(CZECHIA);
  expect(codes()).toEqual(["CZ", "SK", "PL", "DE", "AT"]);
  screen.getByText(messages.common.searchFinds.countries);
});

test("before a choice it opens with where the person seems to be", () => {
  show([]);
  expect(codes()).toEqual(["CZ", "SK", "PL", "DE", "AT"]);
  expect(rows().some(({ chosen }) => chosen)).toBe(false);
});

test("a search finds any country, the best match first", () => {
  show(CZECHIA);
  search("slo");
  expect(codes().slice(0, 2).toSorted()).toEqual(["SI", "SK"]);
  search("ireland");
  expect(codes().at(0)).toBe("IE");
  search("no such country");
  expect(rows()).toEqual([]);
  screen.getByText(messages.common.noResults);
});

test("the rows stay where they are while countries are picked", () => {
  show(CZECHIA);
  press(/^Austria/u);
  expect(rows()).toEqual([
    { code: "CZ", chosen: true },
    { code: "SK", chosen: false },
    { code: "PL", chosen: false },
    { code: "DE", chosen: false },
    { code: "AT", chosen: true },
  ]);
});

test("a country picked in a search leads the list once the search is over", () => {
  show(CZECHIA);
  search("ireland");
  press(/^Ireland/u);
  search("");
  expect(codes().slice(0, 2)).toEqual(["CZ", "IE"]);
});
