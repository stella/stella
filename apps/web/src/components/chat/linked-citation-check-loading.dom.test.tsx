import { afterAll, expect, test } from "bun:test";
import { createRequire } from "node:module";

import { CHAT_RESOURCE_HREF_PREFIX } from "@stll/api-contract";
import { toSafeId } from "@stll/api-contract/safe-id";
import {
  registerDomEnvironment,
  unregisterDomEnvironment,
} from "@stll/property-testing/dom-environment";

import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";

import { dockedChatLegalPayloads } from "../../../e2e/helpers/docked-chat-legal-payloads";

// The web runner isolates DOM files. Keep this cold import check separate
// from the interaction tests, which preload the check before rendering.
registerDomEnvironment({ url: "http://localhost:3000/chat" });
afterAll(async () => await unregisterDomEnvironment());
Object.assign(import.meta.env, { VITE_FEATURE_USAGE: "true" });

const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ChatThreadTestRouter } = await import("@/lib/chat-thread-test-router");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { WebReaderPresentationProvider } =
  await import("@/components/legal-reader/web-reader-presentation");
const { decisionOptions } =
  await import("@/features/case-law/queries/decisions");
const { ChatAnswerDecisionProvider } = await import("./chat-decision-citation");
const { StreamdownMentionLink } = await import("./streamdown-mention-link");
const { MessageResponseImpl } =
  await import("@/components/ai-elements/message-response");
const { default: messages } = await import("@/i18n/langs/en.json");

/** Which modules that run a check are loaded, whoever asked for them. */
const loadedCheckModules = () =>
  Object.keys(createRequire(import.meta.url).cache).flatMap(
    (path) =>
      /\/(?:linked-citation-check|use-citation-check|citation-check-refusal)\.tsx?$/u
        .exec(path)
        ?.at(0)
        ?.slice(1) ?? [],
  );

const openCitation = async (
  feature: "hidden" | "enabled",
  turnStatus: "running" | "finished",
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const user = {
    id: "reader",
    activeOrganizationId: "firm",
    email: "reader@example.test",
    name: "Reader",
    image: null,
    preferredName: null,
    timezoneId: "UTC",
    wordEditShortcut: null,
  };
  const decision = dockedChatLegalPayloads.decision;
  const href = CHAT_RESOURCE_HREF_PREFIX.case_law_decision + decision.id;
  const markdown = `The period runs anew ([${decision.caseNumber}](${href})).`;
  client.setQueryData(roleOptions.queryKey, "member");
  client.setQueryData(
    organizationSettingsOptions({
      userId: user.id,
      organizationId: user.activeOrganizationId,
    }).queryKey,
    citationCheckSettings(feature),
  );
  client.setQueryData(decisionOptions(decision.id).queryKey, decision);
  render(
    <ChatThreadTestRouter>
      <AuthenticatedUserProvider user={user}>
        <QueryClientProvider client={client}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <FormattingProvider locale="en" timeZone="UTC">
              <WebReaderPresentationProvider>
                <ChatAnswerDecisionProvider
                  message={{
                    id: "answer",
                    role: "assistant",
                    parts: [{ type: "text", content: markdown }],
                  }}
                  turnStatus={turnStatus}
                  isAwaitingUser={false}
                  threadAnonymization={
                    turnStatus === "running"
                      ? { status: "unknown" }
                      : {
                          status: "plain",
                          threadId: toSafeId<"chatThread">(
                            "019a0000-0000-7000-8000-000000000302",
                          ),
                        }
                  }
                >
                  <MessageResponseImpl
                    components={{
                      a: (props) => (
                        <StreamdownMentionLink {...props} interactive />
                      ),
                    }}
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
        </QueryClientProvider>
      </AuthenticatedUserProvider>
    </ChatThreadTestRouter>,
  );
  const chip = await screen.findByText(decision.caseNumber);
  fireEvent.click(chip);
  await waitFor(() =>
    expect(
      document.querySelector('[data-slot="reference-peek"]') !== null,
    ).toBe(true),
  );
};

test("a citation that offers no check loads nothing that runs one", async () => {
  try {
    await openCitation("hidden", "finished");
    expect(loadedCheckModules()).toEqual([]);
    cleanup();
    await openCitation("enabled", "running");
    expect(loadedCheckModules()).toEqual([]);
    cleanup();
    await openCitation("enabled", "finished");
    await screen.findByRole("button", { name: "Check citation" });
    expect(loadedCheckModules().toSorted()).toEqual([
      "citation-check-refusal.ts",
      "linked-citation-check.tsx",
      "use-citation-check.ts",
    ]);
  } finally {
    cleanup();
  }
});
