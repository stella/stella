import type { ComponentProps, ReactElement } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { DECISION_BODY_TEXT_SOURCE } from "@stll/api-contract/case-law-body-source";
import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import {
  CHAT_APPROVED_CALL_ENDED_ERROR,
  endedApprovedCallOutput,
} from "@stll/api-contract/chat-approved-call";
import {
  CHAT_STEP_LEDGER_KEY,
  type ChatStepLedger,
  type ChatStepRef,
  readChatStepRefTargets,
} from "@stll/api-contract/chat-step-ledger";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";
import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { createTestState } from "@stll/test-state";

import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import type { PresentationPrefs } from "@/lib/account/presentation-prefs/preferences";

GlobalRegistrator.register({
  url: "http://localhost:3000/chat",
  width: 1280,
  settings: {
    navigation: {
      disableMainFrameNavigation: true,
      disableChildFrameNavigation: true,
      disableChildPageNavigation: true,
      disableFallbackToSetURL: true,
    },
  },
});
const originalFetch = globalThis.fetch;
const idleFetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
globalThis.fetch = idleFetch;
// Decisions open in stella only where public law is served.
const state = createTestState({ file: import.meta.path, config: {} });
state.setEnv("VITE_PUBLIC_LAW_ENABLED", "true");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { PresentationPrefsProvider } =
  await import("@/lib/account/presentation-prefs/provider");
const { defaultPresentationPrefs } =
  await import("@/lib/account/presentation-prefs/preferences");
const { createPresentationPrefsSync } =
  await import("@/lib/account/presentation-prefs/sync");
const { useInspectorTabsStore } =
  await import("@/components/inspector/inspector-tabs-store");
const { isCaseDecisionViewPayload } =
  await import("@/components/inspector/case-decision-view");
