import { type ReactNode, Suspense, useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import {
  PAGE_MEMBER_CHANGED_CODE,
  PAGE_ORGANIZATION_HEADER,
} from "@stll/api-contract/page-member";
import {
  SESSION_REFUSED,
  SESSION_REFUSED_FOR_PAGE,
  SESSION_REFUSED_HEADER,
} from "@stll/api-contract/session-refusal";
import {
  ORGANIZATION_SIGN_IN_HEADER,
  ORGANIZATION_SIGN_IN_REQUIRED_CODE,
  SSO_SIGN_IN_REQUIRED_CODE,
} from "@stll/api-contract/sso-entry";
import { WEB_ROOT_SIGNED_IN_PATH } from "@stll/api-contract/web-root";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";

import { findPageNotice } from "@/__fixtures__/page-notice";
import messages from "@/i18n/langs/en.json" with { type: "json" };
import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";
import { testPageHost } from "@/lib/account/page-document.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/contacts" });

const SHOWN = { id: "org_1", name: "Novak Legal" };
const OTHER = { id: "org_2", name: "Other Office" };
const TYPED = "Test contact";
const threadReads: (string | null)[] = [];

const sessionIn = (
  activeOrganizationId: string | null,
  id = MEMBER_SESSION.session.id,
) => ({
  ...MEMBER_SESSION,
  session: { ...MEMBER_SESSION.session, activeOrganizationId, id },
});

/** How the server answers the request to open the page's organization. */
type SwitchAnswer =
  "opened" | "company" | "not-a-member" | "session-ended" | "lost";

/** The browser's one session and what the server was asked to do in it. */
let contactAnswer: Promise<undefined> | null = null;
let listResponse: Promise<Response> | null = null;
const server = {
  /** Null once the person has no organization open. */
  open: SHOWN.id as string | null,
  signedOut: false,
  anotherPerson: false,
  navigationReads: 0,
  needsCompany: false,
  sessionId: MEMBER_SESSION.session.id,
  contacts: new Map<string | null, unknown>(),
  expired: false,
  gate: undefined as Promise<void> | undefined,
  switchAnswer: "opened" satisfies SwitchAnswer as SwitchAnswer,
  saved: [] as (string | null)[],
  switches: [] as unknown[],
};

const answerSwitch = async (request: Request): Promise<Response> => {
  server.switches.push(await request.json());
  await server.gate;
  switch (server.switchAnswer) {
    case "opened":
      server.open = SHOWN.id;
      return Response.json(SHOWN);
    case "company":
      return Response.json(
        { code: ORGANIZATION_SIGN_IN_REQUIRED_CODE, message: "Sign in again" },
        { status: 403 },
      );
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
      case `/v1/chat/threads/${threadRef.threadId}/messages`: {
        threadReads.push(request.headers.get(PAGE_ORGANIZATION_HEADER));
        const content =
          threadReads.length === 1 ? "First part" : "First part and conclusion";
        return Response.json({
          ...buildThreadData(),
          threadRevision: String(threadReads.length),
          messages: [
            {
              id: "answer",
              role: "assistant",
              createdAt: "2026-03-16T00:00:00.000Z",
              parts: [{ type: "text", content }],
            },
          ],
        });
      }
      case "/api/auth/get-session":
        if (server.signedOut) {
          return Response.json(null);
        }
        return Response.json(
          server.anotherPerson
            ? {
                user: { ...MEMBER_SESSION.user, id: "different" },
                session: {
                  ...MEMBER_SESSION.session,
                  userId: "different",
                  activeOrganizationId: null,
                },
              }
            : sessionIn(server.open, server.sessionId),
        );
      case "/v1/workspaces/navigation":
        server.navigationReads += 1;
        return Response.json(
          { code: "permission_denied", message: "Sign in to continue." },
          {
            status: 401,
            headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED },
          },
        );
      case "/api/auth/organization/set-active":
        return await answerSwitch(request);
      case "/api/auth/organization/list":
        if (listResponse) {
          return await listResponse;
        }
        return Response.json([OTHER], {
          headers: { [ORGANIZATION_SIGN_IN_HEADER]: "company" },
        });
      case "/v1/contacts":
        if (server.expired) {
          return Response.json(
            { code: "permission_denied", message: "Sign in to continue." },
            { status: 401 },
          );
        }
        if (request.headers.get(PAGE_ORGANIZATION_HEADER) !== server.open) {
          return Response.json(
            { code: PAGE_MEMBER_CHANGED_CODE, message: "Refused" },
            {
              status: 412,
              headers: { [SESSION_REFUSED_HEADER]: SESSION_REFUSED_FOR_PAGE },
            },
          );
        }
        if (server.needsCompany) {
          return Response.json(
            {
              code: SSO_SIGN_IN_REQUIRED_CODE,
              message: "Organization sign-in required",
            },
            { status: 403 },
          );
        }
        server.contacts.set(server.open, await request.json());
        server.saved.push(server.open);
        await contactAnswer;
        return Response.json({ id: "contact-1" });
      default:
        throw new TypeError(`Unexpected request: ${pathname}`);
    }
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClientProvider, useSuspenseQuery } =
  await import("@tanstack/react-query");
