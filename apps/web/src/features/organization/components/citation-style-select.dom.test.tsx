import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { RELEASED_CITATION_STYLE_IDS } from "@stll/api-contract/citation-styles";
import type { ReleasedCitationStyleId } from "@stll/api-contract/citation-styles";
import { organizationStyleChoices } from "@stll/citations/citation-style";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { CitationStyleSelect } = await import("./citation-style-select");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const texts = messages.settings.organization.citationStyle;

const CZECH = [{ countryCode: "CZ", isPrimary: true }];
const GERMAN = [{ countryCode: "DE", isPrimary: true }];

const show = (settings: Parameters<typeof organizationStyleChoices>[0]) => {
  const stored: (ReleasedCitationStyleId | null)[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <CitationStyleSelect
        {...organizationStyleChoices(settings)}
        disabled={false}
        disabledReason=""
        exampleId="example"
        labelledBy="style"
        onChange={(next) => {
          stored.push(next);
        }}
      />
    </IntlProvider>,
  );
  fireEvent.click(screen.getByRole("combobox"));
  return stored;
};

const option = async (style: keyof typeof texts.styles) =>
  await screen.findByRole("option", {
    name: (name) => name.includes(texts.styles[style]),
  });

const pick = (choice: HTMLElement) => {
  fireEvent.pointerDown(choice, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(choice, { button: 0, pointerType: "mouse" });
  fireEvent.click(choice, { button: 0, detail: 1 });
};

test("each style stands above a source cited in it", async () => {
  show({ organization: "oscola", practiceJurisdictions: CZECH });
  for (const style of RELEASED_CITATION_STYLE_IDS) {
    expect((await option(style)).textContent).toContain(
      style === "cz"
        ? "§ 2913 odst. 1 zákona č. 89/2012 Sb., občanský zákoník"
        : "Fiktivní smlouva",
    );
  }
  expect(screen.getAllByRole("option")).toHaveLength(
    RELEASED_CITATION_STYLE_IDS.length,
  );
});

test("the style of the organization's country is stored as no pick", async () => {
  const stored = show({ organization: "oscola", practiceJurisdictions: CZECH });
  pick(await option("cz"));
  expect(stored).toEqual([null]);
});

test("a country without a style of its own offers the national form first", async () => {
  const stored = show({ organization: "eu", practiceJurisdictions: GERMAN });
  const national = await option("national");
  expect(screen.getAllByRole("option").at(0) === national).toBe(true);
  pick(national);
  expect(stored).toEqual([null]);
});

test("the national form is shown as the organization's own country writes it", async () => {
  show({
    organization: null,
    practiceJurisdictions: [
      { countryCode: "CZ", isPrimary: false },
      { countryCode: "PL", isPrimary: true },
    ],
  });
  expect((await option("national")).textContent).toBe(
    `Selected${texts.styles.national}wyrok Sądu Przykładowego z dnia 21 marca 2024 r., sygn. akt XX Xx 112/24.`,
  );
});

test("a country whose form is not known gets no example of another one", async () => {
  show({ organization: null, practiceJurisdictions: GERMAN });
  expect((await option("national")).textContent).toBe(
    `Selected${texts.styles.national}`,
  );
});

test("picking the style already shown stores nothing", async () => {
  const stored = show({ organization: null, practiceJurisdictions: CZECH });
  pick(await option("cz"));
  expect(stored).toEqual([]);
});
