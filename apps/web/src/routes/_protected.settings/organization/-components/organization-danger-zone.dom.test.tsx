import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { PAGE_MEMBER_CHANGED_CODE } from "@stll/api-contract/page-member";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import { findPageNotice } from "@/__fixtures__/page-notice";
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/general",
});
const originalFetch = globalThis.fetch;
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { focusManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { createMemoryHistory, createRootRoute, createRouter, RouterProvider } =
  await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { PageNoticeSlot } = await import("@/features/session/page-notice-slot");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { endPageHeldNotice, showPageHeldNotice } =
  await import("@/lib/errors/page-held");
const { OrganizationDangerZone } = await import("./organization-danger-zone");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { organizationAuditExportLatestOptions } =
  await import("@/lib/organization/audit-export-queries");

const user = {
  id: "owner-fixture",
  activeOrganizationId: "organization-fixture",
  email: "owner@example.test",
  name: "Owner",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

type AuditArchive = Awaited<
  ReturnType<
    NonNullable<
      ReturnType<typeof organizationAuditExportLatestOptions>["queryFn"]
    >
  >
>;

const CURRENT_ARCHIVE = {
  id: "11111111-1111-4111-8111-111111111111",
  status: "ready",
  expiresAt: "2099-01-01T00:00:00.000Z",
  coversCurrentTrail: true,
  downloaded: true,
} as const satisfies AuditArchive;

afterEach(() => {
  stellaToast.dismiss();
  cleanup();
  endPageHeldNotice();
  globalThis.fetch = originalFetch;
  focusManager.setFocused(undefined);
});

/** Serve the latest archive read; every other request is unexpected. */
const serveLatestArchive = (response: () => Response) => {
  const reads: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      reads.push(`${request.method} ${path}`);
      return response();
    },
  );
  return reads;
};

/** The owner returns to the tab after working elsewhere. */
const returnToPage = () => {
  focusManager.setFocused(false);
  focusManager.setFocused(true);
};
afterAll(async () => {
  await unregisterDomEnvironment();
});

const mount = (
  isOwner = true,
  afterSuccess?: () => Promise<void>,
  auditArchive: AuditArchive | "unread" = CURRENT_ARCHIVE,
) => {
  let completed = 0;
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  if (auditArchive !== "unread") {
    client.setQueryData(
      organizationAuditExportLatestOptions("organization-fixture", user.id)
        .queryKey,
      auditArchive,
    );
  }
  const rootRoute = createRootRoute({
    component: () => (
      <OrganizationDangerZone
        organizationId="organization-fixture"
        organizationName="Novak Legal"
        isOwner={isOwner}
        onSuccess={async () => {
          completed += 1;
          await afterSuccess?.();
        }}
      />
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({
      initialEntries: ["/settings/organization/general"],
    }),
  });
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <ToastProvider closeLabel="Close notification">
              <PageNoticeSlot />
              <PendingTextIntlScope formattingLocale="en">
                <RouterProvider router={router} />
              </PendingTextIntlScope>
            </ToastProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return () => completed;
};

const refuse = (code: string, message: string) => {
  const requests: { path: string; body: unknown }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const text = await request.text();
      requests.push({
        path: new URL(request.url).pathname,
        body: text === "" ? null : JSON.parse(text),
      });
      return Response.json(
        { code, message },
        { status: 400, statusText: "Bad Request" },
      );
    },
  );
  return requests;
};

test.each([
  [
    "YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER",
    messages.admin.leaveRefusedOnlyOwner,
  ],
  ["matter_steward_handover_required", messages.admin.leaveRefusedLastAssigned],
  [PAGE_MEMBER_CHANGED_CODE, messages.session.otherOrganization.title],
  ["time_period_locked", messages.admin.leaveRefusedLockedMonth],
  ["member_removal_busy", messages.errors.actionAdmission.concurrencyBusy],
])(
  "leave refusal %s explains the next step and keeps membership",
  async (code, explanation) => {
    const requests = refuse(code, "Refused");
    const completed = mount();
    fireEvent.click(
      await screen.findByRole("button", {
        name: messages.admin.leaveOrganization,
      }),
    );
    expect(requests).toHaveLength(0);
    const leaveDialog = await screen.findByRole("alertdialog");
    const confirmLeave = within(leaveDialog).getByRole("button", {
      name: messages.admin.leaveOrganization,
    });
    expect(confirmLeave.getAttribute("aria-disabled")).toBe("true");
    fireEvent.change(within(leaveDialog).getByRole("textbox"), {
      target: { value: "Novak Legal" },
    });
    fireEvent.click(confirmLeave);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(explanation),
    );
    expect(requests).toEqual([{ path: "/v1/organizations/leave", body: null }]);
    expect(completed()).toBe(0);
  },
);