const { CLOUD_CHAT_SURFACE } =
  await import("@/__fixtures__/chat-surface-context");
const { UnconfirmedDocumentNotice } =
  await import("@/components/docx/kept-document-notice");
const { useChatThreadRuntime } =
  await import("@/features/chat/hooks/use-chat-thread-runtime");
const { __resetChatRequestStateForTests } =
  await import("@/features/chat/chat-runtime-registry");
const { buildThreadData, threadRef } =
  await import("@/features/chat/member-wait-test-fixtures");
const { chatThreadOptions } = await import("@/features/chat/queries");
const { DialogTranslations } = await import("@/i18n/provider");
const { IntlProvider } = await import("use-intl");
const { Dialog, DialogPopup, DialogTitle, DialogFooter, DialogClose } =
  await import("@stll/ui/dialog");
const {
  AlertDialog,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogFooter,
  AlertDialogClose,
} = await import("@stll/ui/alert-dialog");
const { Sheet, SheetPopup, SheetTitle, SheetFooter, SheetClose } =
  await import("@stll/ui/sheet");
const { within } = await import("@testing-library/react");
const { PageNoticeSlot } = await import("@/features/session/page-notice-slot");
const { ToastProvider, stellaToast } = await import("@stll/ui/toast");
const { isTypedTextHeld } = await import("@/hooks/typed-text");
const { Form } = await import("@stll/ui/form");
const { leavePhase, registerOpenWorkQuestion } =
  await import("@/hooks/open-work");
const { OpenWorkQuestionHost } =
  await import("@/routes/-open-work-question-host");
const { holdUnsavedWork } = await import("@/hooks/use-unsaved-work");
const { leaveOpenWork, settleBeforeSessionChange } =
  await import("@/hooks/settle-open-work");
const { isDocumentEnding, leaveHeldPage, settlePageRefusal } =
  await import("@/lib/account/page-document");
const { claimPageForSession, installPageDocument } =
  await import("@/lib/account/page-document-install");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { useCreateContact } = await import("@/lib/contacts/mutations");
const { showPageHeldNotice } = await import("@/lib/errors/page-held");
const { installPageHeldNotice } =
  await import("@/lib/errors/page-held-install");
const { installSessionExpiredNotice } =
  await import("@/lib/errors/session-expired-install");
const { organizationListOptions } =
  await import("@/lib/organization/list-options");
const { workspacesNavigationOptions } =
  await import("@/lib/workspaces/queries");
const { createAppQueryClient } = await import("@/lib/react-query");
const { installSessionCacheGuard } = await import("@/lib/session-cache-guard");

const texts = messages.session.otherOrganization;
const WAY_BACK = texts.unsavedUntilSwitchBack.replace(
  "{organization}",
  () => SHOWN.name,
);

const STILL_SHOWN = texts.stillShown.replace(
  "{organization}",
  () => SHOWN.name,
);
const CONTINUE = texts.continueIn.replace("{organization}", () => OTHER.name);

const ContactForm = () => {
  const createContact = useCreateContact();
  const [stored, setStored] = useState("");
  const [open, setOpen] = useState(true);
  const [displayName, setDisplayName] = useState("");
  return (
    <DialogTranslations>
      <Dialog open={open}>
        <Form
          dirty={displayName !== stored}
          onSubmit={(event) => {
            event.preventDefault();
            createContact.mutate(
              { type: "person", displayName },
              { onSuccess: () => setStored(displayName) },
            );
          }}
        >
          <input
            aria-label="Name"
            dir="ltr"
            onChange={(event) => setDisplayName(event.target.value)}
            value={displayName}
          />
          <button type="button" onClick={() => setOpen(false)}>
            {messages.common.cancel}
          </button>
          <button type="submit">{messages.common.save}</button>
        </Form>
      </Dialog>
    </DialogTranslations>
  );
};

let uninstall: (() => void)[] = [];
/** The documents the page asked for. */
let opened: string[] = [];

