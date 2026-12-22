import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

import { CHAT_RESOURCE_HREF_PREFIX } from "@stll/api-contract";
import { toSafeId } from "@stll/api-contract/safe-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import type { OrganizationSettings } from "@/queries/organization-settings";

import { dockedChatLegalPayloads } from "../../../e2e/helpers/docked-chat-legal-payloads";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { decisionOptions } =
  await import("@/features/case-law/queries/decisions");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { MessageResponseImpl } =
  await import("@/components/ai-elements/message-response");
const { ChatAnswerDecisionProvider } = await import("./chat-decision-citation");
const { rehypeAnonSpans } = await import("./rehype-anon-spans");
const { StreamdownMentionLink } = await import("./streamdown-mention-link");
const { citationCheckCatalog } =
  await import("@/features/case-law/citation-check/citation-check-catalog");
const messages = (await import("@/i18n/langs/en.json")).default;

const ORGANIZATION_ID = "citation-org";
const USER_ID = "citation-member";
const UTC = parseTimeZoneId("UTC") ?? panic("UTC fixture must exist");

const cited = {
  ...dockedChatLegalPayloads.decision,
  id: toSafeId<"caseLawDecision">("019a0000-0000-7000-8000-000000000301"),
  caseNumber: "33 Cdo 957/2026",
  court: "Nejvyšší soud",
  courtAbbreviation: "NS",
  country: "CZE",
  language: "cs",
} satisfies PublicCaseLawDecision;

const settings = (status: "enabled" | "hidden") =>
  ({
    declaredFeatureIds: ["citation-check"],
    capabilities: { "citation-check": { status } },
    deploymentFeatures: { legalLists: false, invoiceLinks: false },
    documentProcessingMode: "off",
    matterNumberPattern: "{year}/{number}",
    documentNamePattern: null,
    matterNumberPadding: 3,
    matterNumberingEnabled: false,
    notificationDetailsHidden: false,
    practiceJurisdictions: [],
    promptCachingEnabled: true,
    aiInstructions: "",
    aiInstructionsMaxLength: 3000,
    managedAIResidency: "eu",
    memoryExtractionEnabled: false,
    localRunMaxApprovalMode: "full_auto",
    localRunNetwork: { mode: "open" },
    desktopAIActions: "preferred",
    timeMinimumUnitMinutes: 1,
    timeEditWindowDays: 30,
    timeLockedThroughMonth: null,
    timeNarrativeRequired: false,
    timeZone: UTC,
    primaryJurisdictionTimeZone: UTC,
    timeZoneSource: "organization",
  }) satisfies OrganizationSettings;

const PASSAGE = "Uznáním dluhu počíná běžet nová promlčecí doba.";
const CHECKED_DECISION = {
  id: cited.id,
  caseNumber: cited.caseNumber,
  country: cited.country,
  court: cited.court,
  courtAbbreviation: cited.courtAbbreviation,
  decisionDate: "2026-01-15",
  decisionTypeKind: "judgment",
  language: "cs",
  languageAlternates: [],
  slug: null,
};
const SUPPORTED = {
  status: "checked",
  decision: CHECKED_DECISION,
  relation: "supports",
  probability: 0.9,
  confidence: 0.9,
  passage: { anchor: "p-1", text: PASSAGE },
};

const originalFetch = globalThis.fetch;
const clients: InstanceType<typeof QueryClient>[] = [];
/** Every check requested, as the endpoint would receive it. */
let checks: unknown[] = [];

const answerChecksWith = (answer: unknown) => {
  checks = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (!request.url.endsWith("/case/citations/check")) {
        return panic(`Unexpected request: ${request.url}`);
      }
      checks.push(await request.json());
      return Response.json(answer);
    },
    { preconnect: originalFetch.preconnect },
  );
};

beforeAll(async () => {
  citationCheckCatalog.preload("en");
  await import("@/features/case-law/citation-check/i18n/langs/en.json");
  await import("./checked-inline-citation");
});
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const LINK_COMPONENTS = {
  a: (props: ComponentProps<"a">) => (
    <StreamdownMentionLink {...props} interactive />
  ),
};

const renderAnswer = async ({
  feature,
  markdown = `Debtor Nova\u00a0Trade acknowledged the debt, so the period runs anew ([${cited.caseNumber}](${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${cited.id})). It lasts ten years.`,
  turnStatus = "finished",
  marking = "marked",
  original = "Nova\u00a0Trade",
}: {
  original?: string;
  /** Whether the answer marks its restored values, as chat does. */
  marking?: "marked" | "unmarked";
  feature: "enabled" | "hidden";
  markdown?: string;
  turnStatus?: "running" | "finished";
}) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  clients.push(client);
  client.setQueryData(decisionOptions(cited.id).queryKey, cited);
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
    }).queryKey,
    settings(feature),
  );
  const pairs = [{ placeholder: "[ORG_1]", original }];
  const message = {
    id: "answer",
    role: "assistant",
    parts: [{ type: "text", content: markdown }],
    metadata: {
      anonRestorations: {
        pairs,
      },
    },
  } satisfies ChatUIMessage;
  await act(async () => {
    render(
      <ChatThreadTestRouter>
        <QueryClientProvider client={client}>
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: ORGANIZATION_ID,
              id: USER_ID,
              email: "member@example.test",
              name: "Member",
              image: null,
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <IntlProvider locale="en" messages={messages} timeZone="UTC">
              <FormattingProvider locale="en" timeZone="UTC">
                <WebReaderPresentationProvider>
                  <ChatAnswerDecisionProvider
                    isAwaitingUser={false}
                    message={message}
                    turnStatus={turnStatus}
                  >
                    <MessageResponseImpl
                      components={LINK_COMPONENTS}
                      rehypePlugins={
                        marking === "marked" ? [[rehypeAnonSpans, pairs]] : []
                      }
                      sourceOffsets
                    >
                      {markdown}
                    </MessageResponseImpl>
                  </ChatAnswerDecisionProvider>
                </WebReaderPresentationProvider>
              </FormattingProvider>
            </IntlProvider>
          </AuthenticatedUserProvider>
        </QueryClientProvider>
      </ChatThreadTestRouter>,
    );
    await Promise.resolve();
  });
};

