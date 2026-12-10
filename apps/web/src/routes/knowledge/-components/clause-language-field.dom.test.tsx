import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { UI_LANGUAGES } from "@stll/locales";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });
// Assertions compare strings, never DOM nodes: a failing match on a node makes
// the runner print the whole document graph.

// The clause save is the field's only request; record its path and body.
const saves: { path: string; body: unknown }[] = [];
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    saves.push({
      path: new URL(request.url).pathname,
      body: await request.json(),
    });
    return Response.json({});
  },
  { preconnect: () => undefined },
);

const testing = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { ClauseLanguageField } = await import("./clause-language-field");

const CLAUSE_ID = "00000000-0000-7000-8000-0000000000d1";

afterEach(() => {
  testing.cleanup();
  saves.length = 0;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const renderField = (value: string | null) => {
  let refreshes = 0;
  const ui = testing.render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ClauseLanguageField
        canEdit
        clauseId={CLAUSE_ID}
        onRefresh={() => {
          refreshes += 1;
        }}
        value={value}
      />
    </IntlProvider>,
  );
  const input = ui.getByRole("combobox", { name: messages.common.language });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected the clause language combobox input");
  }
  return { input, refreshes: () => refreshes, ui };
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
  ui.queryAllByRole("option").map((option) => option.textContent ?? "");

const clickOption = async (
  ui: ReturnType<typeof testing.render>,
  matches: (text: string) => boolean,
) => {
  const option = ui
    .queryAllByRole("option")
    .find((candidate) => matches(candidate.textContent ?? ""));
  if (option === undefined) {
    throw new TypeError("Expected a matching option");
  }
  await testing.act(async () => {
    testing.fireEvent.click(option);
  });
};

describe("clause language field", () => {
  test("offers the shipped languages and saves the picked base code", async () => {
    const { input, refreshes, ui } = renderField(null);
    await openList(input);

    await testing.waitFor(() =>
      expect(optionTexts(ui)).toHaveLength(UI_LANGUAGES.length),
    );
    expect(optionTexts(ui).some((text) => text.startsWith("Afar"))).toBe(false);
    await clickOption(ui, (text) => text === "Czechcs");

    await testing.waitFor(() =>
      expect(saves).toEqual([
        { path: `/v1/clauses/${CLAUSE_ID}`, body: { language: "cs" } },
      ]),
    );
    await testing.waitFor(() => expect(refreshes()).toBe(1));
  });

  test("finds a language by its own name or its code", async () => {
    const { input, ui } = renderField(null);
    await type(input, "Deutsch");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["Germande"]));
    await type(input, "cs");
    await testing.waitFor(() => expect(optionTexts(ui)).toContain("Czechcs"));
  });

  test("re-picking a legacy free-text value keeps it rather than clearing it", async () => {
    const { input, ui } = renderField("Italian");
    await openList(input);

    await testing.waitFor(() =>
      expect(optionTexts(ui)).toHaveLength(UI_LANGUAGES.length + 1),
    );
    // The legacy row carries the stored text as its code.
    await clickOption(ui, (text) => text.endsWith("Italian"));

    // A fallback to `null` would save an empty language here.
    expect(saves).toEqual([]);
  });
});