afterEach(async () => {
  await act(async () => stellaToast.dismiss());
  cleanup();
  await leaveOpenWork(async () => await Promise.resolve());
  for (const remove of uninstall) {
    remove();
  }
  uninstall = [];
  opened = [];
  server.open = SHOWN.id;
  server.signedOut = false;
  server.anotherPerson = false;
  server.navigationReads = 0;
  server.needsCompany = false;
  server.sessionId = MEMBER_SESSION.session.id;
  server.contacts.clear();
  listResponse = null;
  contactAnswer = null;
  server.switchAnswer = "opened";
  server.expired = false;
  server.saved = [];
  threadReads.length = 0;
  server.switches = [];
  server.gate = undefined;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type OpenFormOptions = {
  question?: boolean;
  modal?: "dialog" | "sheet" | "alertdialog";
  organizations?: (typeof SHOWN)[];
  notice?: Parameters<typeof installPageHeldNotice>[1];
};

const FirstDialog = ({
  modal,
  children,
}: {
  modal: NonNullable<OpenFormOptions["modal"]>;
  children?: ReactNode;
}) => (
  <>
    {modal === "dialog" && (
      <Dialog defaultOpen>
        <DialogPopup showCloseButton={false}>
          <DialogTitle>{TYPED}</DialogTitle>
          {children}
          <DialogFooter>
            <DialogClose>{messages.common.close}</DialogClose>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    )}
    {modal === "sheet" && (
      <Sheet defaultOpen>
        <SheetPopup showCloseButton={false}>
          <SheetTitle>{TYPED}</SheetTitle>
          {children}
          <SheetFooter>
            <SheetClose>{messages.common.close}</SheetClose>
          </SheetFooter>
        </SheetPopup>
      </Sheet>
    )}
    {modal === "alertdialog" && (
      <AlertDialog defaultOpen>
        <AlertDialogPopup>
          <AlertDialogTitle>{TYPED}</AlertDialogTitle>
          {children}
          <AlertDialogFooter>
            <AlertDialogClose>{messages.common.close}</AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    )}
  </>
);

/** The form of the shown organization, with a name typed into it. */
const openForm = ({
  question = true,
  organizations = [SHOWN, OTHER],
  notice,
  modal,
}: OpenFormOptions = {}) => {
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
  const reload = mock(() => undefined);
  uninstall = [
    installSessionCacheGuard(queryClient, {
      isAuthFlowPage: () => false,
      reloadDocument: reload,
      reloadDocumentAt: reload,
    }),
    installSessionExpiredNotice(queryClient),
    installPageDocument(
      queryClient,
      testPageHost({
        openDocument: async (href) => {
          await Promise.resolve();
          opened.push(href);
        },
        isTypedTextHeld,
      }),
    ),
    installPageHeldNotice(queryClient, notice),
  ];
  claimPageForSession(queryClient);
  const { unmount } = render(
    <QueryClientProvider client={queryClient}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {modal && (
          <FirstDialog modal={modal}>
            <ContactForm />
          </FirstDialog>
        )}
        {!modal && <ContactForm />}
        <PageNoticeSlot />
        {question && <OpenWorkQuestionHost />}
        <ToastProvider closeLabel="Close notification" />
      </IntlProvider>
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: TYPED } });
  const save = async () => {
    fireEvent.click(screen.getByText(messages.common.save));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  };
  const readSession = async () => {
    await act(
      async () => await queryClient.query({ ...sessionOptions, staleTime: 0 }),
    );
  };
  const expectStored = () => {
    expect(server.contacts.get(SHOWN.id)).toMatchObject({ displayName: TYPED });
    expect(server.contacts.has(OTHER.id)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  };
  return { queryClient, readSession, save, expectStored, unmount };
};

// The notice appears before its actions and organization names load.
const switchBack = async () =>
  fireEvent.click(
    await screen.findByRole("button", { name: texts.switchBack }),
  );

const expectTypedText = () =>
  expect(screen.getByLabelText("Name")).toHaveProperty("value", TYPED);

const expectNoNotice = async () => {
  await waitFor(() =>
    expect(screen.queryByText(texts.title) === null).toBe(true),
  );
};

test("a dialog releases its hold on clearing or closing", () => {
  const view = (open: boolean, dirty: boolean) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <DialogTranslations>
        <Dialog open={open}>
          <Form dirty={dirty} />
        </Dialog>
      </DialogTranslations>
    </IntlProvider>
  );
  const { rerender } = render(view(true, true));
  expect(isTypedTextHeld()).toBe(true);
  rerender(view(true, false));
  expect(isTypedTextHeld()).toBe(false);
  rerender(view(true, true));
  expect(isTypedTextHeld()).toBe(true);
  rerender(view(false, true));
  expect(isTypedTextHeld()).toBe(false);
});

test("a refused save shows one notice that names the way back", async () => {
  const { save } = openForm();
  server.open = OTHER.id;

  await save();
  await findPageNotice(screen, WAY_BACK);
  await save();

  expect(screen.getAllByText(texts.title)).toHaveLength(1);
  expect(screen.getAllByText(WAY_BACK)).toHaveLength(1);
  expect(screen.queryByText(messages.errors.actionFailed)).toBeNull();
  expectTypedText();
  expect(server.saved).toEqual([]);
});

const OpenThread = () => {
  const surface = {
    activeOrganizationId: SHOWN.id,
    context: {
      ...CLOUD_CHAT_SURFACE,
      allowMissingThread: true,
      getContextMatterIds: () => [],
    },
    key: threadRef,
  };
  const { data } = useSuspenseQuery(chatThreadOptions(surface));
  const runtime = useChatThreadRuntime({ ...surface, data });
  const part = runtime.getSnapshot().messages.at(-1)?.parts.at(0);
  return <p>{part?.type === "text" ? part.content : null}</p>;
};

test.each(["button", "other tab"])(
  "a return through the %s reads the open chat again",
  async (via) => {
    const { queryClient, readSession } = openForm();
    uninstall.push(__resetChatRequestStateForTests);
    render(
      <QueryClientProvider client={queryClient}>
        <Suspense>
          <OpenThread />
        </Suspense>
      </QueryClientProvider>,
    );
    await screen.findByText("First part");
    server.open = OTHER.id;
    await readSession();
    await findPageNotice(screen, STILL_SHOWN);
    expect(threadReads).toEqual([SHOWN.id]);
    if (via === "button") {
      await switchBack();
    } else {
      server.open = SHOWN.id;
      await readSession();
    }
    await expectNoNotice();
    await screen.findByText("First part and conclusion");
    expect(threadReads).toEqual([SHOWN.id, SHOWN.id]);
  },
);

