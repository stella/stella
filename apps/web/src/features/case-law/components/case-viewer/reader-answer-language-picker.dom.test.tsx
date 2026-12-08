import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { displayLanguageName } from "@stll/locales";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const { cleanup, render, fireEvent } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ReaderAnswerLanguagePicker } =
  await import("./reader-answer-language-picker");
const messages = (await import("@/i18n/langs/en.json")).default;
afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

// Languages are named as the interface speaks: "Czech" in English, never the
// language's own "Čeština".
const englishLanguageName = (language: string) =>
  displayLanguageName(language, { prefer: "localized", displayLocale: "en" });

test.each([
  ["sk", "Slovak"],
  ["cs", "Czech"],
  ["pl", "Polish"],
])(
  "offers document and every shipped UI language for an English UI over %s",
  async (documentLanguage, documentLanguageName) => {
    const changed: string[] = [];
    const view = render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ReaderAnswerLanguagePicker
          documentLanguage={documentLanguage}
          value="document"
          disabled={false}
          onChange={(value) => {
            changed.push(value);
          }}
        />
      </IntlProvider>,
    );
    const { supportedLanguages } = await import("@/i18n/i18n-store");
    // The icon trigger's name (and tooltip) says what it sets, then the
    // language it is set to.
    fireEvent.click(
      view.getByRole("button", {
        name: `Answer in ${documentLanguageName}`,
      }),
    );
    expect(await view.findByText(messages.readerAnswers.answerIn)).toBeTruthy();
    const documentOption = await view.findByRole("menuitemradio", {
      name: /Document language/u,
    });
    expect(documentOption.getAttribute("aria-checked")).toBe("true");
    for (const language of supportedLanguages) {
      expect(
        view.getByRole("menuitemradio", {
          name: englishLanguageName(language),
        }),
      ).toBeTruthy();
    }
    fireEvent.click(view.getByRole("menuitemradio", { name: "English" }));
    expect(changed).toEqual(["en"]);
  },
);

test("hides the language picker when UI and document languages match", () => {
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ReaderAnswerLanguagePicker
        documentLanguage="en-GB"
        value="en"
        disabled={false}
        onChange={() => undefined}
      />
    </IntlProvider>,
  );
  expect(view.queryByRole("button")).toBeNull();
});

test("keeps an active override reachable when UI and document languages match", async () => {
  const changed: string[] = [];
  const view = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ReaderAnswerLanguagePicker
        documentLanguage="en-GB"
        value="fr"
        disabled={false}
        onChange={(value) => {
          changed.push(value);
        }}
      />
    </IntlProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: "Answer in French" }));
  fireEvent.click(
    await view.findByRole("menuitemradio", { name: /Document language/u }),
  );
  expect(changed).toEqual(["document"]);
});