const card = () => document.querySelector('[data-slot="reference-peek"]');

const openCard = async () => {
  const chip = await waitFor(
    () =>
      document.querySelector("[data-decision-citation]") ??
      panic("The answer drew no citation"),
  );
  await act(async () => {
    fireEvent.click(chip);
    await Promise.resolve();
  });
  await waitFor(() => expect(card() !== null).toBe(true));
};

const pressEscape = async () => {
  await act(async () => {
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    await Promise.resolve();
  });
};

const closeCard = async () => {
  // Escape closes the innermost layer first: the focused action's tooltip.
  await pressEscape();
  await pressEscape();
  await waitFor(() => expect(card() === null).toBe(true));
};

const checkButton = () =>
  screen.queryByRole("button", { name: "Check citation" });

const pressCheck = async () => {
  const button = await waitFor(
    () => checkButton() ?? panic("The card offers no check"),
  );
  await act(async () => {
    fireEvent.click(button);
    await Promise.resolve();
  });
};

test("without the feature a citation's card offers no check", async () => {
  answerChecksWith(SUPPORTED);
  await renderAnswer({ feature: "hidden" });
  await openCard();

  expect(checkButton()).toBeNull();
  expect(checks).toEqual([]);
});

test("a running turn offers no check of a sentence it may still change", async () => {
  answerChecksWith(SUPPORTED);
  await renderAnswer({ feature: "enabled", turnStatus: "running" });
  await openCard();

  expect(checkButton()).toBeNull();
  expect(checks).toEqual([]);
});

test("a check runs only when asked for, once, without the values the chat withheld", async () => {
  answerChecksWith(SUPPORTED);
  await renderAnswer({ feature: "enabled" });
  await openCard();
  await waitFor(() => expect(checkButton() !== null).toBe(true));
  // Drawing the answer and opening the card cost nothing.
  expect(checks).toEqual([]);

  await pressCheck();
  expect(await screen.findByText("Supports")).toBeDefined();
  expect(
    screen.getByText("The decision’s text states what the sentence says."),
  ).toBeDefined();
  expect(screen.getByText(PASSAGE)).toBeDefined();
  const request = {
    cited: { as: "link", decisionId: cited.id },
    claim: `Debtor [ORG_1] acknowledged the debt, so the period runs anew (${cited.caseNumber}).`,
  };
  expect(checks).toEqual([request]);

  // The answer outlives the card it was asked from.
  await closeCard();
  await openCard();
  expect(await screen.findByText("Supports")).toBeDefined();
  expect(checks).toEqual([request]);
});

test("an answer whose restored values are not marked offers no check", async () => {
  answerChecksWith(SUPPORTED);
  await renderAnswer({ feature: "enabled", marking: "unmarked" });
  await openCard();

  expect(checkButton()).toBeNull();
});

test("a value broken over two paragraphs offers no check beside either part", async () => {
  answerChecksWith(SUPPORTED);
  await renderAnswer({
    feature: "enabled",
    original: "Nova\n\nTrade",
    markdown: `Nova\n\nTrade acknowledged the debt, so the period runs anew ([${cited.caseNumber}](${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${cited.id})).`,
  });
  await openCard();

  expect(checkButton()).toBeNull();
});

test("a finding on an Advocate General's opinion never calls it the court's", async () => {
  answerChecksWith({
    ...SUPPORTED,
    decision: { ...CHECKED_DECISION, decisionTypeKind: "opinion" },
  });
  await renderAnswer({ feature: "enabled" });
  await openCard();
  await pressCheck();

  expect(
    await screen.findByText(
      "The opinion’s text states what the sentence says.",
    ),
  ).toBeDefined();
});

test("a decision the database does not hold is reported as such, not as unsupported", async () => {
  answerChecksWith({
    status: "not_found",
    basis: {
      read: "decision_index",
      scope: cited.id,
      asOf: null,
      completeness: "complete",
    },
  });
  await renderAnswer({ feature: "enabled" });
  await openCard();
  await pressCheck();

  expect(
    await screen.findByText(
      `No decision matching ${cited.caseNumber} in the case-law database`,
    ),
  ).toBeDefined();
  expect(screen.queryByText("Does not address")).toBeNull();
});