test("switching back saves nothing by itself, and the next save takes the same text", async () => {
  const { save, expectStored } = openForm();
  server.open = OTHER.id;
  await save();

  await switchBack();
  await expectNoNotice();

  expect(server.switches).toEqual([{ organizationId: SHOWN.id }]);
  expect(server.saved).toEqual([]);
  expectTypedText();
  await save();
  expect(server.saved).toEqual([SHOWN.id]);
  expectStored();
  expect(screen.queryByText(texts.title)).toBeNull();
});

test("the original page keeps its text while the member signs back in through its organization", async () => {
  const open = spyOn(window, "open").mockReturnValue(null);
  try {
    const { save, readSession, expectStored } = openForm();
    server.sessionId = "independent";
    server.open = null;
    await readSession();
    expectTypedText();
    server.open = OTHER.id;
    await readSession();
    await save();
    expect(server.saved).toEqual([]);
    await switchBack();
    await expectNoNotice();
    expect(server.open).toBe(SHOWN.id);
    server.needsCompany = true;
    await save();
    fireEvent.click(await screen.findByText(messages.session.signIn));
    expect(open.mock.calls.at(0)?.slice(0, 2)).toEqual([
      "/auth?sso=required&redirectTo=%2Fcontacts",
      "_blank",
    ]);
    expectTypedText();
    expect(server.saved).toEqual([]);
    server.needsCompany = false;
    server.sessionId = "back-through-A";
    await readSession();
    expectTypedText();
    await save();
    expect(server.saved).toEqual([SHOWN.id]);
    expectStored();
  } finally {
    open.mockRestore();
  }
});

test("the other company's session cannot switch back, so the page names its original organization for sign-in", async () => {
  const open = spyOn(window, "open").mockReturnValue(null);
  try {
    const { save, readSession, expectStored } = openForm({
      organizations: [SHOWN],
    });
    server.sessionId = "company-B";
    server.open = OTHER.id;
    server.switchAnswer = "company";
    await readSession();
    await save();
    await screen.findByRole("button", { name: CONTINUE });
    await switchBack();
    await screen.findByText(
      texts.signInToSave.replaceAll("{organization}", () => SHOWN.name),
    );
    fireEvent.click(screen.getByText(messages.session.signIn));
    expect(open.mock.calls.at(0)?.slice(0, 2)).toEqual([
      "/auth?reauth=1&redirectTo=%2Fcontacts",
      "_blank",
    ]);
    expectTypedText();
    expect(server.saved).toEqual([]);
    server.open = SHOWN.id;
    server.sessionId = "company-A";
    await readSession();
    expectTypedText();
    await save();
    expect(server.saved).toEqual([SHOWN.id]);
    expectStored();
  } finally {
    open.mockRestore();
  }
});

test("a late list cannot remove sign-in when the original name is missing", async () => {
  const list = Promise.withResolvers<Response>();
  listResponse = list.promise;
  const { save } = openForm({ organizations: [] });
  server.open = OTHER.id;
  server.switchAnswer = "company";
  await save();
  fireEvent.click(await screen.findByText(texts.switchBack));
  await screen.findByText(texts.signInToSaveUnnamed);
  await act(async () => {
    list.resolve(Response.json([OTHER]));
    await list.promise;
  });
  expect(screen.queryByText(texts.switchBack)).toBeNull();
  expect(screen.getByText(messages.session.signIn)).toBeTruthy();
  expectTypedText();
});

test("the page notice stays when transient notifications are dismissed", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  await save();
  await findPageNotice(screen, WAY_BACK);
  await act(async () => stellaToast.dismiss());
  expect(screen.getAllByText(WAY_BACK)).toHaveLength(1);

  await save();

  await findPageNotice(screen, WAY_BACK);
});

test("a refused way back is no longer offered, and what was typed stays", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  server.switchAnswer = "not-a-member";
  await save();

  await switchBack();
  await findPageNotice(screen, texts.unsaved);

  const expectNoWayBack = () => {
    expect(screen.getByText(texts.title)).toBeDefined();
    expect(screen.queryByText(WAY_BACK)).toBeNull();
    expect(screen.queryByText(texts.switchBack)).toBeNull();
    expectTypedText();
  };
  expectNoWayBack();
  await act(async () => {
    await settlePageRefusal("send");
  });
  await findPageNotice(screen, texts.notSent);
  expectNoWayBack();
  await save();
  expectNoWayBack();
  expect(server.switches).toHaveLength(1);
});

test("another refused action cannot restart a pending switch", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  const gate = Promise.withResolvers<undefined>();
  server.gate = gate.promise;
  await save();
  await switchBack();
  try {
    await waitFor(() => expect(server.switches).toHaveLength(1));
    // A late organization lookup replaces the notice while the switch waits.
    await act(async () => {
      showPageHeldNotice({
        reason: "send-refused",
        organizationName: SHOWN.name,
        switchBack: () => {
          throw new Error("Repeated switch");
        },
        continueInOther: null,
      });
    });
    await findPageNotice(screen, texts.notSent);
    const retry = await screen.findByRole("button", { name: texts.switchBack });
    expect(retry.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(retry);
    expect(server.switches).toHaveLength(1);
  } finally {
    gate.resolve(undefined);
  }
  await expectNoNotice();
  expectTypedText();
});

