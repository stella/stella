import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  beforeEach,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const router = await import("@tanstack/react-router");
const { useState } = await import("react");
const { IntlProvider } = await import("use-intl");
const { Button } = await import("@stll/ui/button");
const { stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationSettingsKeys } =
  await import("@/queries/organization-settings-keys.logic");
const { InvoiceRemovalDialogs } =
  await import("@/features/billing/invoice-removal-action");
const { CreditNoteDialog } = await import("./credit-note-dialog");

const WORKSPACE = "019086ce-4321-7000-8000-000000000001";
const INVOICE = "019086ce-4321-7000-8000-000000000002";
const DRAFT = "019086ce-4321-7000-8000-000000000003";

// Midnight in Prague is 23:00 UTC, the device's zone in these tests.
const BEFORE_MIDNIGHT = new Date("2026-01-05T22:59:30.000Z");
const AFTER_MIDNIGHT = new Date("2026-01-05T23:00:10.000Z");

const spyOnToast = () => spyOn(stellaToast, "add").mockReturnValue("failure");
let toast: ReturnType<typeof spyOnToast>;
beforeEach(() => {
  toast = spyOnToast();
});
afterEach(async () => {
  await act(async () => cleanup());
  globalThis.fetch = originalFetch;
  setSystemTime();
  mock.restore();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const CreditNote = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        {messages.billing.invoices.issueCreditNote}
      </Button>
      <CreditNoteDialog
        invoice={{
          id: INVOICE,
          currency: "EUR",
          lines: [
            {
              id: "019086ce-4321-7000-8000-000000000004",
              description: "Advice",
              netAmount: 10_000,
              releasedAt: null,
              creditedById: null,
              unreservedLineNet: null,
            },
            {
              id: "019086ce-4321-7000-8000-000000000005",
              description: "Review",
              netAmount: 1000,
              releasedAt: null,
              creditedById: null,
              unreservedLineNet: 275,
            },
            {
              id: "019086ce-4321-7000-8000-000000000006",
              description: "Hearing",
              netAmount: 20_000,
              releasedAt: null,
              creditedById: null,
              unreservedLineNet: null,
            },
          ],
        }}
        onOpenChange={setOpen}
        open={open}
        workspaceId={WORKSPACE}
      />
    </>
  );
};

const Correction = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        {messages.billing.invoices.removal.correctInvoice}
      </Button>
      <InvoiceRemovalDialogs
        invoice={{
          id: INVOICE,
          invoiceNumber: "2026-1",
          removal: { type: "correct-only" },
          workOnRemoval: { type: "freed" },
        }}
        onClose={() => setOpen(false)}
        open={open ? "correct" : null}
        workspaceId={WORKSPACE}
      />
    </>
  );
};

const FORMS = {
  credit: {
    component: CreditNote,
    dateField: "invoiceDate",
    openLabel: messages.billing.invoices.issueCreditNote,
    sendLabel: messages.billing.invoices.credit.create,
  },
  correction: {
    component: Correction,
    dateField: "creditNoteDate",
    openLabel: messages.billing.invoices.removal.correctInvoice,
    sendLabel: messages.billing.invoices.removal.correctConfirm,
  },
} as const;

type FormName = keyof typeof FORMS;

const FIRST_ANSWERS = {
  lost: () => {
    throw new TypeError("Draft created but response lost");
  },
  refused: () => Response.json({ message: "Draft refused" }, { status: 409 }),
} as const satisfies Record<string, () => Response>;

