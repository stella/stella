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
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { PendingCacheScope } = await import("@/components/pending-cache");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const messages = (await import("@/i18n/langs/en.json")).default;
const { memberSessionFor } =
  await import("@/lib/account/auth-session.test-fixtures");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { pageWorkUnderWay } = await import("@/lib/account/page-work");
const { openWorkNow } = await import("@/hooks/open-work");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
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

const OPEN_TASK = {
  assigneeId: "assignee_1",
  entityId: "task_1",
  role: "assignee",
  taskName: "Review the lease",
  workspaceId: "matter_1",
  workspaceName: "Lease",
};

type AccountServer = {
  /** Who can take tasks over; read on every request. */
  colleagues: { userId: string; userName: string }[];
  /** The code is sent once this settles. */
  codeSent?: Promise<undefined>;
};

const ONE_COLLEAGUE: AccountServer = {
  colleagues: [{ userId: "user_2", userName: "Eva Malá" }],
};

/** The account as the server keeps it. */
const serveAccount = (
  tasks: readonly (typeof OPEN_TASK)[] = [],
  server: AccountServer = ONE_COLLEAGUE,
) => {
  const account = { checkCitationsWhileWriting: true };
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/me/delete/pending-tasks")) {
        const matters = new Set(tasks.map(({ workspaceId }) => workspaceId));
        return Response.json({
          tasks,
          members: [...matters].flatMap((workspaceId) =>
            server.colleagues.map(({ userId, userName }) => ({
              workspaceId,
              userId,
              userName,
            })),
          ),
        });
      }
      if (request.url.endsWith("/me/delete/send-otp")) {
        await server.codeSent;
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
  // Unsaved text asks before the page is left, so the fields need a router.
  const appRouter = router.createRouter({
    history: router.createMemoryHistory(),
    routeTree: router.createRootRoute(),
  });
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
                <router.RouterContextProvider router={appRouter}>
                  {phase === "loaded" ? <ProfilePage /> : <ProfilePending />}
                </router.RouterContextProvider>
              </PendingCacheScope>
            </PendingTextIntlScope>
          </FormattingProvider>
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  await act(async () => await Promise.resolve());
  return { ...view, client };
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

const unsaved = () => [
  isTypedTextHeld(),
  openWorkNow().some((work) => work.isUnsaved()),
];
type NameAnswer = "answer-lost" | "refused" | "stored";
/** Holds each save of a name until the test answers it. */
const holdNames = () => {
  const account = serveAccount();
  const serve = globalThis.fetch;
  const saves: PromiseWithResolvers<NameAnswer>[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (!request.url.endsWith("/update-user")) {
        return await serve(request);
      }
      const save = Promise.withResolvers<NameAnswer>();
      saves.push(save);
      const answer = await save.promise;
      if (answer !== "refused") {
        Object.assign(
          account,
          v.parse(v.record(v.string(), v.string()), await request.json()),
        );
      }
      return answer === "stored"
        ? Response.json({ status: true })
        : Response.json({ message: "Unavailable" }, { status: 503 });
    },
    { preconnect: () => undefined },
  );
  const answer = async (index: number, value: NameAnswer) => {
    await waitFor(() => expect(saves).toHaveLength(index + 1));
    // A save under way is not stored yet.
    expect(unsaved()).toEqual([true, true]);
    saves[index]?.resolve(value);
  };
  return { answer, saves };
};

test.each([
  messages.common.displayName,
  messages.settings.account.nameInWord,
  messages.settings.account.initialsInWord,
])("the field %s counts as unsaved until it is stored", async (name) => {
  const { answer, saves } = holdNames();
  const view = await renderProfile("enabled");
  const field = view.getByRole("textbox", { name });
  const type = (value: string) =>
    fireEvent.change(field, { target: { value } });
  expect(unsaved()).toEqual([false, false]);
  type("Typed");
  expect(unsaved()).toEqual([true, true]);
  fireEvent.blur(field);
  // Before the request goes out: a sign-out now waits for the save.
  expect([...pageWorkUnderWay()]).toEqual(["write"]);
  await answer(0, "refused");
  await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
  expect(view.getByDisplayValue("Typed")).toBe(field);
  expect(unsaved()).toEqual([true, true]);

  fireEvent.blur(field);
  await answer(1, "stored");
  await waitFor(() => expect(unsaved()).toEqual([false, false]));
  expect(view.getByDisplayValue("Typed")).toBe(field);

  // Typed back to the stored name there is nothing a save would store.
  type("Typed again");
  expect(unsaved()).toEqual([true, true]);
  type("Typed ");
  expect(unsaved()).toEqual([false, false]);
  fireEvent.blur(field);
  expect(saves).toHaveLength(2);
});

