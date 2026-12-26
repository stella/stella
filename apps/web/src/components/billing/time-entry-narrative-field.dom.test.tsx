import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });
// Assertions compare strings, never DOM nodes: a failing match on a node makes
// the runner print the whole document graph.

// The organization practises nowhere yet.
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(new Request(input, init).url);
    return pathname.endsWith("/organization-settings")
      ? Response.json({ practiceJurisdictions: [] })
      : await originalFetch(input, init);
  },
  { preconnect: originalFetch.preconnect },
);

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
  globalThis.fetch = originalFetch;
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
  test("opens with the likely languages, and a search finds no other than the shipped ones", async () => {
    const { input, ui } = renderField({ locale: "en", initial: null });
    await openList(input);

    // Nothing is known of the organization here but the language of the app.
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["EnglishEN"]));
    ui.getByText(englishMessages.common.searchFinds.languages);
    await type(input, "Czech");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["CzechCS"]));
    await type(input, "Afar");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual([]));
  });

  test("finds a language by its own name or its code in an English interface", async () => {
    const { input, ui } = renderField({ locale: "en", initial: null });
    await type(input, "Deutsch");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["GermanDE"]));
    await type(input, "Čeština");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["CzechCS"]));
    await type(input, "cs");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["CzechCS"]));
  });

  test("names the languages in a Czech interface in Czech", async () => {
    const { input, ui } = renderField({ locale: "cs", initial: null });
    await openList(input);

    await testing.waitFor(() =>
      expect(optionTexts(ui)).toEqual(["ČeštinaCS", "AngličtinaEN"]),
    );
  });

  test("keeps showing a stored language outside the list, and saves a new pick", async () => {
    const { changes, input, ui } = renderField({ locale: "en", initial: "nl" });
    expect(input.value).toBe("Dutch");
    await openList(input);

    // The stored language is offered first and marked as the selected row.
    await testing.waitFor(() =>
      expect(optionTexts(ui)).toEqual(["SelectedDutchNL", "EnglishEN"]),
    );

    await type(input, "Czech");
    await testing.waitFor(() => expect(optionTexts(ui)).toEqual(["CzechCS"]));
    const czech = ui
      .queryAllByRole("option")
      .find((option) => option.textContent === "CzechCS");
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
    await testing.waitFor(() => expect(optionTexts(ui)).toContain("DutchNL"));
    const dutch = ui
      .queryAllByRole("option")
      .find((option) => option.textContent === "DutchNL");
    if (dutch === undefined) {
      throw new TypeError("Expected the saved Dutch option");
    }
    await testing.act(async () => {
      testing.fireEvent.click(dutch);
    });
    expect(changes).toEqual(["cs", "nl"]);
    expect(input.value).toBe("Dutch");
  });
});
