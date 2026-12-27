import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  SCOUT_KEY,
  SIGNAL_KIND,
  SIGNAL_KIND_ORIGIN,
  SIGNAL_SEVERITY,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import type { InboxSignal } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/inbox" });
const originalFetch = globalThis.fetch;
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast, ToastProvider } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { inboxKeys } = await import("@/lib/inbox/queries");
const { entityViewKeys } =
  await import("@/lib/workspaces/queries/entity-views");
const { SignalCard } = await import("./signal-card");

const ORGANIZATION = "organization-1";
const USER = "member-1";
const MATTER = "00000000-0000-4000-8000-000000000402";
const ENTITY = "00000000-0000-4000-8000-000000000403";

afterEach(() => {
  globalThis.fetch = originalFetch;
  cleanup();
});
afterAll(async () => unregisterDomEnvironment());

const signal: InboxSignal = {
  id: toSafeId<"signal">("00000000-0000-4000-8000-000000000401"),
  workspaceId: null,
  workspaceName: null,
  workspaceColor: null,
  kind: SIGNAL_KIND.REQUEST_SUBMITTED,
  origin: SIGNAL_KIND_ORIGIN[SIGNAL_KIND.REQUEST_SUBMITTED],
  scoutKey: SCOUT_KEY.MANUAL_REQUEST,
  severity: SIGNAL_SEVERITY.NOTICE,
  confidence: null,
  status: SIGNAL_STATUS.NEW,
  title: "Answer the client",
  summary: "Answer the client",
  subject: { type: "entity", workspaceId: MATTER, entityId: ENTITY },
  evidence: {
    kind: SIGNAL_KIND.REQUEST_SUBMITTED,
    description: "Answer the client",
    attachments: [],
  },
  suggestions: [
    {
      kind: SUGGESTION_KIND.CREATE_TASK,
      workspaceId: MATTER,
      name: "Answer the client",
      dueAt: null,
    },
  ],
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
};

type Answer = () => Response;

const lostReply: Answer = () => {
  throw new TypeError("The reply was lost");
};
const refusal =
  (status: number): Answer =>
  () =>
    Response.json({ message: "Signal moved on" }, { status });
const accepted: Answer = () => Response.json(signal);

type ShowCardOptions = {
  onChanged?: () => Promise<void>;
  shown?: InboxSignal;
};

/** The card with the answers its decisions get, in order. */
const showCard = (
  answers: readonly Answer[],
  { onChanged, shown = signal }: ShowCardOptions = {},
) => {
  const keys: (string | null)[] = [];
  const dismissals: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/dismissals")) {
        dismissals.push(await request.json());
        return Response.json(shown);
      }
      if (!pathname.endsWith("/acceptances")) {
        return await Promise.resolve(Response.json({}));
      }
      const answer = answers.at(keys.length) ?? accepted;
      keys.push(request.headers.get("Idempotency-Key"));
      return await Promise.resolve(answer());
    },
    { preconnect: originalFetch.preconnect },
  );
  const client = new QueryClient();
  client.setQueryData(roleOptions.queryKey, "owner");
  const lists = [
    inboxKeys.all(ORGANIZATION, USER),
    entityViewKeys.all(ORGANIZATION, USER),
  ].map((key) => [...key, "read"]);
  for (const list of lists) {
    client.setQueryData(list, []);
  }
  const card = (
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: USER,
              activeOrganizationId: ORGANIZATION,
              email: "member@example.test",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <SignalCard
              organizationId={ORGANIZATION}
              signal={shown}
              {...(onChanged && { onChanged })}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
  const view = render(card);
  return {
    dismissals,
    keys,
    /** The list drops the card and shows it again. */
    mountAgain: () => {
      view.unmount();
      render(card);
    },
    listsToRead: () =>
      lists.map((list) => client.getQueryState(list)?.isInvalidated),
    accept: async () => {
      const button = await waitFor(() => {
        const found = screen.getByRole("button", {
          name: messages.common.accept,
        });
        expect(isDisabledControl(found)).toBe(false);
        expect(found.getAttribute("aria-disabled")).toBeNull();
        return found;
      });
      fireEvent.click(button);
    },
  };
};

