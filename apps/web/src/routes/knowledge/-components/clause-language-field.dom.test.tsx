import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });
// Assertions compare strings, never DOM nodes: a failing match on a node makes
// the runner print the whole document graph.

const testing = await import("@testing-library/react");
const { useState } = await import("react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ClauseLanguageField } = await import("./clause-language-field");

afterEach(() => {
  testing.cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderField = (value: string | null) => {
  // Every language the field asks its owner to save.
  const saves: (string | null)[] = [];
  // The owner saves and hands the stored value back, as the clause page does.
  const Host = () => {
    const [stored, setStored] = useState(value);
    return (
      <ClauseLanguageField
        canEdit
        onSave={(language) => {
          saves.push(language);
          setStored(language);
        }}
        value={stored}
      />
    );
  };
  const ui = testing.render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Host />
      </IntlProvider>
    </QueryClientProvider>,
  );
  const input = ui.getByRole("combobox", { name: messages.common.language });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected the clause language combobox input");
  }
  return { input, saves, ui };
};

const openList = async (input: HTMLInputElement) => {
  await testing.act(async () => {
    input.focus();
    testing.fireEvent.keyDown(input, { key: "ArrowDown" });
  });
};

const type = async (input: HTMLInputElement, value: string) => {
  await testing.act(async () => {
    input.focus();
    testing.fireEvent.input(input, {
      target: { value },
      inputType: "insertText",
    });
  });
};

// Each row reads the language name, then its code.
const optionTexts = (ui: ReturnType<typeof testing.render>) =>
  ui.queryAllByRole("option").map((option) => option.textContent);

const clickOption = async (
  ui: ReturnType<typeof testing.render>,
  matches: (text: string) => boolean,
) => {
  const option = ui
    .queryAllByRole("option")
    .find((candidate) => matches(candidate.textContent));
  if (option === undefined) {
    throw new TypeError("Expected a matching option");
  }
  await testing.act(async () => {
    testing.fireEvent.click(option);
  });
};

describe("clause language field", () => {
  test("opens with the likely languages, finds the rest, saves the picked base code", async () => {
    const { input, saves, ui } = renderField(null);
    await openList(input);

    // Nothing is known of the reader but the language of the app.
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["EnglishEN"]));
    ui.getByText(messages.common.searchFinds.languages);
    await type(input, "Czech");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["CzechCS"]));
    await clickOption(ui, (text) => text === "CzechCS");

    expect(saves).toEqual(["cs"]);

    // Clearing the field saves no language.
    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("button", { name: messages.common.clearSelection }),
      );
    });
    expect(saves).toEqual(["cs", null]);
  });

  test("finds a language by its own name or its code", async () => {
    const { input, ui } = renderField(null);
    await type(input, "Deutsch");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["GermanDE"]));
    await type(input, "cs");
    await testing.waitFor(() => expect(optionTexts(ui)).toContain("CzechCS"));
  });

  test("re-picking a legacy free-text value keeps it rather than clearing it", async () => {
    const { input, saves, ui } = renderField("Italian");
    await openList(input);

    await testing.waitFor(() => expect(optionTexts(ui)).toHaveLength(2));
    // The legacy row carries the stored text as its code.
    await clickOption(ui, (text) => text.endsWith("Italian"));

    // A fallback to `null` would ask to save an empty language here.
    expect(saves).toEqual([]);
  });

  test("a saved language outside the list stays pickable after a re-pick", async () => {
    const { input, saves, ui } = renderField("nl");
    expect(input.value).toBe("Dutch");
    await openList(input);
    await testing.waitFor(() =>
      expect(optionTexts(ui)).toEqual(["SelectedDutchNL", "EnglishEN"]),
    );
    await type(input, "Czech");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["CzechCS"]));
    await clickOption(ui, (text) => text === "CzechCS");
    expect(saves).toEqual(["cs"]);

    await openList(input);
    await testing.waitFor(() => expect(optionTexts(ui)).toContain("DutchNL"));
    await clickOption(ui, (text) => text === "DutchNL");
    expect(saves).toEqual(["cs", "nl"]);
    expect(input.value).toBe("Dutch");
  });
});