test("a session that ended meanwhile asks to sign in first", async () => {
  const { save, readSession } = openForm();
  server.open = OTHER.id;
  server.switchAnswer = "session-ended";
  await save();

  await switchBack();
  await findPageNotice(screen, messages.session.expired);
  await expectNoNotice();
  expectTypedText();

  // A refused save alone does not confirm a new session.
  await save();
  await expectNoNotice();
  expect(screen.getByText(messages.session.expired)).toBeDefined();
  // A fresh member read after sign-in lifts the session notice.
  await readSession();
  await save();
  await findPageNotice(screen, WAY_BACK);
});

test("a way back that got no answer can be tried again", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  server.switchAnswer = "lost";
  await save();

  await switchBack();
  await waitFor(() => expect(server.switches).toHaveLength(1));
  await screen.findByText(texts.switchBackFailed);
  await findPageNotice(screen, WAY_BACK);

  server.switchAnswer = "opened";
  server.expired = false;
  await switchBack();
  await expectNoNotice();
  await save();
  expect(server.saved).toEqual([SHOWN.id]);
});

test("Switch back keeps focus and a press while the other name arrives", async () => {
  const list = Promise.withResolvers<Response>();
  listResponse = list.promise;
  const { save } = openForm({ organizations: [] });
  server.open = OTHER.id;
  await save();
  const back = await screen.findByRole("button", { name: texts.switchBack });
  back.focus();
  expect(document.activeElement).toBe(back);
  fireEvent.pointerDown(back);

  await act(async () => {
    list.resolve(Response.json([OTHER]));
    await list.promise;
  });
  await screen.findByRole("button", { name: CONTINUE });
  expect(screen.getByRole("button", { name: texts.switchBack })).toBe(back);
  expect(document.activeElement).toBe(back);
  fireEvent.pointerUp(back);
  fireEvent.click(back);
  await expectNoNotice();
  expect(server.switches).toEqual([{ organizationId: SHOWN.id }]);
  expectTypedText();
});

test("a page that does not know its organization's name still offers the way back", async () => {
  const { save } = openForm({ organizations: [] });
  server.open = OTHER.id;
  await save();

  await findPageNotice(screen, texts.unsaved);
  await switchBack();
  await expectNoNotice();
  await save();
  expect(server.saved).toEqual([SHOWN.id]);
});

/** Ways on whose first loads fail, and how often they were asked for. */
const failingLoads = (failures: number) => {
  let loads = 0;
  return {
    count: () => loads,
    notice: {
      loadWaysOn: async () => {
        loads += 1;
        return loads <= failures
          ? await Promise.reject(new TypeError("The connection was lost"))
          : await import("@/lib/errors/page-held-ways-on");
      },
    },
  };
};

test("ways on that could not be loaded are asked for once more by themselves", async () => {
  const ways = failingLoads(1);
  const { save } = openForm({ notice: ways.notice });
  server.open = OTHER.id;
  await save();
  const notice = await findPageNotice(screen, texts.unsaved);
  expect(notice.textContent).toContain(texts.title);
  expect(screen.queryByText(texts.switchBack)).toBeNull();

  await screen.findByText(texts.switchBack);
  await findPageNotice(screen, WAY_BACK);
  expect(ways.count()).toBe(2);
  expectTypedText();
});

test("ways on that could not be loaded twice come when the person is back on the page", async () => {
  const ways = failingLoads(2);
  const { save } = openForm({ notice: ways.notice });
  server.open = OTHER.id;
  await save();
  await findPageNotice(screen, texts.unsaved);
  await waitFor(() => expect(ways.count()).toBe(2));
  expect(screen.queryByText(texts.switchBack)).toBeNull();

  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await findPageNotice(screen, WAY_BACK);
  await switchBack();
  await expectNoNotice();
  expect(server.switches).toEqual([{ organizationId: SHOWN.id }]);
  expectTypedText();
});

test("the notice goes with the page", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  await save();
  await findPageNotice(screen, WAY_BACK);

  act(() => leaveHeldPage());

  await expectNoNotice();
});

test("a page nothing was saved on says whose it still is", async () => {
  const { readSession, save } = openForm();
  server.open = OTHER.id;
  await readSession();

  await findPageNotice(screen, STILL_SHOWN);
  expect(screen.queryByText(WAY_BACK)).toBeNull();
  expectTypedText();

  await save();
  await findPageNotice(screen, WAY_BACK);
  expect(screen.queryByText(STILL_SHOWN)).toBeNull();
  expectTypedText();
});

const continueFrom = async (label: string) => {
  const button = await screen.findByRole("button", { name: label });
  await act(async () => fireEvent.click(button));
};

