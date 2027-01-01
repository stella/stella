import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import type { EndingText } from "@stll/api-contract/handler-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { stripDirectionalControls } from "@stll/ui/bidi-text";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { useState } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor, within } =
  await import("@testing-library/react");
const { stellaToast } = await import("@stll/ui/toast");
const { onlineManager, QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { DialogTranslations } = await import("@/i18n/provider");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MatterDeletionDialog } = await import("./matter-deletion-dialog");

const MATTER = {
  id: "019a0000-0000-7000-8000-000000000401",
  name: "Novák lease",
};
const NOBODY = { own: false, names: [], others: 0 };
const QUESTION = {
  confirmation: "first",
  documents: 1,
  kept: NOBODY,
  keptDays: 30,
  lost: { own: false, names: ["Eva Malá"], others: 0 },
} satisfies EndingText;

const words = messages.workspaces;
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  onlineManager.setOnline(true);
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  mock.restore();
});
afterAll(unregisterDomEnvironment);

type Server = {
  /** What the read says, one answer per question; the last one repeats. */
  questions: (EndingText | null | "fails")[];
  /** The confirmation the deletion accepts; undefined when it needs none. */
  accepts?: string;
  /** Holds the read's answer back until it resolves. */
  answersAfter?: Promise<undefined>;
};

const mount = ({ questions, accepts, answersAfter }: Server) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  const asked: unknown[] = [];
  const deletions: unknown[] = [];
  const onDeleted = mock(() => undefined);
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname === `/v1/entities/${MATTER.id}/ending-text`) {
          asked.push(await request.json());
          if (!onlineManager.isOnline()) {
            throw new TypeError("Failed to fetch");
          }
          await answersAfter;
          const next = questions[Math.min(asked.length, questions.length) - 1];
          return next === "fails"
            ? Response.json({ message: "Not allowed" }, { status: 403 })
            : Response.json({ endingText: next ?? null });
        }
        if (
          request.method === "DELETE" &&
          pathname === `/v1/workspaces/${MATTER.id}`
        ) {
          const text = await request.text();
          const body: unknown = text === "" ? {} : JSON.parse(text);
          deletions.push(body);
          const confirmed =
            typeof body === "object" &&
            body !== null &&
            "confirmedUnsavedText" in body
              ? body.confirmedUnsavedText
              : undefined;
          return confirmed === accepts
            ? Response.json({})
            : Response.json(
                { message: "Asked again", code: "unsaved_text_would_end" },
                { status: 409 },
              );
        }
        return panic("Unexpected request", {
          method: request.method,
          pathname,
        });
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const Surface = () => {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)} type="button">
          {words.deleteWorkspace}
        </button>
        <MatterDeletionDialog
          matter={MATTER}
          onDeleted={onDeleted}
          onOpenChange={setOpen}
          open={open}
        />
      </>
    );
  };
  const { user } = MEMBER_SESSION;
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "organization",
              email: user.email,
              id: user.id,
              name: user.name,
              preferredName: null,
              image: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <DialogTranslations>
              <Surface />
            </DialogTranslations>
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { asked, deletions, onDeleted };
};

const openDialog = async () => {
  fireEvent.click(screen.getByRole("button", { name: words.deleteWorkspace }));
  await screen.findByRole("alertdialog");
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: MATTER.name },
  });
};
const confirm = () =>
  within(screen.getByRole("alertdialog")).getByRole("button", {
    name: words.deleteWorkspace,
  });
const canDelete = async () => {
  await waitFor(() => {
    expect(isDisabledControl(confirm())).toBe(false);
    expect(confirm().getAttribute("aria-busy")).toBeNull();
  });
};
const shown = () =>
  stripDirectionalControls(screen.getByRole("alertdialog").textContent);

test("asks only once it is opened, and says that nothing comes back", async () => {
  const { asked, deletions, onDeleted } = mount({ questions: [null] });
  expect(asked).toEqual([]);

  await openDialog();
  await canDelete();

  expect(asked).toEqual([{ type: "matter" }]);
  expect(shown()).toBe(
    [
      `Delete matter “${MATTER.name}”? `,
      messages.common.cannotBeUndone,
      words.deleteMatter.typeName,
      messages.common.cancel,
      words.deleteWorkspace,
    ].join(""),
  );

  fireEvent.click(confirm());
  await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  expect(deletions).toEqual([{}]);
});

test("waits for the answer, names whose changes go and sends the yes to them", async () => {
  const answer = Promise.withResolvers<undefined>();
  const { deletions, onDeleted } = mount({
    questions: [QUESTION],
    accepts: "first",
    answersAfter: answer.promise,
  });
  await openDialog();
  expect(shown()).toContain(words.deleteMatter.checking);
  expect(isDisabledControl(confirm())).toBe(true);

  answer.resolve(undefined);
  await canDelete();
  expect(shown()).not.toContain(words.deleteMatter.checking);
  expect(shown()).toContain(
    "Unpublished changes will be deleted too: Eva Malá",
  );

  fireEvent.click(confirm());
  await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  expect(deletions).toEqual([{ confirmedUnsavedText: "first" }]);
});

const withClipboard = (writeText: (text: string) => Promise<void>) => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
};