const { toSafeId } = await import("@/lib/safe-id");
const enMessages = (await import("@/i18n/langs/en.json")).default;
const csMessages = (await import("@/i18n/langs/cs.json")).default;
const { ToolCallCard } = await import("./tool-call-card");
const { ToolApprovalCard } = await import("./tool-approval-card");
const { ChatApprovalContext } = await import("./chat-approval-context");
const { testChatApprovalContextValue } =
  await import("./chat-approval-context.test-fixtures");

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(async () => {
  await act(async () => {
    cleanup();
    await Promise.all(clients.map(async (client) => client.cancelQueries()));
    clients.length = 0;
    useInspectorTabsStore.setState({ tabs: [], activeId: null });
    globalThis.fetch = idleFetch;
  });
});
afterAll(async () => {
  await act(async () => {});
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const DECISION_ID = "f46d5994-ab9f-5a53-8172-80d000959426";
const READER_URL =
  "http://localhost:3000/law/cze/cases/ustavni-soud/iii-us-2429-24";
const STATUTE_URL =
  "http://localhost:3000/law/cze/statutes/99-1963-sb-obcansky-soudni-rad#par_243f";
const SCRIPT =
  'const r = await external_search_case_law({country:"CZE", queries:["dovolání podané neoprávněnou osobou"]});\nreturn JSON.stringify(r).slice(0,9000);';

const decisionRef = (
  index: number,
  decisionId = `${String(index).padStart(8, "0")}-ab9f-5a53-8172-80d000959426`,
): ChatStepRef => ({
  type: "decision",
  decisionId,
  caseNumber: index === 0 ? "III.ÚS 2429/24" : `I.ÚS ${String(index)}/26`,
  court: "Ústavní soud",
  courtAbbreviation: "ÚS",
  country: "CZE",
  decisionDate: "2026-04-15",
  ecli: null,
  summary: "Rozhodnutí o dovolání má patřit senátu.",
  url:
    index === 0
      ? READER_URL
      : `http://localhost:3000/law/cze/cases/ustavni-soud/i-us-${String(index)}-26`,
  sourceUrl: null,
});

const LEDGER = {
  calls: [
    {
      tool: "search_case_law",
      queries: ["dovolání podané neoprávněnou osobou"],
      filters: [
        { kind: "country", value: "CZE" },
        { kind: "court", value: "ÚS" },
        { kind: "dateFrom", value: "2020-01-01" },
      ],
      outcome: "ok",
      found: [decisionRef(0, DECISION_ID)],
      foundOmitted: 0,
    },
    {
      tool: "read_statute_provisions",
      queries: [],
      filters: [],
      outcome: "ok",
      found: [
        {
          type: "statute",
          eli: "https://www.e-sbirka.cz/eli/cz/sb/1963/99",
          anchor: "par_243f",
          label: "§ 243f o. s. ř.",
          validFrom: "2026-01-01",
          validTo: null,
          url: STATUTE_URL,
          sourceUrl: null,
        },
      ],
      foundOmitted: 0,
    },
    {
      tool: "search_case_law",
      queries: ["zákonný soudce samosoudce"],
      filters: [{ kind: "court", value: "NS" }],
      outcome: "error",
      found: [],
      foundOmitted: 0,
    },
  ],
  callsOmitted: 0,
} satisfies ChatStepLedger;

type StepPart = ComponentProps<typeof ToolCallCard>["part"];

// What the script returned: its own serialization, cut off mid-record.
const TRUNCATED_RESULT = {
  logs: [],
  result:
    '{"results":[{"url":"http://localhost:3000/law/cze/cases/ustavni-soud/iii-us',
  success: true,
};

const codeStep = (
  ledger: ChatStepLedger | undefined,
  output: Record<string, unknown> = TRUNCATED_RESULT,
): StepPart => ({
  type: "tool-call",
  id: "code-step",
  name: "execute_typescript",
  arguments: JSON.stringify({ typescriptCode: SCRIPT }),
  input: { typescriptCode: SCRIPT },
  output:
    ledger === undefined
      ? output
      : { ...output, [CHAT_STEP_LEDGER_KEY]: ledger },
  state: "complete",
});

const citing = (decisionIds: readonly string[]) => ({
  appOrigins: new Set(["http://localhost:3000"]),
  decisionIds: new Set(decisionIds),
  hrefKeys: new Set<string>(),
});

const prefsSync = (prefs: PresentationPrefs) =>
  createPresentationPrefsSync({
    initialPrefs: prefs,
    read: async () => await Promise.resolve(prefs),
    write: async (patch) => await Promise.resolve({ ...prefs, ...patch }),
  });

const renderCard = async ({
  card,
  locale = "en",
  technical = false,
}: {
  card: ReactElement;
  locale?: "cs" | "en";
  technical?: boolean;
}) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  const prefs = {
    ...defaultPresentationPrefs,
    chatTechnicalDetails: technical,
  };
  const root = router.createRootRoute({ component: router.Outlet });
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/chat",
    component: () => card,
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/chat"] }),
    routeTree: root.addChildren([page]),
    isServer: false,
  });
  await appRouter.load();
  return render(
    <QueryClientProvider client={client}>
      <PresentationPrefsProvider initialPrefs={prefs} sync={prefsSync(prefs)}>
        <IntlProvider
          locale={locale}
          messages={locale === "cs" ? csMessages : enMessages}
          timeZone="UTC"
        >
          <FormattingProvider locale={locale} timeZone="UTC">
            <router.RouterProvider router={appRouter} />
          </FormattingProvider>
        </IntlProvider>
      </PresentationPrefsProvider>
    </QueryClientProvider>,
  );
};

const openStep = async (locale: "cs" | "en" = "en") => {
  const messages = locale === "cs" ? csMessages : enMessages;
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.chat.toolCall.toggleDetails,
    }),
  );
};

// What only a developer reads: the script, its function names, JSON.
const TECHNICAL_TEXT = [
  "external_search_case_law",
  "typescriptCode",
  "JSON.stringify",
  '{"results"',
  '"success"',
  "stepLedger",
];

const expectNoTechnicalText = (text: string) => {
  for (const fragment of TECHNICAL_TEXT) {
    expect(text.includes(fragment)).toBe(false);
  }
};