test("continuing after a refused switch asks before leaving the typed contact", async () => {
  const { save } = openForm();
  server.open = OTHER.id;
  server.switchAnswer = "not-a-member";
  await save();
  await screen.findByText(WAY_BACK);
  await switchBack();
  await screen.findByText(texts.unsaved);
  expect(screen.queryByText(texts.switchBack)).toBeNull();

  await continueFrom(CONTINUE);
  const asked = await screen.findByRole("alertdialog");
  expect(asked.textContent).not.toContain(texts.title);
  expect(opened).toEqual([]);
  await continueFrom(messages.common.goBackToEditing);
  await screen.findByRole("button", { name: CONTINUE });
  expect(opened).toEqual([]);
  expect(server.switches).toEqual([{ organizationId: SHOWN.id }]);
  expect(server.saved).toEqual([]);
  expectTypedText();
});

const destinations = [
  { goal: "B", target: OTHER.id, button: CONTINUE },
  { goal: "selection", target: null, button: messages.onboarding.continue },
];
test.each(
  destinations.flatMap((destination) => [
    { ...destination, answer: messages.common.goBackToEditing },
    { ...destination, answer: messages.common.leaveUnsavedAction },
  ]),
)(
  "continuing to $goal asks once about the open dialog before $answer",
  async ({ target, button, answer }) => {
    const { readSession, unmount } = openForm();
    server.open = target;
    await readSession();
    if (target !== null) {
      const proceed = await screen.findByRole("button", { name: CONTINUE });
      const primary = screen.getByRole("button", { name: texts.switchBack });
      const buttons = screen.getAllByRole("button");
      // The keyboard reaches the way back before the way out.
      expect(buttons.indexOf(primary)).toBeLessThan(buttons.indexOf(proceed));
    }
    await continueFrom(button);
    await waitFor(() =>
      expect(opened.length > 0 || screen.queryByText(answer) !== null).toBe(
        true,
      ),
    );
    expect(opened).toEqual([]);
    expect(screen.getAllByRole("alertdialog")).toHaveLength(1);
    await continueFrom(answer);
    if (answer === messages.common.goBackToEditing) {
      await screen.findByRole("button", { name: button });
      if (target !== null) {
        await findPageNotice(screen, STILL_SHOWN);
      }
      expect(opened).toEqual([]);
      expectTypedText();
      fireEvent.change(screen.getByLabelText("Name"), {
        target: { value: "Edited" },
      });
      expect(screen.getByLabelText("Name")).toHaveProperty("value", "Edited");
      return;
    }
    await waitFor(() => expect(opened).toEqual([WEB_ROOT_SIGNED_IN_PATH]));
    expect(server.switches).toEqual([]);
    unmount();
    expect(isTypedTextHeld()).toBe(false);
  },
);

test("a return during a write cancels departure and a later Continue asks anew", async () => {
  const { readSession } = openForm();
  const answer = Promise.withResolvers<undefined>();
  contactAnswer = answer.promise;
  fireEvent.click(screen.getByText(messages.common.save));
  await waitFor(() => expect(server.saved).toEqual([SHOWN.id]));
  fireEvent.change(screen.getByLabelText("Name"), {
    target: { value: "New words" },
  });
  server.open = OTHER.id;
  await readSession();
  try {
    await continueFrom(CONTINUE);
    await waitFor(() => expect(leavePhase()).toBe("asking"));
    server.open = SHOWN.id;
    await readSession();
  } finally {
    await act(async () => answer.resolve(undefined));
  }
  await waitFor(() => expect(leavePhase()).toBe("idle"));
  expect(opened).toEqual([]);
  expect(screen.getByLabelText("Name")).toHaveProperty("value", "New words");
  server.open = OTHER.id;
  await readSession();
  await continueFrom(CONTINUE);
  await continueFrom(messages.common.goBackToEditing);
  expect(opened).toEqual([]);
  expect(server.saved).toEqual([SHOWN.id]);
});

test("an answer for a previous hold cannot leave a later one", async () => {
  const { readSession } = openForm();
  server.open = OTHER.id;
  await readSession();
  await continueFrom(CONTINUE);
  await screen.findByText(messages.common.leaveUnsavedAction);
  server.open = SHOWN.id;
  await readSession();
  server.open = OTHER.id;
  await readSession();
  await continueFrom(messages.common.leaveUnsavedAction);
  await waitFor(() => expect(leavePhase()).toBe("idle"));
  expect(opened).toEqual([]);
  expectTypedText();
  await continueFrom(CONTINUE);
  await continueFrom(messages.common.goBackToEditing);
  expect(opened).toEqual([]);
});

test.each(["failure", "timeout"])(
  "a held dialog can retry Continue after a question %s",
  async (failure) => {
    const { readSession } = openForm({ question: false });
    server.open = OTHER.id;
    await readSession();
    const remove =
      failure === "failure"
        ? registerOpenWorkQuestion({
            ask: async () => {
              throw new TypeError("Unavailable");
            },
            showWait: () => () => undefined,
          })
        : undefined;
    try {
      await continueFrom(CONTINUE);
      await waitFor(() =>
        expect(
          opened.length > 0 ||
            screen.queryByText(messages.errors.api.unknown) !== null,
        ).toBe(true),
      );
      expect(opened).toEqual([]);
      expectTypedText();
      expect(leavePhase()).toBe("idle");
    } finally {
      remove?.();
    }
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <OpenWorkQuestionHost />
      </IntlProvider>,
    );
    await continueFrom(CONTINUE);
    await continueFrom(messages.common.leaveUnsavedAction);
    await waitFor(() => expect(opened).toEqual([WEB_ROOT_SIGNED_IN_PATH]));
  },
);