test("a name stored with a space at its end is not unsaved", async () => {
  const { saves } = holdNames();
  const view = await renderProfile("enabled");
  await act(async () => {
    view.client.setQueryData(sessionOptions.queryKey, {
      ...session,
      user: { ...session.user, name: "Stored " },
    });
  });
  const field = view.getByRole("textbox", {
    name: messages.common.displayName,
  });
  await waitFor(() => expect(field.getAttribute("value")).toBe("Stored "));
  expect(unsaved()).toEqual([false, false]);
  fireEvent.focus(field);
  fireEvent.blur(field);
  expect(saves).toEqual([]);
});

test("a name whose answer was lost is no longer unsaved once the session holds it", async () => {
  const { answer } = holdNames();
  const view = await renderProfile("enabled");
  const field = view.getByRole("textbox", {
    name: messages.common.displayName,
  });
  fireEvent.change(field, { target: { value: "Typed" } });
  fireEvent.blur(field);
  await answer(0, "answer-lost");
  await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"));
  expect(unsaved()).toEqual([true, true]);
  await act(
    async () =>
      await view.client.refetchQueries({ queryKey: sessionOptions.queryKey }),
  );
  await waitFor(() => expect(unsaved()).toEqual([false, false]));
});

test("deleting an account requires the full confirmation phrase", async () => {
  serveAccount();
  const view = await renderProfile("enabled");
  const { account } = messages.settings;
  fireEvent.click(view.getByRole("button", { name: messages.common.delete }));
  const field = await view.findByRole("textbox", {
    // Hard spaces: the phrase never breaks over two lines.
    name: `Type “${account.deleteAccountConfirmationPhrase.replaceAll(" ", "\u00A0")}” to confirm`,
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
  // A sentence typed or pasted with its full stop counts too, and so does one
  // copied out of the label with its hard spaces.
  const fromLabel = account.deleteAccountConfirmationPhrase.replaceAll(
    " ",
    "\u00A0",
  );
  for (const value of [
    `${account.deleteAccountConfirmationPhrase}.`,
    fromLabel,
    `${fromLabel}.`,
  ]) {
    fireEvent.change(field, { target: { value: "" } });
    expect(isDisabledControl(send)).toBe(true);
    fireEvent.change(field, { target: { value } });
    expect(isDisabledControl(send)).toBe(false);
  }

  fireEvent.click(send);
  const code = await view.findByRole("textbox", { name: account.enterOtp });
  await waitFor(() => expect(document.activeElement === code).toBe(true));
});

/** A catalogue text as it reads on screen, without the marks of its bold part. */
const withoutMarks = (text: string) => text.replace(/<\/?b>/gu, "");

test("open tasks are handed over in a step of their own, and going back keeps the choice", async () => {
  serveAccount([OPEN_TASK]);
  const view = await renderProfile("enabled");
  const { account } = messages.settings;
  const continueName = messages.onboarding.continue;
  const picker = () => view.getByRole("combobox", { name: OPEN_TASK.taskName });
  const holdsFocus = (dialog: HTMLElement) =>
    dialog.contains(document.activeElement);
  fireEvent.click(view.getByRole("button", { name: messages.common.delete }));
  await view.findByText(OPEN_TASK.taskName);

  const tasksStep = view.getByRole("dialog", {
    name: account.deleteAccountTasksTitle,
  });
  expect(tasksStep.textContent).toContain(
    account.deleteAccountTasksDescription,
  );
  expect(tasksStep.textContent).not.toContain(
    withoutMarks(account.deleteAccountConfirmDescription),
  );
  expect(tasksStep.textContent).not.toContain(
    account.deleteAccountConfirmationPhrase,
  );
  await chooseEva(picker());
  fireEvent.click(view.getByRole("button", { name: continueName }));

  const confirmStep = await view.findByRole("dialog", {
    name: account.deleteAccountTitle,
  });
  for (const text of [
    account.deleteAccountConfirmDescription,
    account.deleteAccountKeptInMatters,
    account.deleteAccountWarningExplanation,
    account.deleteAccountConfirmationPhrase,
  ]) {
    expect(confirmStep.textContent).toContain(withoutMarks(text));
  }
  expect(confirmStep.textContent).not.toContain(OPEN_TASK.taskName);
  await waitFor(() => expect(holdsFocus(confirmStep)).toBe(true));

  fireEvent.click(view.getByRole("button", { name: messages.common.back }));
  const again = await view.findByRole("dialog", {
    name: account.deleteAccountTasksTitle,
  });
  expect(picker()).toHaveProperty("value", "Eva Malá");
  await waitFor(() => expect(holdsFocus(again)).toBe(true));
});

/** Chooses the only colleague a picker offers. */
const chooseEva = async (picker: HTMLElement) => {
  await act(async () => {
    picker.focus();
    fireEvent.input(picker, {
      target: { value: "Eva" },
      inputType: "insertText",
    });
  });
  await waitFor(() =>
    expect(
      within(document.body).queryAllByRole("option", { name: /Eva/u }).length,
    ).toBe(1),
  );
  await act(async () => {
    fireEvent.keyDown(picker, { key: "ArrowDown" });
  });
  await act(async () => {
    fireEvent.keyDown(picker, { key: "Enter" });
  });
  await waitFor(() => expect(picker).toHaveProperty("value", "Eva Malá"));
};

test("a colleague who left the matter is no longer chosen, and the deletion goes on without them", async () => {
  const server: AccountServer = {
    colleagues: [
      { userId: "user_2", userName: "Eva Malá" },
      { userId: "user_3", userName: "Petr Dvořák" },
    ],
  };
  serveAccount([OPEN_TASK], server);
  const view = await renderProfile("enabled");
  fireEvent.click(view.getByRole("button", { name: messages.common.delete }));
  const picker = await view.findByRole("combobox", {
    name: OPEN_TASK.taskName,
  });
  await chooseEva(picker);

  server.colleagues = [{ userId: "user_3", userName: "Petr Dvořák" }];
  await act(
    async () =>
      await view.client.invalidateQueries({
        queryKey: ["me", "delete", "pending-tasks"],
      }),
  );
  await waitFor(() => expect(picker).toHaveProperty("value", ""));
  const next = view.getByRole("button", { name: messages.onboarding.continue });
  expect(isDisabledControl(next)).toBe(false);
  fireEvent.click(next);
  const phrase = await view.findByRole("textbox");
  fireEvent.change(phrase, {
    target: {
      value: messages.settings.account.deleteAccountConfirmationPhrase,
    },
  });
  expect(
    isDisabledControl(
      view.getByRole("button", { name: messages.settings.account.sendOtpCode }),
    ),
  ).toBe(false);
});

test("the window stays while the code is on its way", async () => {
  const code = Promise.withResolvers<undefined>();
  serveAccount([], {
    colleagues: [],
    codeSent: code.promise,
  });
  const view = await renderProfile("enabled");
  const { account } = messages.settings;
  fireEvent.click(view.getByRole("button", { name: messages.common.delete }));
  const phrase = await view.findByRole("textbox");
  fireEvent.change(phrase, {
    target: { value: account.deleteAccountConfirmationPhrase },
  });
  fireEvent.click(view.getByRole("button", { name: account.sendOtpCode }));
  await waitFor(() =>
    expect(
      isDisabledControl(
        view.getByRole("button", { name: messages.common.cancel }),
      ),
    ).toBe(true),
  );
  await act(async () => {
    fireEvent.keyDown(phrase, { key: "Escape" });
  });
  expect(
    view.queryAllByRole("dialog", { name: account.deleteAccountTitle }).length,
  ).toBe(1);

  await act(async () => {
    code.resolve(undefined);
    await code.promise;
  });
  await view.findByRole("textbox", { name: account.enterOtp });
});

test("each picker is told apart by its matter, and a task without a name has one", async () => {
  serveAccount([
    OPEN_TASK,
    {
      ...OPEN_TASK,
      assigneeId: "assignee_2",
      entityId: "task_2",
      workspaceId: "matter_2",
      workspaceName: "Sale",
    },
    {
      ...OPEN_TASK,
      assigneeId: "assignee_3",
      entityId: "task_3",
      taskName: "",
      workspaceId: "matter_2",
      workspaceName: "Sale",
    },
  ]);
  const view = await renderProfile("enabled");
  fireEvent.click(view.getByRole("button", { name: messages.common.delete }));
  const lease = await view.findByRole("group", { name: "Lease" });
  const sale = view.getByRole("group", { name: "Sale" });
  const names = (matter: HTMLElement) =>
    within(matter)
      .getAllByRole("combobox")
      .map((picker) => picker.getAttribute("aria-label"));
  expect(names(lease)).toEqual([OPEN_TASK.taskName]);
  expect(names(sale)).toEqual([
    messages.settings.account.deleteAccountTaskBulkReassign,
    OPEN_TASK.taskName,
    messages.tasks.untitled,
  ]);
});

test("going back reads out the step it goes to", async () => {
  serveAccount([OPEN_TASK]);
  const view = await renderProfile("enabled");
  const { account } = messages.settings;
  fireEvent.click(view.getByRole("button", { name: messages.common.delete }));
  await view.findByText(OPEN_TASK.taskName);
  fireEvent.click(
    view.getByRole("button", { name: messages.onboarding.continue }),
  );
  const dialog = await view.findByRole("dialog", {
    name: account.deleteAccountTitle,
  });
  const read: string[] = [];
  dialog.addEventListener("focusin", ({ target }) => {
    if (target === dialog) {
      read.push(within(dialog).getByRole("heading", { level: 2 }).textContent);
    }
  });
  const back = view.getByRole("button", { name: messages.common.back });
  back.focus();
  fireEvent.click(back);
  await waitFor(() => expect(read).toEqual([account.deleteAccountTasksTitle]));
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
