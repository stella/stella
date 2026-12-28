import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { SIGNAL_KIND } from "@stll/api-contract/signals";
import type { SignalEvidence } from "@stll/api-contract/signals";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import ar from "@/i18n/langs/ar.json";
import en from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/inbox" });
const { cleanup, render } = await import("@testing-library/react");
const {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { LawChangeEvidence, LawChangeSummary } = await import("./law-change");

afterEach(cleanup);
afterAll(async () => unregisterDomEnvironment());

const wording = {
  kind: SIGNAL_KIND.LAW_CHANGE,
  provision: "§ 204/1 o. s. ř.",
  proposalId: null,
  skillId: "00000000-0000-4000-8000-000000000204",
  skillName: "Odvolání",
  passageCount: 2,
  versionKey: "2027-01-01",
  previously: "Lhůta činí deset dnů.",
  now: "Lhůta činí dvacet dnů.",
  inForce: "2027-01-01",
  transitional: "Zahájená řízení se dokončí podle dosavadních předpisů.",
} satisfies SignalEvidence;

const showChange = (
  evidence: Extract<SignalEvidence, { kind: typeof SIGNAL_KIND.LAW_CHANGE }>,
  locale: "en" | "ar",
  waitsForComputerUntil: string | null = null,
) => {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/inbox"] }),
    isServer: false,
  });
  return render(
    <IntlProvider
      locale={locale}
      messages={locale === "en" ? en : ar}
      timeZone="UTC"
    >
      <FormattingProvider locale={locale} timeZone="America/Los_Angeles">
        <RouterContextProvider router={router}>
          <div dir={locale === "ar" ? "rtl" : "ltr"}>
            <LawChangeSummary evidence={evidence} />
            <LawChangeEvidence
              evidence={evidence}
              waitsForComputerUntil={waitsForComputerUntil}
            />
          </div>
        </RouterContextProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
};

test("a dated change shows both wordings, the civil date, the transition and a link to the affected skill", () => {
  const ui = showChange(wording, "en");
  expect(ui.container.textContent).toContain("Affects 2 passages in Odvolání");
  expect(ui.container.textContent).toContain("In force from Jan 1, 2027");
  expect(ui.getByText("Jan 1, 2027")).toBeDefined();
  expect(ui.getByText(wording.previously)).toBeDefined();
  expect(ui.getByText(wording.now)).toBeDefined();
  expect(ui.getByText(wording.transitional)).toBeDefined();
  expect(
    ui
      .getByRole("link", { name: en.inbox.lawChange.openSkill })
      .getAttribute("href"),
  ).toBe(`/knowledge/tools/skills/${wording.skillId}`);
});

test("a suggestion that waits for a computer says until when, in the reader's time", () => {
  const waiting = showChange(wording, "en", "2126-11-04T08:00:00.000Z");
  // What joins the day and the time differs between runtimes.
  expect(waiting.container.textContent).toMatch(
    /The suggestion is waiting for a member's computer until Nov 4, 2126\D+12:00/u,
  );
  cleanup();
  expect(showChange(wording, "en").container.textContent).not.toContain(
    "is waiting for",
  );
});

test("undated evidence omits unavailable rows and isolates a skill name in Arabic", () => {
  const ui = showChange(
    {
      ...wording,
      inForce: null,
      versionKey: "updated-wording",
      transitional: null,
    },
    "ar",
  );
  expect(ui.getByText(wording.skillName).tagName).toBe("BDI");
  expect(ui.getByText(ar.inbox.evidence.previous)).toBeDefined();
  expect(ui.getByText(ar.inbox.evidence.current)).toBeDefined();
  expect(ui.queryByText(ar.billing.rates.effectiveFrom)).toBeNull();
  expect(ui.queryByText(ar.inbox.lawChange.transitional)).toBeNull();
  expect(ui.container.textContent).not.toContain("2027");
});

test("a drafted law change opens the exact proposal on the affected skill", () => {
  const proposalId = "00000000-0000-4000-8000-000000000205";
  const ui = showChange({ ...wording, proposalId }, "en");
  expect(
    ui.getByRole("link", { name: en.common.openProposal }).getAttribute("href"),
  ).toBe(`/knowledge/tools/skills/${wording.skillId}?proposalId=${proposalId}`);
});