test("one answer covers the dialog and other open work together", async () => {
  const { readSession } = openForm();
  uninstall.push(holdUnsavedWork("chat-draft"));
  server.open = OTHER.id;
  await readSession();
  await continueFrom(CONTINUE);
  await continueFrom(messages.common.leaveUnsavedAction);
  await waitFor(() => expect(opened).toEqual([WEB_ROOT_SIGNED_IN_PATH]));
});

test.each(["cleared", "closed", "stored"])(
  "a %s dialog can leave without a question",
  async (state) => {
    const { readSession, save } = openForm();
    if (state === "cleared") {
      fireEvent.change(screen.getByLabelText("Name"), {
        target: { value: "" },
      });
    } else if (state === "closed") {
      fireEvent.click(screen.getByText(messages.common.cancel));
    } else {
      await save();
    }
    await waitFor(() => expect(isTypedTextHeld()).toBe(false));
    server.open = OTHER.id;
    await readSession();
    await continueFrom(CONTINUE);
    await waitFor(() => expect(opened).toEqual([WEB_ROOT_SIGNED_IN_PATH]));
  },
);

test("continuing waits for the contact already sent without sending twice", async () => {
  const { readSession, expectStored } = openForm();
  const answer = Promise.withResolvers<undefined>();
  contactAnswer = answer.promise;
  fireEvent.click(screen.getByText(messages.common.save));
  await waitFor(() => expect(server.saved).toEqual([SHOWN.id]));
  server.open = OTHER.id;
  await readSession();
  await continueFrom(CONTINUE);
  expect(opened).toEqual([]);
  try {
    expect(screen.queryByRole("alertdialog")).toBeNull();
  } finally {
    await act(async () => answer.resolve(undefined));
  }
  await waitFor(() => expect(opened).toEqual([WEB_ROOT_SIGNED_IN_PATH]));
  expect(server.saved).toEqual([SHOWN.id]);
  expectStored();
});

test.each([{ kind: "organization" }, { kind: "sign-out" }] as const)(
  "ordinary $kind keeps its existing settlement",
  async ({ kind }) => {
    openForm();
    await act(async () => {
      const outcome = await settleBeforeSessionChange(
        async () => await Promise.resolve("changed"),
        kind,
      );
      expect(outcome).toEqual({ type: "ran", result: "changed" });
    });
  },
);

test("a page nothing can be saved on any more keeps the text to be copied", async () => {
  const { readSession, save } = openForm();
  server.open = null;
  await readSession();

  const { title, description } = messages.session.noOrganization;
  await findPageNotice(screen, title);
  expect(screen.getByText(description)).toBeDefined();
  expect(screen.queryByText(texts.title)).toBeNull();
  expect(screen.queryByText(texts.switchBack)).toBeNull();
  await save();
  expect(screen.getAllByText(title)).toHaveLength(1);
  expect(server.saved).toEqual([]);
  expectTypedText();
  expect(opened).toEqual([]);

  await continueFrom(messages.onboarding.continue);
  await continueFrom(messages.common.leaveUnsavedAction);
  await waitFor(() => expect(opened).toEqual([WEB_ROOT_SIGNED_IN_PATH]));
  expect(server.switches).toEqual([]);
});

test.each([
  "signal first",
  "refusal first",
  "then sign out",
  "clean page then sign out",
  "clean page then another person",
  "clean page then typing",
  "clean page then typing and saving",
])(
  "another tab is choosing a firm when navigation is refused: %s",
  async (order) => {
    const { queryClient, readSession, save, expectStored } = openForm();
    if (order.startsWith("clean page")) {
      fireEvent.change(screen.getByLabelText("Name"), {
        target: { value: "" },
      });
    }
    server.sessionId = "new-session";
    server.open = null;
    if (order === "signal first") {
      await readSession();
    }
    const navigation = workspacesNavigationOptions({
      userId: MEMBER_SESSION.user.id,
      organizationId: SHOWN.id,
    });
    const readNavigation = async () => {
      await act(async () => {
        expect(
          await rejectionOf(queryClient.query({ ...navigation, retry: false })),
        ).toMatchObject({
          status: 401,
          code: "permission_denied",
        });
      });
    };
    await readNavigation();
    expect(server.navigationReads).toBe(1);
    if (order.startsWith("clean page")) {
      // A refused request never goes without a notice.
      await findPageNotice(screen, messages.session.expired);
      expect(
        screen.queryByText(messages.session.noOrganization.title),
      ).toBeNull();
      expect(isDocumentEnding()).toBe(true);
      if (order.startsWith("clean page then typing")) {
        fireEvent.change(screen.getByLabelText("Name"), {
          target: { value: TYPED },
        });
        await (order.endsWith("and saving") ? save() : readNavigation());
        await findPageNotice(screen, messages.session.noOrganization.title);
        expect(screen.queryByText(messages.session.expired)).toBeNull();
        expect(isDocumentEnding()).toBe(false);
        expectTypedText();
        return;
      }
      server.signedOut = order === "clean page then sign out";
      server.anotherPerson = !server.signedOut;
      await readNavigation();
      await findPageNotice(screen, messages.session.expired);
      expect(
        screen.queryByText(messages.session.noOrganization.title),
      ).toBeNull();
      return;
    }
    await findPageNotice(screen, messages.session.noOrganization.title);
    expect(screen.queryByText(messages.session.expired)).toBeNull();
    expect(
      screen.getAllByText(messages.session.noOrganization.title),
    ).toHaveLength(1);
    expectTypedText();
    if (order === "then sign out") {
      server.signedOut = true;
      await readNavigation();
      await findPageNotice(screen, messages.session.expired);
      expectTypedText();
      return;
    }
    server.open = SHOWN.id;
    await readSession();
    await save();
    expectStored();
  },
);

