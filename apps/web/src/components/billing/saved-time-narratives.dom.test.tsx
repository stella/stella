import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/time" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

type RecordedRequest = { method: string; path: string; body: unknown };
// Every product request must be one a test seeded an answer for, so the
// assertions see exactly the save traffic.
const requests: RecordedRequest[] = [];
const unexpectedRequests: string[] = [];
const LOST_REPLY = "lost reply" as const;
const answers: (Response | typeof LOST_REPLY)[] = [];
beforeEach(() => {
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const { pathname } = new URL(request.url);
        if (pathname.startsWith("/api/auth/")) {
          return Response.json(null);
        }
        const text = await request.text();
        requests.push({
          method: request.method,
          path: pathname,
          body: text === "" ? null : JSON.parse(text),
        });
        const answer = answers.shift();
        if (answer === undefined) {
          unexpectedRequests.push(`${request.method} ${pathname}`);
          return panic(
            `Unexpected network request: ${request.method} ${pathname}`,
          );
        }
        if (answer === LOST_REPLY) {
          throw new TypeError("Saved narrative response lost");
        }
        return answer;
      },
      { preconnect: () => undefined },
    ),
  );
});

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { MEMBER_SESSION } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { SavedTimeNarratives, savedTimeNarrativesKeys } =
  await import("./saved-time-narratives");
const messages = (await import("@/i18n/langs/en.json")).default;

const me = {
  activeOrganizationId: "org-saved-narratives",
  email: "lawyer@example.test",
  id: "user-lawyer",
  image: null,
  name: "Lawyer",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const SAVE = messages.billing.savedNarratives.save;
const NARRATIVE =
  "Review of the lease agreement\nCall with the client about the renewal terms";

const clients: InstanceType<typeof QueryClient>[] = [];
afterEach(() => {
  cleanup();
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  mock.restore();
  const unexpected = unexpectedRequests.splice(0);
  const unused = answers.splice(0);
  requests.length = 0;
  expect(unexpected).toEqual([]);
  expect(unused).toHaveLength(0);
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const mount = (narrative: string) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  // Organization reads refresh only for the signed-in owner.
  client.setQueryData(sessionOptions.queryKey, {
    ...MEMBER_SESSION,
    user: { ...MEMBER_SESSION.user, id: me.id },
    session: {
      ...MEMBER_SESSION.session,
      userId: me.id,
      activeOrganizationId: me.activeOrganizationId,
    },
  });
  let outerSubmits = 0;
  // The field sits inside the time entry's own form, as it does in the app.
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <QueryClientProvider client={client}>
        <AuthenticatedUserProvider user={me}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              outerSubmits += 1;
            }}
          >
            <SavedTimeNarratives
              narrative={narrative}
              narrativeLanguage="en"
              onSelect={() => undefined}
            />
          </form>
        </AuthenticatedUserProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  const listState = () =>
    client.getQueryState(
      savedTimeNarrativesKeys.list(me.activeOrganizationId, me.id),
    );
  return { outerSubmits: () => outerSubmits, listState };
};

// happy-dom has no implicit submission; a browser submits the field's form when
// Enter goes unhandled, so this takes that step after the key reaches the app.
const pressEnter = async (input: HTMLInputElement) => {
  await act(async () => {
    const unhandled = fireEvent.keyDown(input, { key: "Enter" });
    if (unhandled) {
      input.form?.requestSubmit();
    }
  });
};

const openSave = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: SAVE }));
  });
  return screen.findByLabelText<HTMLInputElement>(messages.common.name);
};

