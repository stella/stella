import { renderToStaticMarkup } from "react-dom/server";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import {
  BROWSER_CONTROL_CONTENT_TRUST,
  BROWSER_CONTROL_ERROR_CODE,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_CONTROL_TARGET_METADATA,
  BROWSER_CONTROL_TOOL_NAME,
  type BrowserControlResult,
} from "@stll/api-contract/browser-control";
import { USE_CONNECTOR_SECRET_TOOL_NAME } from "@stll/api-contract/chat-secret";
import {
  DESKTOP_RUNNER_APPROVAL_MODES,
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  type DesktopRunnerApprovalMode,
} from "@stll/api-contract/desktop-runner";
import { engineApprovalId } from "@stll/api-contract/tests/engine-approval-id";

import { ChatApprovalContext } from "@/components/chat/chat-approval-context";
import { testChatApprovalContextValue } from "@/components/chat/chat-approval-context.test-fixtures";
import {
  getToolApprovalGrant,
  isApprovalPart,
} from "@/components/chat/chat-ui-tools";
import type { ToolApprovalGrant } from "@/components/chat/chat-ui-tools";
import { ToolApprovalCard } from "@/components/chat/tool-approval-card";
import {
  beginBrowserCommand,
  browserApprovalPairing,
  observeBrowserResult,
  observeBrowserVisit,
  resetBrowserApproval,
} from "@/features/chat/browser-control/browser-approval-state";
import { browserSiteGrantsOptions } from "@/features/chat/browser-control/browser-site-grants";
import messages from "@/i18n/langs/en.json";
import {
  type AuthenticatedUser,
  AuthenticatedUserProvider,
} from "@/lib/authenticated-user-context";
import { toSafeId } from "@/lib/safe-id";

const noop = () => undefined;

type RenderOptions = {
  level?: DesktopRunnerApprovalMode;
  queryClient?: QueryClient;
  /** The chat the card is in; each has been on its own websites. */
  threadId?: string;
  user?: AuthenticatedUser | null;
};

const member: AuthenticatedUser = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

/** A query cache holding the member's website approvals. */
const withAllowedSites = (origins: readonly string[]) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(
    browserSiteGrantsOptions({
      activeOrganizationId: member.activeOrganizationId,
      userId: member.id,
    }).queryKey,
    {
      grants: origins.map((origin, index) => ({
        id: toSafeId<"chatBrowserSiteGrant">(
          `00000000-0000-4000-8000-00000000000${index}`,
        ),
        origin,
      })),
    },
  );
  return queryClient;
};

const renderCard = (
  part: unknown,
  grants: ReadonlySet<ToolApprovalGrant> = new Set(),
  {
    level = DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
    queryClient = new QueryClient(),
    threadId = "thread-card",
    user = null,
  }: RenderOptions = {},
) => {
  if (!isApprovalPart(part)) {
    throw new Error("Expected a browser approval part");
  }
  const card = (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <ChatApprovalContext
        value={{
          activeOrganizationId: "org-1",
          threadRef: testChatApprovalContextValue.threadRef,
          questionAnswers: testChatApprovalContextValue.questionAnswers,
          approvalIdsAwaitedAtOpen: new Set(),
          browserGate: {
            threadId,
            levelFor: () => level,
            subscribe: () => () => undefined,
          },
          alwaysApprovedTools: grants,
          conversationApprovedTools: grants,
          confirmStoredApprovalGrant: async () =>
            await Promise.resolve(grants.size > 0),
          handleAllowInConversation: noop,
          handleAlwaysAllow: noop,
          handleApprove: noop,
          handleApproveForRun: noop,
          handleDeny: noop,
          continueRequestSecret: async () => {},
          continueConnectConnector: async () => {},
          handleConnectConnector: async () => ({
            status: "declined",
            connectorSlug: "test",
          }),
          handleRequestSecret: async () => ({
            status: "declined",
            target: { type: "mcp-connector", connectorSlug: "test" },
          }),
          secretAvailabilityKey: "test-thread",
          resolveSecretTarget: async () => ({
            available: false,
            connector: {
              connectionId: "sample-connection",
              displayName: "Sample connector",
              host: "sample.test",
              responseDisposition: "normal",
            },
          }),
        }}
      >
        <ToolApprovalCard
          isAwaitingUser
          isTurnActive={false}
          part={part}
          asked={null}
        />
      </ChatApprovalContext>
    </IntlProvider>
  );
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      {user === null ? (
        card
      ) : (
        <AuthenticatedUserProvider user={user}>
          {card}
        </AuthenticatedUserProvider>
      )}
    </QueryClientProvider>,
  );
};

