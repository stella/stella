import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
} from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED,
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts" });

const SHOWN = { id: "org_1", name: "Novak Legal" };
const OTHER = { id: "org_2", name: "Other Office" };
const TYPED = "Test contact";

const sessionIn = (activeOrganizationId: string) => ({
  ...MEMBER_SESSION,
  session: { ...MEMBER_SESSION.session, activeOrganizationId },
});

/** How the server answers the request to open the page's organization. */
type SwitchAnswer = "opened" | "not-a-member" | "session-ended" | "lost";

/** The browser's one session and what the server was asked to do in it. */
const server = {
  open: SHOWN.id,
  switchAnswer: "opened" satisfies SwitchAnswer as SwitchAnswer,
  saved: [] as string[],
  switches: [] as unknown[],
};

const answerSwitch = async (request: Request): Promise<Response> => {
  server.switches.push(await request.json());
  switch (server.switchAnswer) {
    case "opened":
      server.open = SHOWN.id;
      return Response.json(SHOWN);
    case "not-a-member":
      return Response.json(
        {
          code: "YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION",
          message: "Refused",
        },
        { status: 403 },
      );
    case "session-ended":
      return Response.json(
        { code: "permission_denied", message: "Sign in to continue." },
        { status: 401, headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED } },
      );
    case "lost":
      throw new TypeError("Failed to fetch");
    default:
      server.switchAnswer satisfies never;
      return panic("Unknown answer");
  }
};

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    switch (pathname) {
      case "/api/auth/get-session":
        return Response.json(sessionIn(server.open));
      case "/api/auth/organization/set-active":
        return await answerSwitch(request);
      case "/v1/contacts":
        if (request.headers.get(PAGE_ORGANIZATION_HEADER) !== server.open) {
          return Response.json(
            { code: PAGE_MEMBER_CHANGED_CODE, message: "Refused" },
            {
              status: 412,
              headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE },
            },
          );
        }
        server.saved.push(server.open);
        return Response.json({ id: "contact-1" });
      default:
        throw new TypeError(`Unexpected request: ${pathname}`);
    }
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { leaveHeldPage } = await import("@/lib/account/page-hold");
const { installPageHold } = await import("@/lib/account/page-hold-install");
const { setPageMember } = await import("@/lib/account/page-member");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { useCreateContact } = await import("@/lib/contacts/mutations");
const { installPageHeldNotice } =
  await import("@/lib/errors/page-held-install");
const { installSessionExpiredNotice } =
  await import("@/lib/errors/session-expired-install");
const { organizationListOptions } = await import("@/lib/organization/queries");
const { createAppQueryClient } = await import("@/lib/react-query");
const { installSessionCacheGuard } = await import("@/lib/session-cache-guard");

const texts = messages.session.otherOrganization;
const WAY_BACK = texts.unsavedUntilSwitchBack.replace(
  "{organization}",
  () => SHOWN.name,
);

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
      <button type="submit">{messages.common.save}</button>
    </form>
  );
};

let uninstall: (() => void)[] = [];

afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  for (const remove of uninstall) {
    remove();
  }
  uninstall = [];
  setPageMember(null);
  server.open = SHOWN.id;
  server.switchAnswer = "opened";
  server.saved = [];
  server.switches = [];
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type OpenFormOptions = { organizations?: (typeof SHOWN)[] };

/** The form of the shown organization, with a name typed into it. */
const openForm = ({ organizations = [SHOWN, OTHER] }: OpenFormOptions = {}) => {
  const queryClient = createAppQueryClient();
  queryClient.setQueryData(sessionOptions.queryKey, sessionIn(SHOWN.id));
  if (organizations.length > 0) {
    queryClient.setQueryData(
      organizationListOptions(MEMBER_SESSION.user.id).queryKey,
      organizations.map((organization) => ({
        ...organization,
        slug: organization.id,
        createdAt: MEMBER_SESSION.user.createdAt,
      })),
    );
  }
  uninstall = [
    installSessionCacheGuard(queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: () => undefined,
      reloadDocumentAt: () => undefined,
    }),
    installSessionExpiredNotice(queryClient),
    installPageHold(queryClient, { isAuthFlowPage: () => false }),
    installPageHeldNotice(queryClient),
  ];
  render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <ContactForm />
        <ToastProvider closeLabel="Close notification" />
      </IntlProvider>
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: TYPED } });
  const save = async () => {
    fireEvent.click(screen.getByText(messages.common.save));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  };
  return { save };
};