describe("an opened code step reads as research, not code", () => {
  test("it shows what was searched with its filters and what came back, with no code or raw result", async () => {
    const view = await renderCard({
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          answerCitations={citing([DECISION_ID])}
          failureOutcome="recovered"
          part={codeStep(LEDGER)}
        />
      ),
    });
    await openStep();

    const text = view.container.textContent;
    expect(text).toContain("dovolání podané neoprávněnou osobou");
    // Each filter is a chip; "ÚS" is also the found decision's court.
    for (const chip of ["CZE", "ÚS", "From Jan 1, 2020", "NS"]) {
      expect(screen.getAllByText(chip).length).toBeGreaterThan(0);
    }
    expect(
      screen.getByText(
        "1 decision found, 1 used in the answer · 1 statute or provision",
      ),
    ).toBeDefined();
    expect(
      screen.getByText(enMessages.chat.stepDigest.usedInAnswer),
    ).toBeDefined();
    expect(
      screen.getByText(enMessages.chat.stepDigest.lookupDidNotGoThrough),
    ).toBeDefined();
    expect(screen.getByText("Version from Jan 1, 2026")).toBeDefined();

    // Each find opens where an inline citation opens it.
    const decision = screen.getByRole("link", { name: /III\.ÚS 2429\/24/u });
    expect(decision.getAttribute("href")).toBe(READER_URL);
    const provision = screen.getByRole("link", { name: /§ 243f o\. s\. ř\./u });
    expect(provision.getAttribute("href")).toBe(STATUTE_URL);

    expectNoTechnicalText(text);
    expect(
      screen.queryByRole("button", {
        name: enMessages.chat.stepDigest.technicalDetails,
      }),
    ).toBeNull();
  });

  test("a found decision opens in the side panel, as an inline citation does", async () => {
    const requests: string[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const request = new Request(input, init);
        const pathname = new URL(request.url).pathname;
        requests.push(pathname);
        // Any other read is unexpected; it is recorded and fails the
        // assertion on `requests` below.
        return pathname.endsWith(`/case/decisions/${DECISION_ID}`)
          ? Response.json(DECISION)
          : Response.json(null, { status: 404 });
      },
      { preconnect: () => undefined },
    );
    await renderCard({
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          failureOutcome="recovered"
          part={codeStep(LEDGER)}
        />
      ),
    });
    await openStep();
    fireEvent.click(screen.getByRole("link", { name: /III\.ÚS 2429\/24/u }));

    await waitFor(() => {
      expect(
        useInspectorTabsStore
          .getState()
          .tabs.flatMap((tab) =>
            tab.type === "view" && isCaseDecisionViewPayload(tab.payload)
              ? [tab.payload.decisionId]
              : [],
          ),
      ).toEqual([DECISION_ID]);
    });
    expect(
      requests.map((pathname) =>
        pathname.endsWith(`/case/decisions/${DECISION_ID}`),
      ),
    ).toEqual([true]);
  });

  test("Czech counts say how many decisions came back and how many the answer used", async () => {
    const found = Array.from({ length: 12 }, (_, index) => decisionRef(index));
    const cited = found
      .slice(0, 3)
      .flatMap((ref) => (ref.type === "decision" ? [ref.decisionId] : []));
    await renderCard({
      locale: "cs",
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          answerCitations={citing(cited)}
          failureOutcome="recovered"
          part={codeStep({
            calls: [
              {
                tool: "search_case_law",
                queries: ["dovolání"],
                filters: [],
                outcome: "ok",
                found,
                foundOmitted: 0,
              },
            ],
            callsOmitted: 0,
          })}
        />
      ),
    });
    await openStep("cs");

    expect(
      screen.getByText("12 rozhodnutí nalezeno, 3 použita v odpovědi"),
    ).toBeDefined();
    expect(
      screen.getAllByText(csMessages.chat.stepDigest.usedInAnswer),
    ).toHaveLength(3);
  });

  test("a code step from before ledgers says so instead of showing its code", async () => {
    const view = await renderCard({
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          failureOutcome="recovered"
          part={codeStep(undefined)}
        />
      ),
    });
    await openStep();

    expect(
      screen.getByText(enMessages.chat.stepDigest.notRecorded),
    ).toBeDefined();
    expectNoTechnicalText(view.container.textContent);
  });
});