test("a decision repeated after a lost reply is the same request and shows its answer", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  try {
    const card = showCard([lostReply, accepted]);
    await card.accept();
    await waitFor(() => expect(card.keys).toHaveLength(1));
    await waitFor(() => expect(card.listsToRead()).toEqual([true, true]));
    await card.accept();
    await waitFor(() =>
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: messages.inspector.review.decisions.accepted,
          type: "success",
        }),
      ),
    );
    expect(card.keys).toHaveLength(2);
    expect(card.keys.at(0)).toBeTruthy();
    expect(card.keys.at(1)).toBe(card.keys.at(0) ?? null);
  } finally {
    toast.mockRestore();
  }
});

test("a card shown again after a lost reply repeats the same request", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  try {
    const card = showCard([lostReply, accepted]);
    await card.accept();
    await waitFor(() => expect(card.listsToRead()).toEqual([true, true]));
    card.mountAgain();
    await card.accept();
    await waitFor(() => expect(card.keys).toHaveLength(2));
    expect(card.keys.at(0)).toBeTruthy();
    expect(card.keys.at(1)).toBe(card.keys.at(0) ?? null);
  } finally {
    toast.mockRestore();
  }
});

test("a list that cannot be read again leaves the card usable", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
  try {
    const onChanged = mock(
      async () => await Promise.reject(new TypeError("The list is offline")),
    );
    const card = showCard([refusal(409), accepted], { onChanged });
    await card.accept();
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await card.accept();
    await waitFor(() => expect(card.keys).toHaveLength(2));
  } finally {
    toast.mockRestore();
  }
});

test.each([
  {
    code: "signal_due_date_not_applicable",
    guidance:
      "Remove the due date. This action does not create a task or deadline.",
  },
  {
    code: "signal_deadline_date_fixed",
    guidance:
      "Use the suggested deadline date. You can change it in the task after accepting.",
  },
])(
  "the Inbox shows how to correct the date for $code",
  async ({ code, guidance }) => {
    render(<ToastProvider closeLabel={messages.common.close} />);
    try {
      const card = showCard([
        () => Response.json({ code, message: "Invalid date" }, { status: 400 }),
      ]);
      await card.accept();
      await screen.findByText(guidance);
      expect(screen.queryByText("Invalid date")).toBeNull();
    } finally {
      stellaToast.dismiss();
    }
  },
);

test.each([400, 404, 409])(
  "a decision refused with %d reads the lists again",
  async (status) => {
    const toast = spyOn(stellaToast, "add").mockReturnValue("notice");
    try {
      const card = showCard([refusal(status)]);
      await card.accept();
      await waitFor(() => expect(card.listsToRead()).toEqual([true, true]));
    } finally {
      toast.mockRestore();
    }
  },
);

test("a request is dismissed with the reason written for it", async () => {
  const card = showCard([], {
    shown: {
      ...signal,
      suggestions: [{ kind: SUGGESTION_KIND.PROMOTE_TO_WORKSPACE }],
    },
  });
  fireEvent.click(
    await screen.findByRole("button", { name: messages.common.dismiss }),
  );
  const reason = await screen.findByRole("textbox", {
    name: messages.inbox.dismissReason,
  });
  fireEvent.change(reason, { target: { value: "Answered by phone" } });
  // The card's own button and the popover's: the last one sends.
  const send = screen
    .getAllByRole("button", { hidden: true, name: messages.common.dismiss })
    .at(-1);
  expect(send).toBeDefined();
  if (send) {
    fireEvent.click(send);
  }
  await waitFor(() =>
    expect(card.dismissals).toEqual([{ reason: "Answered by phone" }]),
  );
});
