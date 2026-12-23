import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000" });

const { act, cleanup, render, screen } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { CitationCheckCard } = await import("./citation-check-card");
const { citationCheckCatalog } =
  await import("@/features/case-law/citation-check/citation-check-catalog");

beforeAll(async () => {
  // The card's strings load with its chunk; start the load and wait for the
  // same module, so a render only has to settle the resolved catalog.
  citationCheckCatalog.preload("en");
  await import("@/features/case-law/citation-check/i18n/langs/en.json");
});

afterEach(() => {
  cleanup();
});
afterAll(async () => await unregisterDomEnvironment());

type CardProps = Parameters<typeof CitationCheckCard>[0];
type Chosen = Parameters<CardProps["onChoose"]>[0];

const candidate = (
  id: string,
  caseNumber: string,
  court: string,
  decisionTypeKind: "judgment" | "opinion" | null = null,
) => ({
  id: toSafeId<"caseLawDecision">(id),
  caseNumber,
  country: "EU",
  court,
  courtAbbreviation: null,
  decisionDate: "1996-01-01",
  decisionTypeKind,
  language: "en",
  languageAlternates: [],
  slug: null,
});

const renderCard = async (
  result: CardProps["state"]["results"][number],
  onChoose: CardProps["onChoose"] = () => undefined,
  whileWriting: Partial<CardProps["whileWriting"]> = {},
) => {
  // React retries the suspended tree inside act once the catalog settles.
  await act(async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <citationCheckCatalog.Provider fallback={null}>
              <CitationCheckCard
                state={{ results: [result], pending: null }}
                onChoose={onChoose}
                onDismiss={() => undefined}
                onRetry={() => undefined}
                onRevealParagraph={() => undefined}
                whileWriting={{
                  checked: true,
                  confirmedOn: true,
                  isSaving: false,
                  save: () => undefined,
                  ...whileWriting,
                }}
              />
            </citationCheckCatalog.Provider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
};

// A reference that names more than one decision is answered with the
// decisions to choose between; the card shows each and no reading.
test("an ambiguous reference lists its candidates and reads none of them", async () => {
  const chosen: Chosen[] = [];
  await renderCard(
    {
      runId: 1,
      key: "812/95",
      blockId: null,
      origin: "manual",
      status: "ambiguous",
      citation: "812/95",
      claim: "As held in 812/95, the measure stands.",
      candidates: [
        candidate(
          "00000000-0000-7000-8000-000000000001",
          "C-812/95",
          "Court of Justice",
        ),
        candidate(
          "00000000-0000-7000-8000-000000000002",
          "T-812/95",
          "General Court",
        ),
      ],
      candidateSet: "truncated",
    },
    (choice) => {
      chosen.push(choice);
    },
  );

  expect(
    await screen.findByText(
      "812/95 can refer to more than one decision. Choose the one you mean:",
    ),
  ).toBeDefined();
  expect(screen.getByText("C-812/95")).toBeDefined();
  expect(screen.getByText("T-812/95")).toBeDefined();
  expect(screen.getByText(/General Court/u)).toBeDefined();
  expect(
    screen.getByText("More decisions match than are listed here."),
  ).toBeDefined();
  // Nothing was read, so no relation is shown.
  expect(screen.queryByText("Supports")).toBeNull();

  // Choosing one checks the same sentence against it.
  const [, second] = screen.getAllByRole("button", { name: "Check this one" });
  await act(async () => {
    second?.click();
    await Promise.resolve();
  });
  expect(chosen.map(({ decisionId }) => decisionId)).toEqual([
    toSafeId<"caseLawDecision">("00000000-0000-7000-8000-000000000002"),
  ]);
});

test.each([
  ["complete", "No decision matching 21 Cdo 1/2020 in the case-law database"],
  [
    "partial",
    "21 Cdo 1/2020 was not fully checked against the case-law database.",
  ],
  [
    "unchecked",
    "21 Cdo 1/2020 was not fully checked against the case-law database.",
  ],
] as const)(
  "a %s lookup that found nothing says so",
  async (completeness, text) => {
    await renderCard({
      runId: 1,
      key: "21 Cdo 1/2020",
      blockId: null,
      origin: "manual",
      status: "not_found",
      citation: "21 Cdo 1/2020",
      claim: "As held in 21 Cdo 1/2020.",
      completeness,
    });

    expect(await screen.findByText(text)).toBeDefined();
  },
);

// A number held only as another kind is neither missing nor checked: the
// card says what is held and offers it to choose.
test("a number held only as another kind lists what is held", async () => {
  await renderCard({
    runId: 1,
    key: "C-131/12",
    blockId: null,
    origin: "manual",
    status: "not_found",
    citation: "C-131/12",
    claim: "As held in C-131/12, the operator controls the data.",
    completeness: "complete",
    heldDecisions: [
      candidate(
        "00000000-0000-7000-8000-000000000003",
        "C-131/12",
        "Court of Justice",
        "opinion",
      ),
    ],
  });

  expect(
    await screen.findByText(/The case-law database holds C-131\/12 only as:/u),
  ).toBeDefined();
  expect(screen.getByRole("button", { name: "Check this one" })).toBeDefined();
  expect(
    screen.queryByText(
      "No decision matching C-131/12 in the case-law database",
    ),
  ).toBeNull();
});

const unread = (origin: "automatic" | "manual") =>
  ({
    runId: 1,
    key: "812/95",
    blockId: null,
    origin,
    status: "unavailable",
    citation: "812/95",
    reason: "no_text",
  }) as const;
const whileWritingSwitch = () =>
  screen.queryByRole("switch", {
    name: messages.settings.account.checkCitationsWhileWriting,
  });

test("an answer nobody asked for offers the switch, which saves the other choice", async () => {
  const saved: boolean[] = [];
  await renderCard(unread("automatic"), undefined, {
    save: (next) => {
      saved.push(next);
    },
  });
  expect(whileWritingSwitch()?.getAttribute("aria-checked")).toBe("true");

  // The whole row is the switch's label, so its name flips it.
  await act(async () =>
    screen
      .getByText(messages.settings.account.checkCitationsWhileWriting)
      .click(),
  );
  expect(saved).toEqual([false]);
});

test("the switch waits while a choice is being saved", async () => {
  const saved: boolean[] = [];
  await renderCard(unread("automatic"), undefined, {
    checked: false,
    isSaving: true,
    save: (next) => {
      saved.push(next);
    },
  });
  expect(whileWritingSwitch()?.getAttribute("aria-checked")).toBe("false");

  await act(async () =>
    screen
      .getByText(messages.settings.account.checkCitationsWhileWriting)
      .click(),
  );
  expect(saved).toEqual([]);
});

test("an answer the writer asked for offers no switch", async () => {
  await renderCard(unread("manual"));
  expect(screen.getByRole("complementary")).toBeDefined();
  expect(whileWritingSwitch()).toBeNull();
});