describe("what a lookup found, as its own answer says it", () => {
  // A decision as a read names it without its details: no court, no link.
  const readDecision = {
    decisionId: DECISION_ID,
    caseNumber: "III.ÚS 2429/24",
    court: null,
    courtAbbreviation: null,
    country: null,
    decisionDate: null,
    ecli: null,
    url: null,
    sourceUrl: null,
  } as const;

  test("a decision read without its details, the passages a search inside it matched and a search each show what they found", async () => {
    const view = await renderCard({
      locale: "cs",
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          failureOutcome="recovered"
          part={codeStep({
            calls: [
              {
                tool: "read_case_law_decision",
                queries: [],
                filters: [],
                outcome: "ok",
                found: [{ type: "decision", ...readDecision, summary: null }],
                foundOmitted: 0,
              },
              {
                tool: "read_case_law_decision",
                queries: ["zákonný soudce"],
                filters: [],
                outcome: "ok",
                found: [
                  { type: "decisionPassages", ...readDecision, hitCount: 3 },
                ],
                foundOmitted: 0,
              },
              {
                tool: "search_case_law",
                queries: ["zmatečnostní žaloba"],
                filters: [],
                outcome: "ok",
                found: [decisionRef(1)],
                foundOmitted: 0,
              },
            ],
            callsOmitted: 0,
          })}
        />
      ),
    });
    await openStep("cs");

    const text = view.container.textContent;
    expect(screen.getAllByText("III.ÚS 2429/24")).toHaveLength(2);
    expect(screen.getByText("3 odpovídající pasáže")).toBeDefined();
    expect(screen.getByText("I.ÚS 1/26 · 15. 4. 2026")).toBeDefined();
    // The decision a search inside it matched counts once with its read.
    expect(screen.getByText("2 rozhodnutí nalezena")).toBeDefined();
    expect(text).not.toContain(csMessages.chat.stepDigest.nothingFound);
  });

  test("says nothing matched only where the answer said so, not for a lookup that names nothing citable", async () => {
    const view = await renderCard({
      locale: "cs",
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          failureOutcome="recovered"
          part={codeStep({
            calls: [
              {
                tool: "search_guidance",
                queries: ["náhrada nemajetkové újmy"],
                filters: [],
                outcome: "ok",
                found: [],
                foundOmitted: 0,
              },
              {
                tool: "read_case_law_decision",
                queries: ["rozhodčí doložka"],
                filters: [],
                outcome: "nothingFound",
                found: [],
                foundOmitted: 0,
              },
            ],
            callsOmitted: 0,
          })}
        />
      ),
    });
    await openStep("cs");

    expect(view.container.textContent).toContain("náhrada nemajetkové újmy");
    expect(
      screen.getAllByText(csMessages.chat.stepDigest.nothingFound),
    ).toHaveLength(1);
    const [nothing] = screen.getAllByText(
      csMessages.chat.stepDigest.nothingFound,
    );
    expect(nothing?.closest("li")?.textContent).toContain("rozhodčí doložka");
  });

  test("says nothing was there for a lookup without a query, and stays quiet for one that answered with nothing citable", async () => {
    const view = await renderCard({
      locale: "cs",
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          failureOutcome="recovered"
          part={codeStep({
            calls: [
              // An empty first page of a matter's documents.
              {
                tool: "list_documents",
                queries: [],
                filters: [],
                outcome: "nothingFound",
                found: [],
                foundOmitted: 0,
              },
              // A list of tasks: nothing a person would read here.
              {
                tool: "list_tasks",
                queries: [],
                filters: [],
                outcome: "ok",
                found: [],
                foundOmitted: 0,
              },
            ],
            callsOmitted: 0,
          })}
        />
      ),
    });
    await openStep("cs");

    const lookups = view.container.querySelectorAll(
      "[data-step-digest] > ul > li",
    );
    expect(lookups).toHaveLength(1);
    expect(lookups[0]?.textContent).toBe(
      csMessages.chat.stepDigest.nothingFound,
    );
  });
});