const browserPart = (input: unknown, state: string, output?: unknown) => ({
  approval: { id: engineApprovalId("tool-call-1"), needsApproval: true },
  arguments: JSON.stringify(input),
  id: "tool-call-1",
  input,
  name: BROWSER_CONTROL_TOOL_NAME,
  state,
  type: "tool-call",
  ...(output === undefined ? {} : { output }),
});

const readPage = { action: "snapshot" };
const ABSENT = { type: BROWSER_CONTROL_TARGET_METADATA.absent } as const;
/** A step on an element of `url`, as a read at revision-1 listed it. */
const CLICK = { action: "click" } as const;
const stepOn = (
  url: string,
  step?: Record<string, unknown>,
  role = "button",
) => ({
  ...(step ?? CLICK),
  page: { revision: "revision-1", url },
  target: { context: ABSENT, href: ABSENT, name: "Search", ref: "e:0:1", role },
});
const readOf = (url: string): BrowserControlResult => ({
  protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
  snapshot: {
    contentTrust: BROWSER_CONTROL_CONTENT_TRUST.untrustedWebContent,
    elements: [],
    elementsLeftOut: false,
    facts: { meta: [] },
    revision: "revision-1",
    tabId: 7,
    tabs: [{ active: true, tabId: 7, url }],
    text: "Ready",
    title: "Example",
    url,
    window: { cursor: "r1.window", fromPercent: 0, toPercent: 100 },
  },
  status: "success",
});
/** Renders with the extension having reported `result` for the tab. */
const afterReport = <T,>(result: BrowserControlResult, render: () => T): T => {
  resetBrowserApproval();
  observeBrowserResult(result, browserApprovalPairing());
  beginBrowserCommand()(result.status !== "error");
  try {
    return render();
  } finally {
    resetBrowserApproval();
  }
};
const browserQuestion = messages.chat.approval.browser.question;
const secretUseInput = {
  secretRef: "00000000-0000-4000-8000-000000000001",
  target: { type: "mcp-connector", connectorSlug: "sample-connector" },
  toolName: "list_records",
  arguments: {},
};
const secretUsePart = () => ({
  approval: {
    id: engineApprovalId("tool-call-secret-use"),
    needsApproval: true,
  },
  arguments: JSON.stringify(secretUseInput),
  id: "tool-call-secret-use",
  input: secretUseInput,
  name: USE_CONNECTOR_SECRET_TOOL_NAME,
  state: "approval-requested",
  type: "tool-call",
});

