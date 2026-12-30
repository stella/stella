import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { createRequire } from "node:module";

import {
  CHAT_RESOURCE_HREF_PREFIX,
  CHAT_THREAD_NOT_FOUND_ERROR_CODE,
} from "@stll/api-contract";
import { CITATION_CHECK_CHAT_ANONYMIZED_CODE } from "@stll/api-contract/citation-check";
import { API_VALIDATION_ERROR_CODE } from "@stll/api-contract/error";
import { toSafeId } from "@stll/api-contract/safe-id";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import type { ChatUIMessage } from "@/components/chat/chat-ui-tools";
import type { PublicCaseLawDecision } from "@/features/case-law/public-decision";
import type { ChatThreadAnonymization } from "@/features/chat/chat-runtime-registry";

import { dockedChatLegalPayloads } from "../../../e2e/helpers/docked-chat-legal-payloads";

GlobalRegistrator.register({ url: "http://localhost:3000/chat" });

/** Which modules that run a check are loaded, whoever asked for them. */
const loadedCheckModules = () =>
  Object.keys(createRequire(import.meta.url).cache).flatMap(
    (path) =>
      /\/(?:linked-citation-check|use-citation-check|citation-check-refusal)\.tsx?$/u
        .exec(path)
        ?.at(0)
        ?.slice(1) ?? [],
  );
Object.assign(import.meta.env, { VITE_FEATURE_USAGE: "true" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { decisionOptions } =
  await import("@/features/case-law/queries/decisions");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { MessageResponseImpl } =
  await import("@/components/ai-elements/message-response");
const { ChatAnswerDecisionProvider } = await import("./chat-decision-citation");
const { StreamdownMentionLink } = await import("./streamdown-mention-link");
const { citationCheckCatalog } =
  await import("@/features/case-law/citation-check/citation-check-catalog");
const citingSentences =
  await import("@/features/case-law/citation-check/citing-sentence.logic");
const messages = (await import("@/i18n/langs/en.json")).default;

const ORGANIZATION_ID = "citation-org";
const USER_ID = "citation-member";
const THREAD_ID = "019a0000-0000-7000-8000-000000000302";

const cited = {
  ...dockedChatLegalPayloads.decision,
  id: toSafeId<"caseLawDecision">("019a0000-0000-7000-8000-000000000301"),
  caseNumber: "33 Cdo 957/2026",
  court: "Nejvyšší soud",
  courtAbbreviation: "NS",
  country: "CZE",
  language: "cs",
} satisfies PublicCaseLawDecision;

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

const HOSTED_ENTITLEMENT = {
  entitlement: {
    id: "019a0000-0000-7000-8000-000000000401",
    status: "active",
    seats: 1,
    source: "hosted",
    currentPeriodStart: "2026-01-01T00:00:00.000Z",
    currentPeriodEnd: "2026-02-01T00:00:00.000Z",
    cancelAtPeriodEnd: false,
  },
  policy: {
    id: "019a0000-0000-7000-8000-000000000402",
    key: "example",
    displayName: "Example",
    monthlyUsageUnitsPerSeat: 1,
  },
  remainingUsageUnits: 0,
};

const originalFetch = globalThis.fetch;
const clients: InstanceType<typeof QueryClient>[] = [];
/** Every check requested, as the endpoint would receive it. */
let checks: unknown[] = [];

const answerChecksWith = (answer: unknown, status = 200) => {
  checks = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/usage/entitlement")) {
        return Response.json(HOSTED_ENTITLEMENT);
      }
      if (!request.url.endsWith("/case/citations/check")) {
        return panic(`Unexpected request: ${request.url}`);
      }
      checks.push(await request.json());
      return Response.json(answer, { status });
    },
    { preconnect: originalFetch.preconnect },
  );
};