type LeaveAnswer = "lost" | "no longer a member";

/** Leaving answers unhelpfully; the readback serves the membership list. */
const answerLeave = (
  answer: LeaveAnswer,
  memberships: readonly string[] | "fails",
) => {
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname, search } = new URL(request.url);
      requests.push(`${request.method} ${pathname}${search}`);
      if (pathname === "/v1/organizations/leave") {
        if (answer === "lost") {
          throw new TypeError("Failed to fetch");
        }
        return Response.json(
          { code: "not_found", message: "No longer a member" },
          { status: 404, statusText: "Not Found" },
        );
      }
      if (memberships === "fails") {
        return Response.json(
          { message: "Unavailable" },
          { status: 503, statusText: "Service Unavailable" },
        );
      }
      return Response.json(
        pathname === "/api/auth/organization/list"
          ? memberships.map((id) => ({ id, name: id, slug: id }))
          : null,
      );
    },
  );
  return requests;
};

const confirmLeaving = async () => {
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.admin.leaveOrganization,
    }),
  );
  const dialog = await screen.findByRole("alertdialog");
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Novak Legal" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: messages.admin.leaveOrganization,
    }),
  );
};

const toastTitles = () =>
  [...document.querySelectorAll('[data-slot="toast-title"]')].map(
    (node) => node.textContent,
  );

test.each([
  { answer: "lost" as const },
  { answer: "no longer a member" as const },
])(
  "an answer $answer completes the departure once the membership is gone",
  async ({ answer }) => {
    const requests = answerLeave(answer, ["other-organization"]);
    const completed = mount();
    await confirmLeaving();
    await waitFor(() => expect(completed()).toBe(1));
    expect(toastTitles()).toContain(messages.admin.organizationLeft);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(requests).toEqual([
      "POST /v1/organizations/leave",
      "GET /api/auth/get-session?disableCookieCache=true",
      "GET /api/auth/organization/list",
    ]);
  },
);

test.each([
  { answer: "lost" as const, memberships: ["organization-fixture"] },
  { answer: "lost" as const, memberships: "fails" as const },
  {
    answer: "no longer a member" as const,
    memberships: ["organization-fixture"],
  },
  { answer: "no longer a member" as const, memberships: "fails" as const },
])(
  "an answer $answer stays an error while the membership read says $memberships",
  async ({ answer, memberships }) => {
    answerLeave(answer, memberships);
    const completed = mount();
    await confirmLeaving();
    const alert = await screen.findByRole("alert");
    if (answer === "lost") {
      expect(screen.getByRole("alertdialog").contains(alert)).toBe(true);
    } else {
      // A refusal ends the question, and the section says why.
      expect(alert.textContent).toContain(messages.errors.actionFailed);
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog") === null).toBe(true),
      );
    }
    expect(toastTitles()).toEqual([]);
    expect(completed()).toBe(0);
  },
);

test("a held page leaves the refusal to its notice", async () => {
  const requests = refuse(PAGE_MEMBER_CHANGED_CODE, "Refused");
  const completed = mount();
  await screen.findByRole("button", {
    name: messages.admin.leaveOrganization,
  });
  showPageHeldNotice({
    reason: "save-refused",
    organizationName: "Novak Legal",
    switchBack: null,
    continueInOther: null,
  });
  await confirmLeaving();
  await waitFor(() => {
    expect(requests).toHaveLength(1);
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
  });
  expect(toastTitles()).toEqual([]);
  await findPageNotice(screen, messages.session.otherOrganization.title);
  expect(
    screen.getAllByText(messages.session.otherOrganization.title),
  ).toHaveLength(1);
  expect(completed()).toBe(0);
});

