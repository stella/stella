import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { SESSION_REFUSED_HEADER } from "@stll/api-contract/session-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import englishMessages from "@/i18n/langs/en.json";
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";

GlobalRegistrator.register({
  url: "http://localhost:3000/contacts?tab=people",
});
const originalFetch = globalThis.fetch;
const sessionRejection = () =>
  Response.json(
    { code: "permission_denied", message: "Sign in to continue." },
    { status: 401 },
  );
let answer: (url: string) => Response = sessionRejection;
let requests = 0;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request) => {
    requests += 1;
    return answer(input instanceof Request ? input.url : String(input));
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { useCreateContact } = await import("@/lib/contacts/mutations");
const { installSessionExpiredNotice } =
  await import("@/lib/errors/session-expired-install");
const { claimPage, memberOfSession, setPageHost } =
  await import("@/lib/account/page-document");
const { expectSession } = await import("@/lib/errors/session-expired");
const { createAppQueryClient } = await import("@/lib/react-query");
const { APIError } = await import("@/lib/errors/api");

const SAVE_LABEL = "Save";

const ContactForm = () => {
  const createContact = useCreateContact();
  const [displayName, setDisplayName] = useState("");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        createContact.mutate({ type: "person", displayName });
      }}
    >
      <input
        aria-label="Name"
        dir="ltr"
        onChange={(event) => setDisplayName(event.target.value)}
        value={displayName}
      />
      <button type="submit">{SAVE_LABEL}</button>
    </form>
  );
};

type RenderOptions = { signedIn: boolean };

const renderForm = ({ signedIn }: RenderOptions) => {
  const queryClient = createAppQueryClient();
  const stopNotice = installSessionExpiredNotice(queryClient);
  if (signedIn) {
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
    setPageHost(testPageHost());
    claimPage(memberOfSession(MEMBER_SESSION));
  }
  const view = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
        <ContactForm />
        <ToastProvider closeLabel="Close notification" />
      </IntlProvider>
    </QueryClientProvider>,
  );
  const typeName = (name: string) =>
    fireEvent.change(view.getByLabelText("Name"), { target: { value: name } });
  const save = async () => {
    const before = requests;
    fireEvent.click(view.getByText(SAVE_LABEL));
    await waitFor(() => {
      expect(requests).toBe(before + 1);
      expect(queryClient.isMutating()).toBe(0);
    });
  };
  return { queryClient, save, stopNotice, typeName, view };
};

afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  expectSession(false);
  setPageHost(null);
  answer = sessionRejection;
  requests = 0;
  mock.restore();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("failed saves of an expired session show one notice and keep the form", async () => {
  const { save, stopNotice, typeName, view } = renderForm({ signedIn: true });
  typeName("Test contact");

  await save();
  await save();
  await save();

  expect(view.getAllByText(englishMessages.session.expired)).toHaveLength(1);
  expect(view.queryByText(englishMessages.errors.actionFailed)).toBeNull();
  expect(view.queryByText(englishMessages.errors.api.unauthorized)).toBeNull();
  expect(view.getByLabelText("Name")).toHaveProperty("value", "Test contact");
  expect(window.location.pathname).toBe("/contacts");
  expect(requests).toBe(3);
  stopNotice();
});

/** The server's answers to a page whose session was refused before a save. */
const answerRefusedSave = (sessionNow: typeof MEMBER_SESSION | null) => {
  const saves: number[] = [];
  answer = (url) => {
    if (url.includes("/get-session")) {
      return Response.json(sessionNow);
    }
    const refused = saves.length === 0 || sessionNow === null;
    saves.push(refused ? 401 : 200);
    return refused
      ? Response.json(
          { code: "permission_denied", message: "Sign in to continue." },
          { status: 401, headers: { [SESSION_REFUSED_HEADER]: "1" } },
        )
      : Response.json({ id: "contact-1" });
  };
  return saves;
};

test("a save on its way while the session is replaced arrives, and nothing asks to sign in", async () => {
  const { queryClient, stopNotice, typeName, view } = renderForm({
    signedIn: true,
  });
  const saves = answerRefusedSave(MEMBER_SESSION);
  typeName("Test contact");

  fireEvent.click(view.getByText(SAVE_LABEL));
  await waitFor(() => {
    expect(saves).toEqual([401, 200]);
    expect(queryClient.isMutating()).toBe(0);
  });

  expect(view.queryByText(englishMessages.session.expired)).toBeNull();
  expect(view.queryByText(englishMessages.errors.actionFailed)).toBeNull();
  expect(view.getByLabelText("Name")).toHaveProperty("value", "Test contact");
  stopNotice();
});

