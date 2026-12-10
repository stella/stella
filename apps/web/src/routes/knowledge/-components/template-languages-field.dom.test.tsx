import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { UI_LANGUAGES } from "@stll/locales";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });
// Assertions compare strings, never DOM nodes: a failing match on a node makes
// the runner print the whole document graph.

const testing = await import("@testing-library/react");
const { useState } = await import("react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { default: messages } = await import("@/i18n/langs/en.json");
const { TemplateLanguagesField } = await import("./template-languages-field");

afterEach(() => {
  testing.cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderField = (initial: string[]) => {
  const Host = () => {
    const [languages, setLanguages] = useState(initial);
    return (
      <TemplateLanguagesField
        languages={languages}
        onChange={setLanguages}
        storedLanguages={initial}
      />
    );
  };
  const ui = testing.render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <TooltipProvider>
        <Host />
      </TooltipProvider>
    </IntlProvider>,
  );
  const input = ui.getByRole("combobox", {
    name: messages.templates.languages,
  });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected the template languages combobox input");
  }
  return { input, ui };
};

const openList = async (input: HTMLInputElement) => {
  await testing.act(async () => {
    input.focus();
    testing.fireEvent.keyDown(input, { key: "ArrowDown" });
  });
};

// Each row and chip reads the language name, then its code.
const optionTexts = (ui: ReturnType<typeof testing.render>) =>
  ui.queryAllByRole("option").map((option) => option.textContent ?? "");

// The chip row is the label's sibling, before the combobox.
const chipTexts = (ui: ReturnType<typeof testing.render>) => {
  const label = ui.getByText(messages.templates.languages);
  const row = label.nextElementSibling;
  if (row === null || row.querySelector("input") !== null) {
    return [];
  }
  return [...row.children].map((chip) => chip.textContent ?? "");
};

describe("template languages field", () => {
  test("names a chosen language the way the list names it", async () => {
    const { input, ui } = renderField(["de"]);
    // English interface: "German", never the language's own "Deutsch".
    expect(chipTexts(ui)).toEqual(["Germande"]);

    await openList(input);
    await testing.waitFor(() =>
      expect(optionTexts(ui)).toHaveLength(UI_LANGUAGES.length - 1),
    );
    const texts = optionTexts(ui);
    expect(texts).not.toContain("Germande");
    expect(texts.some((text) => text.startsWith("Afar"))).toBe(false);

    const czech = ui
      .queryAllByRole("option")
      .find((option) => option.textContent === "Czechcs");
    if (czech === undefined) {
      throw new TypeError("Expected the Czech option");
    }
    await testing.act(async () => {
      testing.fireEvent.click(czech);
    });
    // The picked row becomes a chip with the same words it had in the list.
    expect(chipTexts(ui)).toEqual(["Germande", "Czechcs"]);
  });

  test("a saved language outside the list can be removed and added back", async () => {
    const { input, ui } = renderField(["it"]);
    expect(chipTexts(ui)).toEqual(["Italianit"]);

    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.common.remove }),
      );
    });
    expect(chipTexts(ui)).toEqual([]);

    await openList(input);
    await testing.waitFor(() =>
      expect(optionTexts(ui)).toHaveLength(UI_LANGUAGES.length + 1),
    );
    const italian = ui
      .queryAllByRole("option")
      .find((option) => option.textContent === "Italianit");
    if (italian === undefined) {
      throw new TypeError("Expected the saved Italian option");
    }
    await testing.act(async () => {
      testing.fireEvent.click(italian);
    });
    expect(chipTexts(ui)).toEqual(["Italianit"]);
  });
});