test("the name is copied and pasted, and copying alone deletes nothing", async () => {
  let clipboard = "";
  withClipboard(async (text) => {
    clipboard = text;
  });
  const { deletions } = mount({ questions: [null] });
  fireEvent.click(screen.getByRole("button", { name: words.deleteWorkspace }));
  const field = await screen.findByRole("textbox", {
    name: words.deleteMatter.typeName,
  });

  fireEvent.click(screen.getByRole("button", { name: messages.common.copy }));
  await waitFor(() => expect(document.activeElement === field).toBe(true));
  expect(clipboard).toBe(MATTER.name);
  expect(
    screen.queryAllByRole("button", { name: messages.common.copied }).length,
  ).toBe(1);
  expect(isDisabledControl(confirm())).toBe(true);
  expect(deletions).toEqual([]);

  // Only the beginning of the name is not the name.
  fireEvent.change(field, { target: { value: MATTER.name.slice(0, -1) } });
  expect(isDisabledControl(confirm())).toBe(true);
  fireEvent.change(field, { target: { value: clipboard } });
  await canDelete();
});

test("when the browser refuses to copy it says so, and the name can be typed", async () => {
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
  withClipboard(async () => {
    throw new DOMException("Refused", "NotAllowedError");
  });
  mount({ questions: [null] });
  await openDialog();

  fireEvent.click(screen.getByRole("button", { name: messages.common.copy }));
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  await canDelete();
});

test("two are named, and the rest unfold in the same place", async () => {
  mount({
    questions: [
      {
        ...QUESTION,
        documents: 3,
        lost: {
          own: true,
          names: ["Eva Malá", "Vojtěch Hanák", "Petr Dlouhý"],
          others: 3,
        },
      },
    ],
  });
  await openDialog();
  await canDelete();

  expect(shown()).toContain(
    "Unpublished changes will be deleted too: yours, Eva Malá and 5 more",
  );
  const more = screen.getByRole("button", { name: "and 5 more" });
  more.focus();
  fireEvent.click(more);
  expect(shown()).toContain(
    "deleted too: yours, Eva Malá, Vojtěch Hanák, Petr Dlouhý and 3 more",
  );
  // Those left have no name to show.
  expect(screen.queryAllByRole("button", { name: /more/u }).length).toBe(0);
  expect(document.activeElement?.textContent).toContain("Petr Dlouhý");
});

test("changes saved meanwhile ask again and keep the typed name", async () => {
  const { asked, deletions, onDeleted } = mount({
    questions: [null, { ...QUESTION, confirmation: "second" }],
    accepts: "second",
  });
  await openDialog();
  await canDelete();
  confirm().focus();
  fireEvent.click(confirm());

  await waitFor(() => expect(asked).toHaveLength(2));
  await canDelete();
  expect(onDeleted).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toBe(
    words.deleteMatter.changed,
  );
  expect(shown()).toContain("Eva Malá");
  const name = screen.getByRole("textbox");
  expect(name).toHaveProperty("value", MATTER.name);
  // Another Enter must not delete what the person has not read yet.
  expect(document.activeElement === name).toBe(true);

  fireEvent.click(confirm());
  await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  expect(deletions).toEqual([{}, { confirmedUnsavedText: "second" }]);
});

test("when nobody has changes left it does not speak of a list", async () => {
  mount({ questions: [QUESTION, null], accepts: "never" });
  await openDialog();
  await canDelete();
  fireEvent.click(confirm());

  const said = await screen.findByRole("alert");
  expect(said.textContent).toBe(words.deleteMatter.changedToNobody);
  expect(shown()).not.toContain("Eva Malá");
});

test("a failed check keeps the deletion off, says why, and asks anew", async () => {
  const { asked, deletions } = mount({ questions: ["fails", null] });
  await openDialog();
  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });

  expect(shown()).toContain(words.deleteMatter.checkFailed);
  expect(isDisabledControl(confirm())).toBe(true);
  expect(confirm().getAttribute("aria-busy")).toBeNull();
  const described = document.querySelector(
    `[id="${retry.getAttribute("aria-describedby") ?? panic("The retry says nothing")}"]`,
  );
  expect(described?.textContent).toBe(words.deleteMatter.checkFailed);
  fireEvent.click(confirm());
  expect(deletions).toEqual([]);

  fireEvent.click(retry);
  await canDelete();
  expect(asked).toHaveLength(2);
  expect(shown()).not.toContain(words.deleteMatter.checkFailed);
});

test("without a network it says so instead of waiting, and asks once it is back", async () => {
  onlineManager.setOnline(false);
  const { asked } = mount({ questions: ["fails", QUESTION] });
  await openDialog();
  const retry = await screen.findByRole("button", {
    name: messages.common.retry,
  });
  expect(shown()).toContain(words.deleteMatter.checkFailed);
  expect(isDisabledControl(confirm())).toBe(true);
  expect(confirm().getAttribute("aria-busy")).toBeNull();

  onlineManager.setOnline(true);
  fireEvent.click(retry);
  await canDelete();
  expect(asked).toHaveLength(2);
  expect(shown()).toContain("Eva Malá");
});

test("opening it again asks again", async () => {
  const { asked } = mount({ questions: [QUESTION, null] });
  await openDialog();
  await canDelete();
  fireEvent.click(screen.getByRole("button", { name: messages.common.cancel }));
  await waitFor(() =>
    expect(screen.queryAllByRole("alertdialog").length).toBe(0),
  );

  await openDialog();
  await canDelete();
  expect(asked).toHaveLength(2);
  expect(shown()).not.toContain("Eva Malá");
});
