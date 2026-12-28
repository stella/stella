import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
} from "@stll/api-contract/signals";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/inbox" });
const { cleanup, render } = await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { inboxSignalOptions } = await import("@/lib/inbox/queries");
const { SignalInspectorView } = await import("./signal-inspector-view");

const ORGANIZATION = "organization-1";
const USER = "member-1";
const SIGNAL = "00000000-0000-4000-8000-000000000301";

afterEach(cleanup);
afterAll(async () => unregisterDomEnvironment());

/** The evidence of a detected deadline, read by a person in `timeZone`. */
const showDeadline = (dueAt: string, timeZone: string) => {
  const client = new QueryClient();
  client.setQueryData(inboxSignalOptions(ORGANIZATION, USER, SIGNAL).queryKey, {
    id: toSafeId<"signal">(SIGNAL),
    workspaceId: null,
    workspaceName: null,
    workspaceColor: null,
    kind: SIGNAL_KIND.DEADLINE_DETECTED,
    origin: SIGNAL_KIND_ORIGIN[SIGNAL_KIND.DEADLINE_DETECTED],
    scoutKey: SCOUT_KEY.DOCUMENT_DEADLINES,
    severity: SIGNAL_SEVERITY.NOTICE,
    confidence: null,
    status: SIGNAL_STATUS.NEW,
    title: "Statement of defence",
    summary: "Statement of defence",
    subject: {
      type: "entity",
      workspaceId: "00000000-0000-4000-8000-000000000302",
      entityId: "00000000-0000-4000-8000-000000000303",
    },
    evidence: {
      kind: SIGNAL_KIND.DEADLINE_DETECTED,
      dueAt,
      label: "Statement of defence",
      quote: "within fifteen days",
      entityId: "00000000-0000-4000-8000-000000000303",
      entityName: "Order.docx",
    },
    suggestions: [],
    assigneeUserId: null,
    assigneeUserName: null,
    assigneeUserImage: null,
    createdByUserId: null,
    dismissReason: null,
    acceptedResult: null,
    snoozedUntil: null,
    resolvedAt: null,
    createdAt: "2027-03-01T12:00:00.000Z",
    updatedAt: "2027-03-01T12:00:00.000Z",
    waitsForComputerUntil: null,
  });
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone={timeZone}>
          <AuthenticatedUserProvider
            user={{
              id: USER,
              activeOrganizationId: ORGANIZATION,
              email: "member@example.test",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: timeZone,
              wordEditShortcut: null,
            }}
          >
            <SignalInspectorView
              onClose={() => undefined}
              onMoveToMain={() => undefined}
              tab={{
                id: SIGNAL,
                label: "Statement of defence",
                payload: { signalId: SIGNAL },
              }}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

test.each([
  ["2027-03-12T00:00:00.000Z", "America/Los_Angeles"],
  ["2027-03-12", "America/Los_Angeles"],
  ["2027-03-12T00:00:00.000Z", "Pacific/Auckland"],
])("a deadline stored as %s is the same day in %s", (dueAt, timeZone) => {
  const ui = showDeadline(dueAt, timeZone);
  expect(ui.getByText("12 March 2027")).toBeDefined();
});
