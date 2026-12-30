import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { citationCheckSettings } from "@/__fixtures__/citation-check-settings";
import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/account/profile",
});

const originalFetch = globalThis.fetch;
// Auth client imports start the boot prefetch before the per-test transport.
globalThis.fetch = Object.assign(async () => Response.json(null), {
  preconnect: () => undefined,
});
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { act, cleanup, render, waitFor, within, fireEvent } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { PendingCacheScope } = await import("@/components/pending-cache");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { memberSessionFor } =
  await import("@/lib/account/auth-session.test-fixtures");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { organizationSettingsOptions } =
  await import("@/queries/organization-settings");
const { ProfilePage } =
  await import("@/routes/_protected.settings/-account.profile.page");
const { ProfilePending } =
  await import("@/routes/_protected.settings/-account.profile.pending");

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const SWITCH = { name: messages.settings.account.checkCitationsWhileWriting };
const session = memberSessionFor({ userId: "user_1", locale: "en" });
const { activeOrganizationId } = session.session;

/** The account as the server keeps it. */
const serveAccount = () => {
  const account = { checkCitationsWhileWriting: true };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/me/delete/pending-tasks")) {
        return Response.json({ tasks: [], members: [] });
      }
      if (request.url.endsWith("/me/delete/send-otp")) {
        return Response.json({ success: true });
      }
      if (request.url.endsWith("/update-user")) {
        Object.assign(
          account,
          v.parse(
            v.strictObject({ checkCitationsWhileWriting: v.boolean() }),
            await request.json(),
          ),
        );
        return Response.json({ status: true });
      }
      if (request.url.endsWith("/get-session")) {
        return Response.json({
          ...session,
          user: { ...session.user, ...account },
        });
      }
      return Response.json({ message: "Not served" }, { status: 503 });
    },
    { preconnect: () => undefined },
  );
  return account;
};

const renderProfile = async (
  feature: "enabled" | "hidden",
  phase: "loaded" | "pending" = "loaded",
) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(sessionOptions.queryKey, {
    ...session,
    user: { ...session.user, checkCitationsWhileWriting: true },
  });
  client.setQueryData(
    organizationSettingsOptions({
      organizationId: activeOrganizationId,
      userId: session.user.id,
    }).queryKey,
    citationCheckSettings(feature),
  );
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider
          user={{
            activeOrganizationId,
            email: session.user.email,
            id: session.user.id,
            image: null,
            name: session.user.name,
            preferredName: null,
            timezoneId: "UTC",
            wordEditShortcut: null,
          }}
        >
          <FormattingProvider locale="en-GB" timeZone="UTC">
            <PendingTextIntlScope formattingLocale="en-GB">
              <PendingCacheScope client={client}>
                {phase === "loaded" ? <ProfilePage /> : <ProfilePending />}
              </PendingCacheScope>
            </PendingTextIntlScope>
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await act(async () => await Promise.resolve());
  return view;
};