const switchBack = () => fireEvent.click(screen.getByText(texts.switchBack));

const expectTypedText = () =>
  expect(screen.getByLabelText("Name")).toHaveProperty("value", TYPED);

const expectNoNotice = async () => {
  await waitFor(() =>
    expect(screen.queryByText(texts.title) === null).toBe(true),
  );
};

test("a refused save shows one notice that names the way back", async () => {
  const { save } = openForm();
  server.open = OTHER.id;

  await save();
  await save();

  expect(screen.getAllByText(texts.title)).toHaveLength(1);
  expect(screen.getAllByText(WAY_BACK)).toHaveLength(1);
  expect(screen.queryByText(messages.errors.actionFailed)).toBeNull();
  expect(
    screen.queryByText(messages.admin.leaveRefusedOrganizationChanged),
  ).toBeNull();
  expectTypedText();
  expect(server.saved).toEqual([]);
});

test("switching back saves nothing by itself, and the next save takes the same text", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  await save();

  switchBack();
  await expectNoNotice();

  expect(server.switches).toEqual([{ organizationId: SHOWN.id }]);
  expect(server.saved).toEqual([]);
  expectTypedText();
  await save();
  expect(server.saved).toEqual([SHOWN.id]);
  expect(screen.queryByText(texts.title)).toBeNull();
});

test("a notice the person closed comes back with the next refused save", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  await save();
  await act(async () => stellaToast.dismiss());
  await expectNoNotice();

  await save();

  expect(screen.getByText(WAY_BACK)).toBeDefined();
});

test("a refused way back is no longer offered, and what was typed stays", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  server.switchAnswer = "not-a-member";
  await save();

  switchBack();
  await screen.findByText(texts.unsaved);

  const expectNoWayBack = () => {
    expect(screen.getByText(texts.title)).toBeDefined();
    expect(screen.queryByText(WAY_BACK)).toBeNull();
    expect(screen.queryByText(texts.switchBack)).toBeNull();
    expectTypedText();
  };
  expectNoWayBack();
  await save();
  expectNoWayBack();
  expect(server.switches).toHaveLength(1);
});

test("a session that ended meanwhile asks to sign in first", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  server.switchAnswer = "session-ended";
  await save();

  switchBack();
  await screen.findByText(messages.session.expired);
  await expectNoNotice();
  expectTypedText();

  // Signed in again, the page offers the way back with its next refused save.
  await save();
  expect(screen.getByText(WAY_BACK)).toBeDefined();
});

test("a way back that got no answer can be tried again", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  server.switchAnswer = "lost";
  await save();

  switchBack();
  await waitFor(() => expect(server.switches).toHaveLength(1));
  await screen.findByText(messages.errors.actionFailed);
  expect(screen.getByText(WAY_BACK)).toBeDefined();

  server.switchAnswer = "opened";
  switchBack();
  await expectNoNotice();
  await save();
  expect(server.saved).toEqual([SHOWN.id]);
});

test("a page that does not know its organization's name still offers the way back", async () => {
  const { save } = openForm({ organizations: [] });
  server.open = OTHER.id;
  await save();

  expect(screen.getByText(texts.unsaved)).toBeDefined();
  switchBack();
  await expectNoNotice();
  await save();
  expect(server.saved).toEqual([SHOWN.id]);
});

test("the notice goes with the page", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  await save();

  act(() => leaveHeldPage());

  await expectNoNotice();
});