/** Opens a form whose first request is not confirmed; every later one is. */
const openForm = async (
  name: FormName,
  firstAnswer: () => Response | Promise<Response> = FIRST_ANSWERS.lost,
) => {
  const { component, dateField, openLabel, sendLabel } = FORMS[name];
  const sent: { key: string | null; date: string }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const body = v.parse(v.looseObject({}), await request.json());
      sent.push({
        key: request.headers.get("Idempotency-Key"),
        date: v.parse(v.string(), body[dateField]),
      });
      if (sent.length === 1) {
        return await firstAnswer();
      }
      return Response.json({ id: DRAFT, replacementInvoiceId: DRAFT });
    },
    { preconnect: originalFetch.preconnect },
  );
  setSystemTime(BEFORE_MIDNIGHT);
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  client.setQueryData(roleOptions.queryKey, "owner");
  client.setQueryData(
    organizationSettingsKeys.byCaller({
      organizationId: "organization-1",
      userId: "billing-member",
    }),
    { timeZone: "Europe/Prague" },
  );
  const root = router.createRootRoute({ component: router.Outlet });
  const page = router.createRoute({
    getParentRoute: () => root,
    path: "/",
    component,
  });
  const elsewhere = router.createRoute({
    getParentRoute: () => root,
    path: "/elsewhere",
    component: () => null,
  });
  const invoice = router.createRoute({
    getParentRoute: () => root,
    path: "/workspaces/$workspaceId/invoices/$invoiceId",
    component: () => null,
  });
  const appRouter = router.createRouter({
    routeTree: root.addChildren([page, elsewhere, invoice]),
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
  });
  await appRouter.load();
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en-GB" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              id: "billing-member",
              activeOrganizationId: "organization-1",
              email: "member@example.test",
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <router.RouterProvider router={appRouter} />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  const press = async (label: string) => {
    const button = await screen.findByRole("button", { name: label });
    await act(async () => fireEvent.click(button));
  };
  await press(openLabel);
  const formGone = async () =>
    await waitFor(() =>
      expect(screen.queryAllByRole("button", { name: sendLabel }).length).toBe(
        0,
      ),
    );
  return {
    sent,
    send: async () => await press(sendLabel),
    sendButton: async () =>
      await screen.findByRole("button", { name: sendLabel }),
    reopen: async () => {
      await press(messages.common.cancel);
      await formGone();
      await press(openLabel);
    },
    leavePage: async () => {
      await act(async () => appRouter.history.push("/elsewhere"));
      await formGone();
    },
    returnToPage: async () => {
      await act(async () => appRouter.history.push("/"));
      await press(openLabel);
    },
    leaveOut: async (line: string) => {
      await act(async () =>
        fireEvent.mouseDown(
          screen.getByRole("combobox", { name: new RegExp(line, "u") }),
          { button: 0 },
        ),
      );
      const option = await screen.findByRole("option", {
        name: messages.billing.invoices.credit.none,
      });
      await act(async () => {
        fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
        fireEvent.click(option);
      });
      await waitFor(() =>
        expect(screen.queryAllByRole("option").length).toBe(0),
      );
    },
    path: () => appRouter.state.location.pathname,
  };
};

test("a partly credited line shows the net left and offers only an amount", async () => {
  const { sendButton, sent } = await openForm("credit");
  const labels = messages.billing.invoices.credit;
  expect(screen.getByText(/Net left on this line.*2[.,]75/u)).toBeTruthy();
  const choice = screen.getByRole("combobox", { name: /Review/u });
  expect(choice.textContent).toContain(labels.none);
  await act(async () => fireEvent.mouseDown(choice, { button: 0 }));
  const amount = await screen.findByRole("option", { name: labels.amount });
  expect(screen.queryByRole("option", { name: labels.full })).toBeNull();
  await act(async () => {
    fireEvent.pointerDown(amount, { pointerType: "mouse", button: 0 });
    fireEvent.click(amount);
  });
  const input = await screen.findByRole("textbox", { name: /Review/u });
  await act(async () => fireEvent.change(input, { target: { value: "2.76" } }));
  expect(isDisabledControl(await sendButton())).toBe(true);
  await act(async () => fireEvent.change(input, { target: { value: "2.75" } }));
  expect(isDisabledControl(await sendButton())).toBe(false);
  expect(sent).toHaveLength(0);
});