/** What runs a check, loaded ahead so no test waits for it. */
const loadCheck = async () => {
  citationCheckCatalog.preload("en");
  await import("@/features/case-law/citation-check/i18n/langs/en.json");
  await import("./linked-citation-check");
};
afterEach(() => {
  cleanup();
  mock.restore();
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
  role = "member",
  markdown = `The debtor acknowledged the debt, so the period runs anew ([${cited.caseNumber}](${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${cited.id})). It lasts ten years.`,
  turnStatus = "finished",
  threadAnonymization = {
    status: "plain",
    threadId: toSafeId<"chatThread">(THREAD_ID),
  },
}: {
  feature: "enabled" | "hidden";
  markdown?: string;
  role?: "member" | "owner";
  threadAnonymization?: ChatThreadAnonymization;
  turnStatus?: "running" | "finished";
}) => {
  if (
    feature === "enabled" &&
    turnStatus === "finished" &&
    threadAnonymization.status === "plain"
  ) {
    await loadCheck();
  }
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  clients.push(client);
  client.setQueryData(decisionOptions(cited.id).queryKey, cited);
  client.setQueryData(roleOptions.queryKey, role);
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: ORGANIZATION_ID,
      userId: USER_ID,
    }).queryKey,
    citationCheckSettings(feature),
  );
  const message = {
    id: "answer",
    role: "assistant",
    parts: [{ type: "text", content: markdown }],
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
                    threadAnonymization={threadAnonymization}
                    turnStatus={turnStatus}
                  >
                    <MessageResponseImpl
                      components={LINK_COMPONENTS}
                      {...(turnStatus === "running"
                        ? { isAnimating: true }
                        : { sourceOffsets: true })}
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

// First in the file: a module stays loaded once a test has offered a check.
test("a citation that offers no check loads nothing that runs one", async () => {
  answerChecksWith(SUPPORTED);
  await renderAnswer({ feature: "hidden" });
  await openCard();
  cleanup();
  await renderAnswer({
    feature: "enabled",
    threadAnonymization: { status: "unknown" },
    turnStatus: "running",
  });
  await openCard();
  expect(loadedCheckModules()).toEqual([]);
  cleanup();

  await renderAnswer({ feature: "enabled" });
  expect(loadedCheckModules().toSorted()).toEqual([
    "citation-check-refusal.ts",
    "linked-citation-check.tsx",
    "use-citation-check.ts",
  ]);
});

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

test("an answer's sentences are read only once it offers checks", async () => {
  answerChecksWith(SUPPORTED);
  const link = `[${cited.caseNumber}](${CHAT_RESOURCE_HREF_PREFIX.case_law_decision}${cited.id})`;
  const answer = `The period runs anew (${link}). It lasts ten years, see ${link}.\n\nThe debtor paid in part, see ${link}.`;
  const read = spyOn(citingSentences, "citingSentenceOf");

  // Every step of a stream parses the answer again.
  for (let end = link.length; end < answer.length; end += link.length) {
    await renderAnswer({
      feature: "enabled",
      markdown: answer.slice(0, end),
      turnStatus: "running",
    });
    cleanup();
  }
  expect(read).not.toHaveBeenCalled();
  await renderAnswer({ feature: "hidden", markdown: answer });
  expect(
    document.querySelectorAll("[data-decision-citation]").length,
  ).toBeGreaterThan(0);
  expect(read).not.toHaveBeenCalled();
  cleanup();

  await renderAnswer({ feature: "enabled", markdown: answer });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
});

test("a check runs only when asked for, once, and names its chat", async () => {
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
    cited: { as: "link", decisionId: cited.id, threadId: THREAD_ID },
    claim: `The debtor acknowledged the debt, so the period runs anew (${cited.caseNumber}).`,
  };
  expect(checks).toEqual([request]);

  // The answer outlives the card it was asked from.
  await closeCard();
  await openCard();
  expect(await screen.findByText("Supports")).toBeDefined();
  expect(checks).toEqual([request]);
});

const UNCHECKED_CHATS = [
  { status: "anonymized" },
  { status: "unknown" },
] as const satisfies readonly ChatThreadAnonymization[];

test.each(UNCHECKED_CHATS)(
  "an answer in a chat whose anonymization is $status offers no check",
  async (threadAnonymization) => {
    answerChecksWith(SUPPORTED);
    await renderAnswer({
      feature: "enabled",
      threadAnonymization,
    });
    await openCard();

    expect(checkButton()).toBeNull();
    expect(checks).toEqual([]);
  },
);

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

