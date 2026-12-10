import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { UI_LANGUAGES } from "@stll/locales";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });
// Assertions compare strings, never DOM nodes: a failing match on a node makes
// the runner print the whole document graph.

const testing = await import("@testing-library/react");
const { useState } = await import("react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { default: englishMessages } = await import("@/i18n/langs/en.json");
const { default: czechMessages } = await import("@/i18n/langs/cs.json");
const { TimeEntryNarrativeField } =
  await import("./time-entry-narrative-field");

afterEach(() => {
  testing.cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const USER = {
  activeOrganizationId: "00000000-0000-7000-8000-0000000000b1",
  email: "eva@kancelar.example",
  id: "00000000-0000-7000-8000-0000000000a1",
  image: null,
  name: "Eva Dvořák",
  preferredName: null,
  timezoneId: "Europe/Prague",
  wordEditShortcut: null,
};

const renderField = ({
  locale,
  initial,
}: {
  locale: "cs" | "en";
  initial: string | null;
}) => {
  const messages = locale === "cs" ? czechMessages : englishMessages;
  const changes: (string | null)[] = [];
  const Host = () => {
    const [language, setLanguage] = useState(initial);
    return (
      <TimeEntryNarrativeField
        id="narrative"
        narrativeLanguage={language}
        onChange={() => undefined}
        onLanguageChange={(next) => {
          changes.push(next);
          setLanguage(next);
        }}
        value="Review of the lease"
        workspaceId="00000000-0000-7000-8000-0000000000c1"
      />
    );
  };
  const ui = testing.render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale={locale} messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={USER}>
          <TooltipProvider>
            <Host />
          </TooltipProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const input = ui.getByRole("combobox", { name: messages.common.language });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected the language combobox input");
  }
  return { changes, input, ui };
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

describe("time entry narrative language", () => {
  test("offers the short list of shipped languages, not every ISO language", async () => {
    const { input, ui } = renderField({ locale: "en", initial: null });
    await openList(input);

    await testing.waitFor(() =>
      expect(optionTexts(ui)).toHaveLength(UI_LANGUAGES.length),
    );
    const texts = optionTexts(ui);
    expect(texts).toContain("Czechcs");
    expect(texts).toContain("Englishen");
    expect(texts.some((text) => text.startsWith("Afar"))).toBe(false);
    expect(texts.some((text) => text.startsWith("Avestan"))).toBe(false);
  });

  test("finds a language by its own name or its code in an English interface", async () => {
    const { input, ui } = renderField({ locale: "en", initial: null });
    await type(input, "Deutsch");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["Germande"]));
    await type(input, "Čeština");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["Czechcs"]));
    await type(input, "cs");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["Czechcs"]));
  });

  test("names the languages in a Czech interface in Czech", async () => {
    const { input, ui } = renderField({ locale: "cs", initial: null });
    await openList(input);

    await testing.waitFor(() =>
      expect(optionTexts(ui)).toHaveLength(UI_LANGUAGES.length),
    );
    expect(optionTexts(ui)).toContain("Češtinacs");
    expect(optionTexts(ui)).toContain("Angličtinaen");
  });

  test("keeps showing a stored language outside the list, and saves a new pick", async () => {
    const { changes, input, ui } = renderField({ locale: "en", initial: "it" });
    expect(input.value).toBe("Italian");
    await openList(input);

    await testing.waitFor(() =>
      expect(optionTexts(ui)).toHaveLength(UI_LANGUAGES.length + 1),
    );
    // The stored language is offered and marked as the selected row.
    expect(optionTexts(ui)).toContain("SelectedItalianit");

    const czech = ui
      .queryAllByRole("option")
      .find((option) => option.textContent === "Czechcs");
    if (czech === undefined) {
      throw new TypeError("Expected the Czech option");
    }
    await testing.act(async () => {
      testing.fireEvent.click(czech);
    });
    expect(changes).toEqual(["cs"]);
    expect(input.value).toBe("Czech");

    // The language saved when the form opened can be picked again.
    await openList(input);
    await testing.waitFor(() => expect(optionTexts(ui)).toContain("Italianit"));
    const italian = ui
      .queryAllByRole("option")
      .find((option) => option.textContent === "Italianit");
    if (italian === undefined) {
      throw new TypeError("Expected the saved Italian option");
    }
    await testing.act(async () => {
      testing.fireEvent.click(italian);
    });
    expect(changes).toEqual(["cs", "it"]);
    expect(input.value).toBe("Italian");
  });
});