test("a held page offers a copy of its document until another person signs in", async () => {
  const { readSession } = openForm();
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <UnconfirmedDocumentNotice
        copy={{ isDownloading: false, onDownload: async () => undefined }}
        retry={async () => undefined}
      />
    </IntlProvider>,
  );
  const copy = () =>
    screen.queryByRole("button", { name: messages.common.downloadCopy });
  expect(copy()).toBeNull();
  server.open = OTHER.id;
  await readSession();
  await findPageNotice(screen, STILL_SHOWN);
  expect(copy()).not.toBeNull();

  server.anotherPerson = true;
  await readSession();

  expect(isDocumentEnding()).toBe(true);
  await expectNoNotice();
  expect(copy()).toBeNull();
});

for (const width of [390, 1280]) {
  test(`a session notice wraps without clipping at ${width}px`, async () => {
    const original = Object.getOwnPropertyDescriptor(window, "innerWidth");
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: width,
    });
    try {
      const { save } = openForm();
      server.expired = true;
      await save();
      const alert = await screen.findByRole("alert");
      const title = within(alert).getByText(messages.session.expired);
      const text = title.parentElement ?? panic("Missing notice text");
      expect(text.classList.contains("wrap-anywhere")).toBe(true);
      expect(text.className).not.toMatch(/truncate|line-clamp/u);
      expect(
        within(alert).getByRole("button", { name: messages.session.signIn }),
      ).toBeDefined();
    } finally {
      if (original) {
        Object.defineProperty(window, "innerWidth", original);
      } else {
        Reflect.deleteProperty(window, "innerWidth");
      }
    }
  });
}

test("a refused save keeps the recovery action inside the open form", async () => {
  const { save } = openForm({ modal: "dialog" });
  const popup = await screen.findByRole("dialog");
  server.expired = true;
  await save();
  const form = within(popup);
  const action = await form.findByRole("button", {
    name: messages.session.signIn,
  });
  expect(form.getAllByRole("alert")).toHaveLength(1);
  expect(form.getByLabelText("Name")).toHaveProperty("value", TYPED);
  act(() => action.focus());
  expect(document.activeElement === action).toBe(true);
});

for (const { modal, role } of [
  { modal: "dialog", role: "dialog" },
  { modal: "sheet", role: "dialog" },
  { modal: "alertdialog", role: "alertdialog" },
] as const) {
  const footerSelector =
    '[data-slot="dialog-footer"],[data-slot="sheet-footer"],[data-slot="alert-dialog-footer"]';
  test(`an existing notice follows the first ${modal} and releases it on close`, async () => {
    const { save } = openForm();
    server.expired = true;
    await save();
    const button = { name: messages.session.signIn };
    const original = await screen.findByRole("button", button);
    render(<FirstDialog modal={modal} />);
    const popup = await screen.findByRole(role);
    const inner = within(popup);
    const action = await inner.findByRole("button", button);
    const target = popup.querySelector(footerSelector)?.previousElementSibling;
    expect(target?.contains(action)).toBe(true);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
    fireEvent.click(inner.getByText(messages.common.close));
    await waitFor(() => expect(screen.queryByRole(role) === null).toBe(true));
    expect(await screen.findByRole("button", button)).toBe(original);
    expect(target?.parentElement).toBeNull();
    expectTypedText();
  });
  for (const status of [401, 412]) {
    test(`a ${status} saving a contact keeps the text and recovery inside the ${modal}`, async () => {
      const { save } = openForm({ modal });
      const popup = await screen.findByRole(role);
      const form = within(popup);
      server.expired = status === 401;
      if (!server.expired) {
        server.open = OTHER.id;
      }
      await save();
      const label = server.expired ? messages.session.signIn : texts.switchBack;
      const action = await form.findByRole("button", { name: label });
      expect(form.getAllByRole("alert")).toHaveLength(1);
      expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
      expect(
        document
          .querySelector(footerSelector)
          ?.previousElementSibling?.contains(action),
      ).toBe(true);
      expect(form.getByLabelText("Name")).toHaveProperty("value", TYPED);
      act(() => action.focus());
      expect(document.activeElement === action).toBe(true);
      fireEvent.click(form.getByText(messages.common.close));
      await waitFor(() => expect(screen.queryByRole(role) === null).toBe(true));
      expect(await screen.findByRole("button", { name: label })).toBeDefined();
    });
  }
}