test("a save refused because the session ended is not sent again and keeps the form", async () => {
  const { queryClient, stopNotice, typeName, view } = renderForm({
    signedIn: true,
  });
  const saves = answerRefusedSave(null);
  typeName("Test contact");

  fireEvent.click(view.getByText(SAVE_LABEL));
  await waitFor(() => {
    expect(view.queryByText(englishMessages.session.expired) !== null).toBe(
      true,
    );
    expect(queryClient.isMutating()).toBe(0);
  });

  expect(view.getAllByText(englishMessages.session.expired)).toHaveLength(1);
  expect(saves).toEqual([401]);
  expect(view.getByLabelText("Name")).toHaveProperty("value", "Test contact");
  stopNotice();
});

test("returning through another sign-in leaves an unsaved form in its tab", async () => {
  answer = () =>
    Response.json(
      { code: "organization_sign_in_required", message: "Sign in again" },
      { status: 403 },
    );
  const open = spyOn(window, "open").mockReturnValue(null);
  const { save, stopNotice, typeName, view } = renderForm({ signedIn: true });
  typeName("Test contact");
  await save();
  fireEvent.click(view.getByText(englishMessages.session.signIn));
  expect(open.mock.calls.at(0)?.slice(0, 2)).toEqual([
    `/auth?reauth=1&redirectTo=${encodeURIComponent("/contacts?tab=people")}`,
    "_blank",
  ]);
  expect(view.getByLabelText("Name")).toHaveProperty("value", "Test contact");
  expect(requests).toBe(1);
  stopNotice();
});

test("the sign-in action opens the way back in a new tab and runs nothing", async () => {
  const open = spyOn(window, "open").mockReturnValue(null);
  const { save, stopNotice, typeName, view } = renderForm({ signedIn: true });
  typeName("Test contact");
  await save();

  fireEvent.click(view.getByText(englishMessages.session.signIn));

  expect(open).toHaveBeenCalledTimes(1);
  expect(open.mock.calls.at(0)?.slice(0, 2)).toEqual([
    `/auth?redirectTo=${encodeURIComponent("/contacts?tab=people")}`,
    "_blank",
  ]);
  expect(view.getByLabelText("Name")).toHaveProperty("value", "Test contact");
  expect(requests).toBe(1);
  stopNotice();
});

test("a member's session read clears the notice and saving is left to the person", async () => {
  const { queryClient, save, stopNotice, view } = renderForm({
    signedIn: true,
  });
  await save();

  await act(async () => {
    queryClient.setQueryData(sessionOptions.queryKey, MEMBER_SESSION);
  });

  await waitFor(() => {
    expect(view.queryByText(englishMessages.session.signIn) === null).toBe(
      true,
    );
  });
  expect(requests).toBe(1);
  stopNotice();
});

test("a session read that comes back empty leaves the notice available", async () => {
  const { queryClient, save, stopNotice, view } = renderForm({
    signedIn: true,
  });

  await act(async () => {
    queryClient.setQueryData(sessionOptions.queryKey, null);
  });
  await save();

  expect(view.getAllByText(englishMessages.session.expired)).toHaveLength(1);
  stopNotice();
});

const readWithEndedSession = async (
  queryClient: ReturnType<typeof createAppQueryClient>,
) => {
  await act(async () => {
    const read = await Result.tryPromise(
      async () =>
        await queryClient.query({
          queryKey: ["ended-session-read"],
          queryFn: async () =>
            await Promise.reject(
              new APIError({
                code: "permission_denied",
                message: "Sign in to continue.",
                status: 401,
              }),
            ),
        }),
    );
    expect(Result.isError(read)).toBe(true);
  });
};

test("a failed read of an expired session shows the notice", async () => {
  const { queryClient, stopNotice, view } = renderForm({ signedIn: true });

  await readWithEndedSession(queryClient);
  await readWithEndedSession(queryClient);

  expect(view.getAllByText(englishMessages.session.expired)).toHaveLength(1);
  stopNotice();
});

test("a visitor's refused read shows no session notice", async () => {
  const { queryClient, stopNotice, view } = renderForm({ signedIn: false });

  await readWithEndedSession(queryClient);

  expect(view.queryByText(englishMessages.session.expired)).toBeNull();
  stopNotice();
});

test("a visitor who never signed in gets the plain message, no session notice", async () => {
  const { save, stopNotice, view } = renderForm({ signedIn: false });

  await save();

  expect(view.queryByText(englishMessages.session.expired)).toBeNull();
  expect(view.getByText(englishMessages.errors.api.unauthorized)).toBeTruthy();
  stopNotice();
});

test("a 401 that refuses something else is not an expired session", async () => {
  answer = () =>
    Response.json(
      { code: "INVALID_EMAIL_OR_PASSWORD", message: "Wrong password." },
      { status: 401 },
    );
  const { save, stopNotice, view } = renderForm({ signedIn: true });

  await save();

  expect(view.queryByText(englishMessages.session.expired)).toBeNull();
  expect(view.getByText(englishMessages.errors.actionFailed)).toBeTruthy();
  stopNotice();
});