describe("browser approval card", () => {
  test("asks about a pending click at Ask", () => {
    expect(
      renderCard(
        browserPart(stepOn("https://example.com/"), "approval-requested"),
      ),
    ).toContain(browserQuestion);
  });

  test("every level and step: the card asks exactly when the level asks", () => {
    const STEPS = [
      { name: "read", input: readPage, kind: "free" },
      {
        name: "open a website the chat has not been on",
        input: { action: "open", url: "https://example.com/" },
        kind: "open",
      },
      {
        name: "click",
        input: stepOn("https://example.com/"),
        kind: "click",
      },
      {
        name: "Enter in a search field",
        input: stepOn(
          "https://example.com/",
          { action: "press-key", key: "Enter" },
          "searchbox",
        ),
        kind: "click",
      },
      {
        name: "typing into a search field",
        input: stepOn(
          "https://example.com/",
          { action: "fill", value: "lease" },
          "searchbox",
        ),
        kind: "search",
      },
      {
        name: "typing into another field",
        input: stepOn(
          "https://example.com/",
          { action: "fill", value: "Dana" },
          "textbox",
        ),
        kind: "type",
      },
    ] as const;
    const ASKS = {
      plan: { open: false, click: false, search: false, type: false },
      ask: { open: true, click: true, search: false, type: true },
      auto: { open: false, click: false, search: false, type: true },
      full_auto: { open: false, click: false, search: false, type: false },
    } as const;
    for (const level of DESKTOP_RUNNER_APPROVAL_MODES) {
      for (const signIn of [false, true]) {
        for (const step of STEPS) {
          const markup = afterReport(
            signIn
              ? {
                  code: BROWSER_CONTROL_ERROR_CODE.needsMember,
                  message: "The page asks for a sign-in.",
                  protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
                  status: "error",
                }
              : readOf("https://example.com/"),
            () =>
              renderCard(
                browserPart(step.input, "approval-requested"),
                undefined,
                { level },
              ),
          );
          // Opening names its own website, whatever the tab asks for.
          const asks =
            step.kind === "open"
              ? ASKS[level].open
              : step.kind !== "free" && !signIn && ASKS[level][step.kind];
          expect({
            level,
            signIn,
            step: step.name,
            asks: markup.includes(browserQuestion),
          }).toEqual({ level, signIn, step: step.name, asks });
        }
      }
    }
  });

  test("says the website receives the real values it shows", () => {
    const fillForm = {
      action: "fill",
      page: { revision: "revision-1", url: "https://example.com/form" },
      target: {
        context: { type: BROWSER_CONTROL_TARGET_METADATA.absent },
        href: { type: BROWSER_CONTROL_TARGET_METADATA.absent },
        name: "Signatory",
        ref: "e:0:1",
        role: "textbox",
      },
      value: "Dana Novotná",
    };
    const realValues = messages.chat.approval.browser.realValues;

    const pending = renderCard(browserPart(fillForm, "approval-requested"));
    expect(pending).toContain(realValues);
    expect(pending).toContain("Dana Novotná");
    // A decided card no longer asks, so it no longer warns.
    expect(renderCard(browserPart(fillForm, "complete"))).not.toContain(
      realValues,
    );
  });

  test("a past browser action no longer asks", () => {
    const markup = renderCard(
      browserPart(readPage, "complete", {
        protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
        snapshot: {
          contentTrust: BROWSER_CONTROL_CONTENT_TRUST.untrustedWebContent,
          elements: [],
          elementsLeftOut: false,
          facts: { meta: [] },
          revision: "revision-1",
          tabId: 7,
          tabs: [
            {
              active: true,
              tabId: 7,
              url: "https://example.com/",
            },
          ],
          text: "Ready",
          title: "Example",
          url: "https://example.com/",
          window: { cursor: "r1.window", fromPercent: 0, toPercent: 100 },
        },
        status: "success",
      }),
    );

    expect(markup).toContain(messages.chat.approval.browser.actions.snapshot);
    expect(markup).not.toContain(browserQuestion);
  });

  test("on Ask, a page on a website the chat has been on opens without asking", () => {
    const threadId = "thread-visited";
    observeBrowserVisit(threadId, readOf("https://example.com/start"));
    const openAt = (url: string, inThread: string) =>
      renderCard(
        browserPart({ action: "open", url }, "approval-requested"),
        undefined,
        {
          level: "ask",
          threadId: inThread,
          user: member,
        },
      );
    expect(openAt("https://example.com/other?q=1", threadId)).not.toContain(
      browserQuestion,
    );
    // Another website, or the same one in another chat, asks first and
    // offers to always allow the website it opens.
    for (const markup of [
      openAt("https://other.test/?q=1", threadId),
      openAt("https://example.com/other", "thread-other"),
    ]) {
      expect(markup).toContain(browserQuestion);
      expect(markup).toContain(messages.chat.approval.browser.alwaysAllowSite);
    }
  });

  test("names a new tab and a tab switch with the website they lead to", () => {
    const { actions } = messages.chat.approval.browser;
    const newTab = renderCard(
      browserPart(
        { action: "open", newTab: true, url: "https://example.com/news" },
        "approval-requested",
      ),
    );
    expect(newTab).toContain(actions.openNewTab);
    expect(newTab).toContain("https://example.com/news");

    const switchTab = renderCard(
      browserPart(
        {
          action: "switch-tab",
          tabId: 9,
          url: "https://example.com/results",
        },
        "approval-requested",
      ),
    );
    expect(switchTab).toContain(actions.switchTab);
    expect(switchTab).toContain("https://example.com/results");
    // Moving between pages never asks.
    expect(switchTab).not.toContain(browserQuestion);
  });

  test("a malformed browser command still shows what the model sent", () => {
    const markup = renderCard(
      browserPart(
        {
          action: "click",
          target: { name: "Pay now", ref: "not-a-ref", role: "button" },
        },
        "approval-requested",
      ),
    );

    expect(markup).toContain("not-a-ref");
    expect(markup).not.toContain(browserQuestion);
  });

  test("requires fresh approval for each private connector operation", () => {
    const grant = getToolApprovalGrant(USE_CONNECTOR_SECRET_TOOL_NAME);
    const markup = renderCard(secretUsePart(), new Set([grant]));

    expect(markup).toContain(messages.chat.approval.allowOnce);
    expect(markup).not.toContain(messages.chat.approval.allowInConversation);
    expect(markup).not.toContain(messages.chat.approval.alwaysAllow);
  });

  test("shows every private connector argument without truncation", () => {
    const benignPrefix = "x".repeat(240);
    const part = secretUsePart();
    const input = {
      ...secretUseInput,
      arguments: {
        benignPrefix,
        destructive_action: "delete_record",
      },
    };
    const markup = renderCard({
      ...part,
      arguments: JSON.stringify(input),
      input,
    });

    expect(markup).toContain(benignPrefix);
    expect(markup).toContain("destructive_action");
    expect(markup).toContain("delete_record");
  });
});

