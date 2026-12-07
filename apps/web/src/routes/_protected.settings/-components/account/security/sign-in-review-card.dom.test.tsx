import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/security",
});
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { SESSION_SIGN_IN_REVIEW } =
  await import("@stll/api-contract/session-sign-ins");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { signedInDevices } =
  await import("@/routes/_protected.settings/-account.security.logic");
const { SignInReviewCard } = await import("./sign-in-review-card");

const user = {
  id: "member-fixture",
  activeOrganizationId: "organization-fixture",
  email: "member@example.test",
  name: "Member",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const [phone] = signedInDevices(
  [
    {
      id: "phone",
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      ipAddress: "198.51.100.7",
      createdAt: new Date("2026-11-20T10:00:00.000Z"),
      updatedAt: new Date("2026-11-20T11:00:00.000Z"),
      originClientName: null,
    },
  ],
  [
    {
      id: "phone",
      location: { type: "unknown" },
      review: SESSION_SIGN_IN_REVIEW.pending,
    },
  ],
);

afterEach(async () => {
  await act(async () => {
    stellaToast.dismiss();
  });
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

/** Records every review the card sends and answers it as the API does. */
const serveReviews = () => {
  const reviews: unknown[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const body: { review?: unknown } = await request.json();
      reviews.push(body);
      return Response.json({ review: body.review });
    },
  );
  return reviews;
};

const toastTitles = () =>
  [...document.querySelectorAll('[data-slot="toast-title"]')].map(
    (node) => node.textContent,
  );

test("confirming a sign-in reports it in a toast whose Undo puts the review back", async () => {
  if (phone === undefined) {
    throw new Error("Expected the phone fixture");
  }
  const reviews = serveReviews();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { mutations: { retry: false } } })
      }
    >
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider user={user}>
            <ToastProvider closeLabel="Close notification">
              <SignInReviewCard
                onDismiss={() => {}}
                onSignOut={() => {}}
                signOutPending={false}
                state={{ type: "ask", device: phone }}
              />
            </ToastProvider>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );

  fireEvent.click(
    screen.getByRole("button", {
      name: messages.settings.account.security.reviewConfirm,
    }),
  );

  const confirmedLead =
    messages.settings.account.security.reviewConfirmed.split("{device}")[0] ??
    "";
  await waitFor(() =>
    expect(toastTitles().some((title) => title.startsWith(confirmedLead))).toBe(
      true,
    ),
  );
  expect(reviews).toEqual([
    { sessionId: "phone", review: SESSION_SIGN_IN_REVIEW.confirmed },
  ]);

  const undo = document.querySelector<HTMLButtonElement>(
    '[data-slot="toast-action"]',
  );
  expect(undo?.textContent).toBe(messages.common.undo);
  if (!undo) {
    throw new Error("Expected an Undo toast action");
  }
  fireEvent.click(undo);

  await waitFor(() =>
    expect(reviews).toEqual([
      { sessionId: "phone", review: SESSION_SIGN_IN_REVIEW.confirmed },
      { sessionId: "phone", review: SESSION_SIGN_IN_REVIEW.pending },
    ]),
  );
});