test("renewing-subscription deletion stays open and offers plan and usage recovery", async () => {
  const explanation =
    "Cancel your renewing subscription before deleting the organization.";
  const requests = refuse("organization_subscription_renews", explanation);
  const completed = mount();
  fireEvent.click(
    await screen.findByRole("button", {
      name: messages.admin.deleteOrganization,
    }),
  );
  const dialog = await screen.findByRole("alertdialog");
  const confirm = within(dialog).getByRole("button", {
    name: messages.admin.deleteOrganization,
  });
  expect(confirm.getAttribute("aria-disabled")).toBe("true");
  expect(requests).toHaveLength(0);
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Novak Legal" },
  });
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(within(dialog).getByRole("alert").textContent).toContain(
      messages.admin.deleteRefusedSubscription,
    ),
  );
  expect(
    within(dialog)
      .getByRole("link", { name: messages.admin.planAndUsage })
      .getAttribute("href"),
  ).toBe("/settings/organization/usage");
  expect(requests).toEqual([
    {
      path: "/api/auth/organization/delete",
      body: { organizationId: "organization-fixture" },
    },
  ]);
  expect(screen.getByRole("alertdialog")).toBeDefined();
  expect(completed()).toBe(0);
});

test("administrators can leave but cannot open organization deletion", async () => {
  const reads = serveLatestArchive(() =>
    Response.json({ latest: CURRENT_ARCHIVE }),
  );
  mount(false, undefined, "unread");
  expect(
    await screen.findByRole("button", {
      name: messages.admin.leaveOrganization,
    }),
  ).toBeDefined();
  expect(
    screen.queryByRole("button", { name: messages.admin.deleteOrganization }),
  ).toBeNull();
  expect(
    screen.queryByText(messages.settings.organization.activityLog),
  ).toBeNull();
  expect(reads).toEqual([]);
});

test("successful leave remains completed when destination refresh fails", async () => {
  let requests = 0;
  globalThis.fetch = Object.assign(async () => {
    requests += 1;
    return Response.json({});
  });
  const completed = mount(true, async () => {
    throw new Error("Destination refresh failed");
  });
  const leave = await screen.findByRole("button", {
    name: messages.admin.leaveOrganization,
  });
  fireEvent.click(leave);
  expect(requests).toBe(0);
  const leaveDialog = await screen.findByRole("alertdialog");
  const confirmLeave = within(leaveDialog).getByRole("button", {
    name: messages.admin.leaveOrganization,
  });
  expect(confirmLeave.getAttribute("aria-disabled")).toBe("true");
  fireEvent.change(within(leaveDialog).getByRole("textbox"), {
    target: { value: "Novak Legal" },
  });
  fireEvent.click(confirmLeave);
  await waitFor(() =>
    expect(
      [...document.querySelectorAll('[data-slot="toast-title"]')].map(
        (node) => node.textContent,
      ),
    ).toContain(messages.admin.organizationLeft),
  );
  expect(completed()).toBe(1);
  expect(leave.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(leave);
  expect(requests).toBe(1);
});

const deleteButton = () =>
  screen.getByRole("button", { name: messages.admin.deleteOrganization });

/** The delete action once the section has rendered under the router. */
const findDeleteButton = async () =>
  await screen.findByRole("button", {
    name: messages.admin.deleteOrganization,
  });

/** Opens the deletion confirmation and returns its dialog. */
const openDeletion = async () => {
  fireEvent.click(await findDeleteButton());
  return await screen.findByRole("alertdialog");
};

test("deletion stays open without an archive, and the owner can still request one", async () => {
  const requests: { method: string; path: string }[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push({
        method: request.method,
        path: new URL(request.url).pathname,
      });
      return Response.json({ id: CURRENT_ARCHIVE.id, status: "requested" });
    },
  );
  mount(true, undefined, null);
  expect(isDisabledControl(await findDeleteButton())).toBe(false);

  fireEvent.click(
    screen.getByRole("button", { name: messages.admin.auditArchiveRequest }),
  );

  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      messages.admin.auditArchiveWorking,
    ),
  );
  expect(requests).toContainEqual({
    method: "POST",
    path: "/v1/organizations/audit-export",
  });
  expect(isDisabledControl(deleteButton())).toBe(false);
});