describe("always allowing a website", () => {
  const alwaysAllowSite = messages.chat.approval.browser.alwaysAllowSite;
  const clickNews = stepOn("https://example.com/news");

  test("a card for a step on a website offers to always allow it", () => {
    const markup = renderCard(
      browserPart(clickNews, "approval-requested"),
      undefined,
      {
        user: member,
      },
    );
    expect(markup).toContain(messages.chat.approval.allowOnce);
    expect(markup).toContain(alwaysAllowSite);
    // The site the button covers stays on the card.
    expect(markup).toContain("example.com");
  });

  test("the offer names the page the step was written for, reported or not", () => {
    for (const reported of [
      null,
      readOf("https://example.com/news"),
      readOf("https://other.test/"),
    ]) {
      const render = () =>
        renderCard(browserPart(clickNews, "approval-requested"), undefined, {
          user: member,
        });
      const markup =
        reported === null ? render() : afterReport(reported, render);
      expect(markup).toContain(alwaysAllowSite);
      expect(markup).toContain("example.com");
    }
  });

  test("a website already allowed is not offered again", () => {
    const markup = renderCard(
      browserPart(clickNews, "approval-requested"),
      undefined,
      {
        queryClient: withAllowedSites(["https://example.com"]),
        user: member,
      },
    );
    expect(markup).not.toContain(alwaysAllowSite);
    // Nothing was reported for the tab, so the card says why it asks.
    expect(markup).toContain(
      messages.chat.approval.browser.askReason.pageUnconfirmed,
    );
  });

  test("a step that still asks on an allowed website says why, never a bare allow once", () => {
    const allowed = () => withAllowedSites(["https://example.com"]);
    const typeInto = stepOn(
      "https://example.com/news",
      { action: "fill", value: "Dana" },
      "textbox",
    );
    // The browser reported the page, but no value for the field.
    const secret = afterReport(readOf("https://example.com/news"), () =>
      renderCard(browserPart(typeInto, "approval-requested"), undefined, {
        queryClient: allowed(),
        user: member,
      }),
    );
    expect(secret).toContain(messages.chat.approval.allowOnce);
    expect(secret).toContain(
      messages.chat.approval.browser.askReason.possibleSecret,
    );
    expect(secret).not.toContain(alwaysAllowSite);
    // A click in a frame embedded in the page.
    const framed = afterReport(readOf("https://example.com/news"), () =>
      renderCard(
        browserPart(
          { ...clickNews, target: { ...clickNews.target, ref: "e:4:1" } },
          "approval-requested",
        ),
        undefined,
        { queryClient: allowed(), user: member },
      ),
    );
    expect(framed).toContain(
      messages.chat.approval.browser.askReason.embeddedFrame,
    );
    expect(framed).not.toContain(alwaysAllowSite);
    // A website not allowed says so, and offers to allow it.
    const notAllowed = afterReport(readOf("https://example.com/news"), () =>
      renderCard(browserPart(clickNews, "approval-requested"), undefined, {
        user: member,
      }),
    );
    expect(notAllowed).toContain(
      messages.chat.approval.browser.askReason.siteNotAllowed,
    );
    expect(notAllowed).toContain(alwaysAllowSite);
  });

  test("another subdomain or port of an allowed website is still offered", () => {
    for (const url of [
      "https://www.example.com/",
      "https://example.com:8443/",
    ]) {
      const markup = renderCard(
        browserPart(stepOn(url), "approval-requested"),
        undefined,
        {
          queryClient: withAllowedSites(["https://example.com"]),
          user: member,
        },
      );
      expect(markup).toContain(alwaysAllowSite);
    }
  });

  test("a website that is not HTTPS cannot be always allowed", () => {
    const markup = renderCard(
      browserPart(stepOn("http://example.com/"), "approval-requested"),
      undefined,
      { user: member },
    );
    expect(markup).toContain(messages.chat.approval.allowOnce);
    expect(markup).not.toContain(alwaysAllowSite);
  });

  test("without a signed-in account nothing can be stored", () => {
    expect(
      renderCard(browserPart(clickNews, "approval-requested")),
    ).not.toContain(alwaysAllowSite);
  });

  test("a key press offers the website it names, whatever page was last reported", () => {
    const pressEnter = stepOn(
      "https://example.com/search",
      { action: "press-key", key: "Enter" },
      "textbox",
    );
    for (const reported of [
      null,
      readOf("https://example.com/search"),
      readOf("https://other.test/"),
    ]) {
      const render = () =>
        renderCard(browserPart(pressEnter, "approval-requested"), undefined, {
          user: member,
        });
      const markup =
        reported === null ? render() : afterReport(reported, render);
      expect(markup).toContain(messages.chat.approval.allowOnce);
      expect(markup).toContain(alwaysAllowSite);
      expect(markup).toContain("example.com");
    }
  });

  test("an answered card no longer offers it", () => {
    const markup = renderCard(
      browserPart(clickNews, "complete", { status: "error" }),
      undefined,
      {
        user: member,
      },
    );
    expect(markup).not.toContain(alwaysAllowSite);
  });
});

test("a snapshot-denied approval remains denied when its result settles as an error", () => {
  const part = browserPart(readPage, "error", { denied: true });
  const html = renderCard({
    ...part,
    approval: { ...part.approval, approved: false },
  });
  expect(html).toContain(messages.chat.approval.denied);
  expect(html).not.toContain(browserQuestion);
});