test.each([
  { name: "credit", retry: "same form" },
  { name: "credit", retry: "reopened form" },
  { name: "correction", retry: "same form" },
  { name: "correction", retry: "reopened form" },
] as const)(
  "an unconfirmed $name keeps its day and key when retried after midnight ($retry)",
  async ({ name, retry }) => {
    const { path, reopen, send, sent } = await openForm(name);
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    setSystemTime(AFTER_MIDNIGHT);
    if (retry === "reopened form") {
      await reopen();
    }
    await send();
    await waitFor(() =>
      expect(path()).toBe(`/workspaces/${WORKSPACE}/invoices/${DRAFT}`),
    );
    expect(sent).toHaveLength(2);
    expect(sent.at(0)?.key).toBeTruthy();
    expect(sent.at(0)?.date).toBe("2026-01-05");
    expect(sent.at(1)).toEqual(sent.at(0));
  },
);

test.each([{ name: "credit" }, { name: "correction" }] as const)(
  "a $name first sent after midnight has the new day",
  async ({ name }) => {
    const { send, sent } = await openForm(name);
    setSystemTime(AFTER_MIDNIGHT);
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(sent.map(({ date }) => date)).toEqual(["2026-01-06"]);
  },
);

test("a different credit note after an unconfirmed one has the current day", async () => {
  const { leaveOut, path, reopen, send, sent } = await openForm("credit");
  await send();
  await waitFor(() => expect(toast).toHaveBeenCalled());
  setSystemTime(AFTER_MIDNIGHT);
  await reopen();
  await leaveOut("Hearing");
  await send();
  await waitFor(() =>
    expect(path()).toBe(`/workspaces/${WORKSPACE}/invoices/${DRAFT}`),
  );
  expect(sent.map(({ date }) => date)).toEqual(["2026-01-05", "2026-01-06"]);
  expect(sent.at(1)?.key).not.toBe(sent.at(0)?.key);
});

test.each([{ name: "credit" }, { name: "correction" }] as const)(
  "a refused $name keeps its day and key when repeated after midnight",
  async ({ name }) => {
    const { path, reopen, send, sent } = await openForm(
      name,
      FIRST_ANSWERS.refused,
    );
    await send();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    setSystemTime(AFTER_MIDNIGHT);
    await reopen();
    await send();
    await waitFor(() =>
      expect(path()).toBe(`/workspaces/${WORKSPACE}/invoices/${DRAFT}`),
    );
    expect(sent.at(0)?.date).toBe("2026-01-05");
    expect(sent.at(1)).toEqual(sent.at(0));
  },
);

// A credit note keeps its dialog open while it is sent, so only its page can be
// left; a correction can be closed as well.
test.each([
  { name: "correction", left: "dialog" },
  { name: "correction", left: "page" },
  { name: "credit", left: "page" },
] as const)(
  "a $name whose $left was left while it was sent is one request, also on the next day",
  async ({ name, left }) => {
    const answer = Promise.withResolvers<Response>();
    const form = await openForm(name, async () => await answer.promise);
    await form.send();
    await waitFor(() => expect(form.sent).toHaveLength(1));

    if (left === "dialog") {
      setSystemTime(AFTER_MIDNIGHT);
      await form.reopen();
    } else {
      await form.leavePage();
      setSystemTime(AFTER_MIDNIGHT);
      await form.returnToPage();
    }
    await form.send();
    expect(form.sent).toHaveLength(1);

    await act(async () => answer.reject(new TypeError("The answer was lost")));
    await waitFor(async () =>
      expect(isDisabledControl(await form.sendButton())).toBe(false),
    );
    await form.send();
    await waitFor(() =>
      expect(form.path()).toBe(`/workspaces/${WORKSPACE}/invoices/${DRAFT}`),
    );
    expect(form.sent).toHaveLength(2);
    expect(form.sent.at(0)?.date).toBe("2026-01-05");
    expect(form.sent.at(1)).toEqual(form.sent.at(0));
  },
);