describe("the technical details setting", () => {
  test("keeps today's code and output behind a collapsed section", async () => {
    const view = await renderCard({
      technical: true,
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          failureOutcome="recovered"
          part={codeStep(LEDGER)}
        />
      ),
    });
    await openStep();

    // The digest still leads; the section starts collapsed.
    expect(view.container.textContent).toContain(
      "dovolání podané neoprávněnou osobou",
    );
    expect(
      view.container.textContent.includes("external_search_case_law"),
    ).toBe(false);

    fireEvent.click(
      screen.getByRole("button", {
        name: enMessages.chat.stepDigest.technicalDetails,
      }),
    );

    const text = view.container.textContent;
    expect(text).toContain("external_search_case_law");
    expect(text).toContain('"success": true');
    // The ledger is the digest above, not part of the raw result.
    expect(text.includes(CHAT_STEP_LEDGER_KEY)).toBe(false);
  });

  test("a failed step says what did not go through in a quiet line, and its raw error only with the setting", async () => {
    const failed = codeStep(
      {
        calls: [
          {
            tool: "search_case_law",
            queries: ["indemnity cap carve-outs"],
            filters: [],
            outcome: "error",
            found: [],
            foundOmitted: 0,
          },
        ],
        callsOmitted: 0,
      },
      {
        error: { message: "TypeError: r.results is undefined at line 2" },
        logs: [],
        success: false,
      },
    );
    for (const technical of [false, true]) {
      const view = await renderCard({
        technical,
        card: (
          <ToolCallCard
            activeOrganizationId="test-org"
            failureOutcome="terminal"
            part={failed}
          />
        ),
      });
      await openStep();

      // The mark names the failure; the step body draws no red and no
      // per-step failure line.
      expect(
        screen.getByRole("img", { name: enMessages.chat.toolCall.failed }),
      ).toBeDefined();
      expect(
        view.container.textContent.includes(enMessages.chat.toolCall.failed),
      ).toBe(false);
      const notThrough = screen.getByText(
        enMessages.chat.stepDigest.lookupDidNotGoThrough,
      );
      expect(notThrough.className.includes("text-muted-foreground")).toBe(true);
      expect(
        view.container.querySelectorAll("[data-step-digest] .text-destructive"),
      ).toHaveLength(0);
      const technicalToggle = screen.queryByRole("button", {
        name: enMessages.chat.stepDigest.technicalDetails,
      });
      expect(technicalToggle !== null).toBe(technical);
      if (technicalToggle !== null) {
        fireEvent.click(technicalToggle);
        expect(view.container.textContent.includes("TypeError")).toBe(true);
      } else {
        expect(view.container.textContent.includes("TypeError")).toBe(false);
      }
      view.unmount();
    }
  });
});

const absentText = { type: "absent", reason: "not_published" } as const;
const DECISION = {
  appealReviews: noDecisionReviewFound(),
  extractionWarnings: [],
  citationCount: 0,
  id: toSafeId<"caseLawDecision">(DECISION_ID),
  caseNumber: "III.ÚS 2429/24",
  caseNumberType: "case-number",
  country: "CZE",
  court: "Ústavní soud",
  courtId: null,
  courtAbbreviation: "ÚS",
  courtTier: "constitutional",
  decisionDate: "2026-04-15",
  decisionType: null,
  ecli: null,
  language: "cs",
  caseFile: { items: [], nextCursor: null, limit: 50 },
  languageAlternates: [],
  languageGroupKey: null,
  slug: null,
  citationsFrom: [],
  citationsTo: [],
  citationsNextCursor: null,
  createdAt: "2026-04-15T00:00:00.000Z",
  updatedAt: "2026-04-15T00:00:00.000Z",
  documentAst: null,
  documentAstSource: null,
  documentWindow: WHOLE_DOCUMENT_WINDOW,
  projectionDigest: null,
  hasDocument: false,
  documentPending: false,
  documentReadFailed: false,
  documentUnavailable: false,
  textIncompleteReason: null,
  textWithheldReason: null,
  documentUrl: null,
  fulltext: null,
  headnote: absentText,
  identifiersOmitted: 0,
  identifiers: [{ type: "case-number", value: "III.ÚS 2429/24" }],
  judges: [],
  metadata: {},
  sections: null,
  bodySource: { textSource: DECISION_BODY_TEXT_SOURCE.HOST },
  resolution: { type: "direct" },
  source: {
    adapterKey: "synthetic",
    id: toSafeId<"caseLawSource">("00000000-0000-4000-8000-000000000002"),
    name: "Synthetic source",
    allowsDerivedAi: false,
  },
  aiUse: { text: false, publisherFields: false },
  sourceAttributionUrl: null,
  sourceLanguages: null,
  sourceUrl: null,
  textFields: {
    abstract: absentText,
    headnote: absentText,
    legalSentence: absentText,
    summary: absentText,
  },
} satisfies PublicCaseLawDecision;

