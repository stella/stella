import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const testing = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { LANG_ENDONYMS, supportedLanguages } = await import("@/i18n/i18n-store");
const { ProfileLanguagePicker } = await import("./profile-language-picker");

afterEach(() => testing.cleanup());
afterAll(async () => {
  await unregisterDomEnvironment();
});

const openPicker = async () => {
  const changes: string[] = [];
  const ui = testing.render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ProfileLanguagePicker
        id="language-select"
        label="Language"
        onValueChange={(language) => {
          changes.push(language);
        }}
        value="cs"
      />
    </IntlProvider>,
  );
  await testing.act(async () => {
    testing.fireEvent.click(
      ui.getByRole("combobox", { name: "Language: Čeština" }),
    );
  });
  // The chosen row also carries a "Selected" mark for screen readers.
  const names = () =>
    ui
      .getAllByRole("option")
      .map((option) => option.textContent.replace(/^Selected/u, ""));
  return { changes, names, ui };
};

test("lists every interface language under its own name before a search", async () => {
  const { names } = await openPicker();
  expect(names()).toEqual(
    supportedLanguages.map((language) => LANG_ENDONYMS[language]),
  );
});

test.each(["Deutsch", "němčina", "German", "de"])(
  "typing %s finds German first, and choosing it reports its locale",
  async (query) => {
    const { changes, names, ui } = await openPicker();
    await testing.act(async () => {
      testing.fireEvent.change(
        ui.getByPlaceholderText(messages.common.search),
        {
          target: { value: query },
        },
      );
    });
    expect(names().at(0)).toBe(LANG_ENDONYMS.de);
    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("option", { name: LANG_ENDONYMS.de }),
      );
    });
    expect(changes).toEqual(["de"]);
  },
);