test("the confirmation recommends the archive only while none is current", async () => {
  mount();
  expect(
    within(await openDeletion()).queryByText(
      messages.admin.deleteWithoutAuditArchive,
    ),
  ).toBeNull();
  cleanup();

  mount(true, undefined, null);
  expect(
    within(await openDeletion()).getByText(
      messages.admin.deleteWithoutAuditArchive,
    ),
  ).toBeDefined();
});

test("an outdated archive offers a new export and the confirmation recommends it", async () => {
  mount(true, undefined, { ...CURRENT_ARCHIVE, coversCurrentTrail: false });
  expect((await screen.findByRole("status")).textContent).toBe(
    messages.admin.auditArchiveOutdated,
  );
  expect(
    screen.getByRole("button", { name: messages.admin.auditArchiveRequestNew }),
  ).toBeDefined();
  expect(isDisabledControl(deleteButton())).toBe(false);
  expect(
    within(await openDeletion()).getByText(
      messages.admin.deleteWithoutAuditArchive,
    ),
  ).toBeDefined();
});

test("an archive the owner has not downloaded is recommended, not required", async () => {
  const requests: { path: string; body: unknown }[] = [];
  const completed = mount(true, undefined, {
    ...CURRENT_ARCHIVE,
    downloaded: false,
  });
  expect((await screen.findByRole("status")).textContent).toBe(
    messages.admin.auditArchiveDownloadFirst,
  );
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push({
        path: new URL(request.url).pathname,
        body: await request.json(),
      });
      return Response.json({ id: "organization-fixture" });
    },
  );
  const dialog = await openDeletion();
  expect(
    within(dialog).getByText(messages.admin.deleteWithoutAuditArchive),
  ).toBeDefined();
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Novak Legal" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: messages.admin.deleteOrganization,
    }),
  );

  await waitFor(() => expect(completed()).toBe(1));
  expect(requests).toEqual([
    {
      path: "/api/auth/organization/delete",
      body: { organizationId: "organization-fixture" },
    },
  ]);
});

test("returning to the page rereads a failed archive another session replaced", async () => {
  const reads = serveLatestArchive(() =>
    Response.json({ latest: CURRENT_ARCHIVE }),
  );
  mount(true, undefined, { id: CURRENT_ARCHIVE.id, status: "failed" });
  await findDeleteButton();

  returnToPage();

  await waitFor(() =>
    expect(reads).toEqual(["GET /v1/organizations/audit-export"]),
  );
  expect(
    within(await openDeletion()).queryByText(
      messages.admin.deleteWithoutAuditArchive,
    ),
  ).toBeNull();
});

test("the activity log still has a search title and retry when the first read fails", async () => {
  let available = false;
  const reads = serveLatestArchive(() =>
    available
      ? Response.json({ latest: CURRENT_ARCHIVE })
      : Response.json(
          { code: "internal_error", message: "Unavailable" },
          { status: 500 },
        ),
  );
  mount(true, undefined, "unread");
  await screen.findByRole("alert");
  const title = screen.getByText(messages.settings.organization.activityLog);
  expect(title.closest('[data-slot="settings-row-title"]')).not.toBeNull();
  available = true;
  fireEvent.click(screen.getByRole("button", { name: messages.common.retry }));
  await screen.findByText(messages.admin.auditArchiveReady, { exact: false });
  expect(screen.queryByRole("alert") === null).toBe(true);
  expect(reads).toEqual([
    "GET /v1/organizations/audit-export",
    "GET /v1/organizations/audit-export",
  ]);
  expect(
    screen.getByText(messages.settings.organization.activityLog),
  ).toBeDefined();
});

test("a failed archive refresh says so and the confirmation recommends a new archive", async () => {
  const reads = serveLatestArchive(() =>
    Response.json(
      { code: "internal_error", message: "Unavailable" },
      { status: 500, statusText: "Internal Server Error" },
    ),
  );
  mount();
  await findDeleteButton();

  returnToPage();

  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toContain(
      messages.common.somethingWentWrong,
    ),
  );
  expect(reads).toEqual(["GET /v1/organizations/audit-export"]);
  expect(isDisabledControl(deleteButton())).toBe(false);
  expect(
    within(await openDeletion()).getByText(
      messages.admin.deleteWithoutAuditArchive,
    ),
  ).toBeDefined();
});