test.each([
  {
    reason: "the chat used anonymized mode",
    status: 403,
    code: CITATION_CHECK_CHAT_ANONYMIZED_CODE,
    text: "This chat has used anonymization, so citations in its answers cannot be checked.",
  },
  {
    reason: "the chat is gone",
    status: 404,
    code: CHAT_THREAD_NOT_FOUND_ERROR_CODE,
    text: "This chat is no longer available to you, so its citations cannot be checked.",
  },
  {
    reason: "the check is not the reader's to use",
    status: 403,
    code: "forbidden",
    text: "Citation checks are not available to you in this organization.",
  },
])(
  "a check refused because $reason says so once and for all",
  async ({ code, status, text }) => {
    const capture = spyOn(getAnalytics(), "captureError");
    answerChecksWith({ code, message: "Refused" }, status);
    await renderAnswer({ feature: "enabled" });
    await openCard();
    await pressCheck();

    expect(await screen.findByText(text)).toBeDefined();
    expect(
      screen.queryByRole("button", { name: messages.common.retry }),
    ).toBeNull();
    expect(checkButton()).toBeNull();
    expect(checks).toHaveLength(1);
    expect(capture).not.toHaveBeenCalled();
  },
);

test.each([
  {
    reason: "no_entitlement",
    title: "Usage entitlement required",
    text: "AI features need an active usage entitlement for this organization.",
  },
  {
    reason: "entitlement_inactive",
    title: "Usage entitlement is not active",
    text: messages.settings.organization
      .usageLimitDescriptionEntitlementInactive,
  },
  {
    reason: "usage_limit_exceeded",
    title: "AI usage limit reached",
    text: "This action cannot run with the organization's current usage state.",
  },
])(
  "a check refused for usage ($reason) says what the usage limit says elsewhere",
  async ({ reason, text, title }) => {
    const capture = spyOn(getAnalytics(), "captureError");
    answerChecksWith(
      {
        code: "usage_limit_exceeded",
        message: "Refused",
        reason,
        required: 1,
        available: 0,
      },
      402,
    );
    await renderAnswer({ feature: "enabled", role: "owner" });
    await openCard();
    await pressCheck();

    expect(await screen.findByText(title)).toBeDefined();
    expect(screen.getByText(text)).toBeDefined();
    expect(
      await screen.findByRole("button", { name: "Manage hosted usage" }),
    ).toBeDefined();
    expect(
      screen.queryByRole("button", { name: messages.common.retry }),
    ).toBeNull();
    expect(checkButton()).toBeNull();
    expect(checks).toHaveLength(1);
    expect(capture).not.toHaveBeenCalled();
  },
);

test("a member who cannot manage usage is told of the limit without the action", async () => {
  answerChecksWith(
    {
      code: "usage_limit_exceeded",
      message: "Refused",
      reason: "usage_limit_exceeded",
      required: 1,
      available: 0,
    },
    402,
  );
  await renderAnswer({ feature: "enabled" });
  await openCard();
  await pressCheck();

  expect(await screen.findByText("AI usage limit reached")).toBeDefined();
  expect(
    screen.queryByRole("button", { name: "Manage hosted usage" }),
  ).toBeNull();
});

test.each([
  { code: "added_later", status: 403 },
  { code: API_VALIDATION_ERROR_CODE, status: 422 },
])(
  "an unexpected refusal ($status) is final and reported once",
  async ({ code, status }) => {
    const capture = spyOn(getAnalytics(), "captureError");
    answerChecksWith({ code, message: "Refused" }, status);
    await renderAnswer({ feature: "enabled" });
    await openCard();
    await pressCheck();

    expect(
      await screen.findByText("This citation cannot be checked."),
    ).toBeDefined();
    expect(
      screen.queryByRole("button", { name: messages.common.retry }),
    ).toBeNull();
    expect(capture).toHaveBeenCalledTimes(1);
  },
);

test.each([429, 503])(
  "a check that answered %d can be asked again and is reported",
  async (status) => {
    const capture = spyOn(getAnalytics(), "captureError");
    answerChecksWith({ message: "Unavailable" }, status);
    await renderAnswer({ feature: "enabled" });
    await openCard();
    await pressCheck();

    expect(
      await screen.findByText(
        "The citation check did not complete. Try again.",
      ),
    ).toBeDefined();
    expect(capture).toHaveBeenCalledTimes(1);

    const retry = screen.getByRole("button", { name: messages.common.retry });
    await act(async () => retry.click());
    await waitFor(() => expect(checks).toHaveLength(2));
    expect(checks.at(1)).toEqual(checks.at(0));
  },
);