describe("saving a narrative", () => {
  test("opens a popover on a selected name suggested from the narrative", async () => {
    mount(NARRATIVE);
    const name = await openSave();

    expect(screen.getByRole("dialog", { name: SAVE })).not.toBeNull();
    expect(name.value).toBe("Review of the lease agreement");
    expect(document.activeElement === name).toBe(true);
    expect([name.selectionStart, name.selectionEnd]).toEqual([
      0,
      name.value.length,
    ]);
    // The narrative being saved is shown on one line and describes the field.
    const preview = screen.getByText(
      "Review of the lease agreement Call with the client about the renewal terms",
    );
    expect(name.getAttribute("aria-describedby")).toBe(preview.id);
  });

  test("Enter saves the edited name with the narrative and closes, leaving the time entry unsubmitted", async () => {
    const { outerSubmits } = mount(NARRATIVE);
    const name = await openSave();
    fireEvent.change(name, { target: { value: "  Lease review  " } });
    answers.push(
      Response.json({
        id: "019b0121-9dd7-7000-8000-0000000000bb",
        name: "Lease review",
        narrative: NARRATIVE,
        narrativeLanguage: "en",
      }),
    );

    await pressEnter(name);

    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests.at(0)).toMatchObject({
      method: "POST",
      body: {
        name: "Lease review",
        narrative: NARRATIVE,
        narrativeLanguage: "en",
      },
    });
    expect(requests.at(0)?.path.endsWith("/saved-time-narratives")).toBe(true);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: SAVE }) === null).toBe(true),
    );
    expect(outerSubmits()).toBe(0);
  });

  test("Escape cancels without saving, and reopening suggests again", async () => {
    mount(NARRATIVE);
    const name = await openSave();
    fireEvent.change(name, { target: { value: "Something else" } });

    await act(async () => {
      fireEvent.keyDown(name, { key: "Escape" });
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: SAVE }) === null).toBe(true),
    );
    expect(requests).toEqual([]);

    const reopened = await openSave();
    expect(reopened.value).toBe("Review of the lease agreement");
  });

  test("Save waits for a name", async () => {
    mount(NARRATIVE);
    const name = await openSave();
    fireEvent.change(name, { target: { value: "   " } });

    const save = screen.getByRole("button", { name: messages.common.save });
    expect(
      save.getAttribute("aria-disabled") ?? save.getAttribute("disabled"),
    ).not.toBeNull();
    await pressEnter(name);
    expect(requests).toEqual([]);
  });

  test("a blank narrative has nothing to save", () => {
    mount(" \n ");
    const trigger = screen.getByRole("button", { name: SAVE });
    expect(
      trigger.getAttribute("aria-disabled") ?? trigger.getAttribute("disabled"),
    ).not.toBeNull();
  });
});

describe("refreshing the saved list", () => {
  const SAVED = {
    id: "019b0121-9dd7-7000-8000-0000000000bb",
    name: "Lease review",
    narrative: NARRATIVE,
    narrativeLanguage: "en",
  };
  const DELETE_SAVED = messages.common.deleteConfirmDescription.replace(
    "{name}",
    () => `\u2068${SAVED.name}\u2069`,
  );
  const OUTCOMES = [
    {
      outcome: "a confirmed write",
      answer: () => Response.json(SAVED),
      stale: true,
    },
    { outcome: "a lost reply", answer: () => LOST_REPLY, stale: true },
    {
      outcome: "a refusal",
      answer: () => Response.json({ message: "Refused" }, { status: 409 }),
      stale: false,
    },
  ] as const;

  const openList = async () => {
    answers.push(Response.json({ items: [SAVED], nextCursor: null }));
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", {
          name: messages.billing.savedNarratives.title,
        }),
      );
    });
    return screen.findByRole("button", { name: DELETE_SAVED });
  };

  test.each(OUTCOMES)(
    "deleting: $outcome leaves the list stale: $stale",
    async ({ answer, stale }) => {
      const { listState } = mount(NARRATIVE);
      fireEvent.click(await openList());
      const confirm = await screen.findByRole("button", {
        name: messages.common.delete,
      });
      answers.push(answer());
      await act(async () => {
        fireEvent.click(confirm);
      });
      await waitFor(() => expect(requests).toHaveLength(2));
      expect(requests.at(1)?.method).toBe("DELETE");
      await waitFor(() => expect(clients.at(-1)?.isMutating()).toBe(0));
      expect(listState()?.isInvalidated).toBe(stale);
    },
  );

  test.each(OUTCOMES)(
    "saving: $outcome leaves the list stale: $stale",
    async ({ answer, stale }) => {
      const { listState } = mount(NARRATIVE);
      await openList();
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", {
            name: messages.billing.savedNarratives.title,
          }),
        );
      });
      const name = await openSave();
      answers.push(answer());
      await pressEnter(name);
      await waitFor(() => expect(requests).toHaveLength(2));
      expect(requests.at(1)?.method).toBe("POST");
      await waitFor(() => expect(clients.at(-1)?.isMutating()).toBe(0));
      expect(listState()?.isInvalidated).toBe(stale);
    },
  );
});