test("the three names keep their limits and the date fold opens all four choices", async () => {
  serveAccount();
  const view = await renderProfile("enabled");
  const { account } = messages.settings;
  for (const [name, limit] of [
    [messages.common.displayName, 120],
    [account.nameInWord, 120],
    [account.initialsInWord, 16],
  ] as const) {
    expect(view.getByRole("textbox", { name }).getAttribute("maxlength")).toBe(
      String(limit),
    );
  }
  const fold = view.getByText(account.datesAndNumbers).closest("button");
  expect(fold?.getAttribute("aria-expanded")).toBe("false");
  const { landOnSetting } =
    await import("./-components/settings-shell/setting-landing");
  const stop = landOnSetting({
    content: view.container,
    titles: [messages.appearance.weekStart],
  });
  try {
    await waitFor(() =>
      expect(fold?.getAttribute("aria-expanded")).toBe("true"),
    );
  } finally {
    stop();
  }
  expect(fold?.getAttribute("aria-expanded")).toBe("true");
  for (const name of [
    messages.appearance.regionalFormat,
    messages.appearance.calendar,
    messages.appearance.weekStart,
    messages.appearance.numbers,
  ]) {
    expect(view.getByRole("combobox", { name })).toBeDefined();
  }
  const week = view.getByRole("combobox", {
    name: messages.appearance.weekStart,
  });
  await act(async () => {
    fireEvent.click(week);
  });
  const monday = await view.findByRole("option", {
    name: messages.appearance.weekStartMonday,
  });
  await act(async () => {
    fireEvent.pointerDown(monday, { pointerType: "mouse" });
    fireEvent.click(monday);
  });
  await waitFor(() =>
    expect(fold?.textContent).toContain(messages.appearance.weekStartMonday),
  );
  await act(async () => fold?.click());
  expect(fold?.getAttribute("aria-expanded")).toBe("false");
  expect(fold?.textContent).toContain(messages.appearance.weekStartMonday);
});
test("deleting an account requires the full confirmation phrase", async () => {
  serveAccount();
  const view = await renderProfile("enabled");
  const { account } = messages.settings;
  fireEvent.click(view.getByRole("button", { name: messages.common.delete }));
  const field = await view.findByRole("textbox", {
    name: `Type “${account.deleteAccountConfirmationPhrase}” to confirm`,
  });
  const dialog = view.getByRole("dialog", { name: account.deleteAccountTitle });
  // Typing starts at once, though the field comes after the task check.
  await waitFor(() => expect(document.activeElement === field).toBe(true));
  expect(
    within(dialog)
      .getAllByRole("button")
      .map(({ textContent }) => textContent),
  ).toEqual([messages.common.cancel, account.sendOtpCode]);
  const send = view.getByRole("button", { name: account.sendOtpCode });
  expect(isDisabledControl(send)).toBe(true);
  fireEvent.change(field, {
    target: { value: `${account.deleteAccountConfirmationPhrase}!` },
  });
  expect(isDisabledControl(send)).toBe(true);
  fireEvent.change(field, {
    target: { value: account.deleteAccountConfirmationPhrase },
  });
  expect(isDisabledControl(send)).toBe(false);
  fireEvent.change(field, { target: { value: "" } });
  expect(isDisabledControl(send)).toBe(true);
  // A sentence typed or pasted with its full stop counts too.
  fireEvent.change(field, {
    target: { value: `${account.deleteAccountConfirmationPhrase}.` },
  });
  expect(isDisabledControl(send)).toBe(false);

  fireEvent.click(send);
  const code = await view.findByRole("textbox", { name: account.enterOtp });
  await waitFor(() => expect(document.activeElement === code).toBe(true));
});

test("the loading page offers no delete action", async () => {
  const view = await renderProfile("enabled", "pending");
  expect(view.getByText(messages.common.delete).dataset["slot"]).toBe(
    "button-face",
  );
  expect(
    view.queryByRole("button", { name: messages.common.delete }),
  ).toBeNull();
});
test("the automatic citation check has its switch where the feature is on, and saves it", async () => {
  const account = serveAccount();
  const view = await renderProfile("enabled");
  const documents = view.getByRole("region", {
    name: messages.settings.account.documentsAndChat,
  });
  const checkSwitch = view.getByRole("switch", SWITCH);
  expect(documents.contains(checkSwitch)).toBe(true);
  expect(checkSwitch.getAttribute("aria-checked")).toBe("true");

  await act(async () => checkSwitch.click());
  await waitFor(() => expect(account.checkCitationsWhileWriting).toBe(false));
  await waitFor(() =>
    expect(view.getByRole("switch", SWITCH).getAttribute("aria-checked")).toBe(
      "false",
    ),
  );
});

test.each([{ phase: "loaded" }, { phase: "pending" }] as const)(
  "without the feature the $phase page names no automatic citation check",
  async ({ phase }) => {
    serveAccount();
    const shown = await renderProfile("enabled", phase);
    expect(shown.container.textContent).toContain(SWITCH.name);
    cleanup();

    const view = await renderProfile("hidden", phase);
    expect(view.container.textContent).toContain(
      messages.settings.account.documentsAndChat,
    );
    expect(view.container.textContent).not.toContain(SWITCH.name);
  },
);