const MATTER_ID = "6cbf3f81-bcc9-55da-8a4e-840221d4cabe";
const READABLE_DOCUMENT_ID = "84824638-eb81-58c5-8a81-5d7e961fb7d5";
const UNREADABLE_DOCUMENT_ID = "0a1c0de0-0000-5000-8000-000000000003";

const MATTER_LEDGER = {
  calls: [
    {
      tool: "search_across_matters",
      queries: ["limitation of liability cap"],
      filters: [],
      outcome: "ok",
      found: [
        {
          type: "document",
          ref: "ent_1",
          title: "Supplier_Agreement.docx",
          kind: "document",
        },
        {
          type: "document",
          ref: "ent_2",
          title: "Side_Letter_Northstar.docx",
          kind: "document",
        },
        {
          type: "document",
          ref: "ent_3",
          title: "Unbound_Note.docx",
          kind: "document",
        },
      ],
      foundOmitted: 0,
    },
  ],
  callsOmitted: 0,
} satisfies ChatStepLedger;

// What the stored message binds: `ent_1` and `ent_2`, never `ent_3`.
const MATTER_REF_TARGETS = readChatStepRefTargets({
  version: 2,
  refs: [
    {
      ref: "ent_1",
      kind: "entity",
      entity: { type: "entity", id: READABLE_DOCUMENT_ID },
      workspace: { type: "workspace", id: MATTER_ID },
    },
    {
      ref: "ent_2",
      kind: "entity",
      entity: { type: "entity", id: UNREADABLE_DOCUMENT_ID },
      workspace: { type: "workspace", id: MATTER_ID },
    },
  ],
  entities: [],
  unresolvedInputs: [],
  workspaceScope: [],
});

const SUPPLIER_AGREEMENT = {
  id: READABLE_DOCUMENT_ID,
  name: "Supplier_Agreement.docx",
  kind: "document",
  fields: [
    {
      id: "field-file",
      propertyId: "property-file",
      content: {
        type: "file",
        fileName: "Supplier_Agreement.docx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        pdfFileId: null,
      },
    },
  ],
};

/** The viewer's entity reads: one document they may read, a refusal for any
 *  other. */
const entityReads = (requests: string[]) =>
  Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const pathname = new URL(new Request(input, init).url).pathname;
      requests.push(pathname);
      return pathname.endsWith(`/entity/${READABLE_DOCUMENT_ID}`)
        ? Response.json(SUPPLIER_AGREEMENT)
        : Response.json({ message: "Not found" }, { status: 404 });
    },
    { preconnect: () => undefined },
  );

const renderMatterStep = async () =>
  await renderCard({
    card: (
      <ToolCallCard
        activeOrganizationId="test-org"
        failureOutcome="recovered"
        part={codeStep(MATTER_LEDGER)}
        stepRefTargets={MATTER_REF_TARGETS}
      />
    ),
  });

describe("a found matter document", () => {
  test("opens in the side panel as a mention in chat does, when the viewer may read it", async () => {
    globalThis.fetch = entityReads([]);
    await renderMatterStep();
    await openStep();

    const link = await screen.findByRole("link", {
      name: /Supplier_Agreement/u,
    });
    const address = new URL(
      link.getAttribute("href") ?? "",
      window.location.origin,
    );
    expect(address.pathname).toContain(`/workspaces/${MATTER_ID}/`);
    expect(address.searchParams.get("entity")).toBe(READABLE_DOCUMENT_ID);
    expect(address.searchParams.get("field")).toBe("field-file");
    fireEvent.click(link);
    await waitFor(() => {
      expect(
        useInspectorTabsStore.getState().tabs.flatMap((tab) =>
          // A file opens in the file tab (`FileTab`, typed "pdf").
          tab.type === "pdf" ? [[tab.workspaceId, tab.entityId]] : [],
        ),
      ).toEqual([[MATTER_ID, READABLE_DOCUMENT_ID]]);
    });
  });

  test("one the viewer may not read, or its message never bound, stays the title it was and opens nothing", async () => {
    const requests: string[] = [];
    globalThis.fetch = entityReads(requests);
    await renderMatterStep();
    await openStep();
    await screen.findByRole("link", { name: /Supplier_Agreement/u });
    await waitFor(() => {
      expect(requests).toContain(
        `/v1/entities/${MATTER_ID}/entity/${UNREADABLE_DOCUMENT_ID}`,
      );
    });

    for (const title of ["Side_Letter_Northstar.docx", "Unbound_Note.docx"]) {
      expect(screen.getByText(title).closest("button, a")).toBeNull();
    }
    // Only bound refs are read, and each by its own matter's entity read.
    expect(requests.toSorted()).toEqual(
      [
        `/v1/entities/${MATTER_ID}/entity/${READABLE_DOCUMENT_ID}`,
        `/v1/entities/${MATTER_ID}/entity/${UNREADABLE_DOCUMENT_ID}`,
      ].toSorted(),
    );
  });
});

describe("an approved call its turn ended before it started", () => {
  // The words the model reads for the call, which the page never shows.
  const modelText = CHAT_APPROVED_CALL_ENDED_ERROR["not-started"];

  test("its step names the ending in the page's words, with technical details on", async () => {
    const view = await renderCard({
      technical: true,
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          failureOutcome="terminal"
          part={{
            type: "tool-call",
            id: "unstarted-search",
            name: "search-chat-history",
            arguments: '{"query":"notice period"}',
            input: { query: "notice period" },
            output: endedApprovedCallOutput("not-started"),
            state: "error",
          }}
        />
      ),
    });
    await openStep();
    fireEvent.click(
      screen.getByRole("button", {
        name: enMessages.chat.stepDigest.technicalDetails,
      }),
    );

    const text = view.container.innerHTML;
    expect(text).toContain(enMessages.chat.toolCall.notStarted);
    expect(text).toContain("notice period");
    expect(text.includes(modelText)).toBe(false);
  });

  test("a code step's says only that it did not run, not that it kept no record", async () => {
    const view = await renderCard({
      technical: true,
      card: (
        <ToolCallCard
          activeOrganizationId="test-org"
          failureOutcome="terminal"
          part={{
            ...codeStep(undefined),
            output: endedApprovedCallOutput("not-started"),
            state: "error",
          }}
        />
      ),
    });
    await openStep();

    const text = view.container.innerHTML;
    expect(text).toContain(enMessages.chat.toolCall.notStarted);
    expect(text.includes(enMessages.chat.stepDigest.notRecorded)).toBe(false);
    expect(text.includes(modelText)).toBe(false);
  });

  test("its approval card shows no raw error, with technical details on", async () => {
    const input = { query: "court fees" };
    const view = await renderCard({
      technical: true,
      card: (
        <ChatApprovalContext value={testChatApprovalContextValue}>
          <ToolApprovalCard
            isAwaitingUser={false}
            isTurnActive={false}
            asked={null}
            part={{
              approval: {
                approved: true,
                id: engineApprovalId("unstarted-tool-call"),
                needsApproval: true,
              },
              arguments: JSON.stringify(input),
              id: "unstarted-tool-call",
              input,
              name: "web_search",
              output: endedApprovedCallOutput("not-started"),
              state: "error",
              type: "tool-call",
            }}
          />
        </ChatApprovalContext>
      ),
    });

    expect(
      await screen.findByRole("img", {
        name: enMessages.chat.toolCall.notStarted,
      }),
    ).toBeDefined();
    // Every disclosure open: its input shows, its raw output nowhere.
    for (const disclosure of screen.queryAllByText(
      enMessages.common.showDetails,
    )) {
      fireEvent.click(disclosure);
    }
    const text = view.container.innerHTML;
    expect(text).toContain("court fees");
    expect(text.includes(enMessages.chat.toolCall.output)).toBe(false);
    expect(text.includes(modelText)).toBe(false);
  });
});
