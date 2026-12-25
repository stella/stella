import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";

GlobalRegistrator.register({ url: "http://localhost:3000/chat", width: 1280 });

const THREAD_ID = "00000000-0000-7000-8000-00000000c0a1";
const MATTER_ID = "00000000-0000-7000-8000-00000000d0a1";
const OTHER_MATTER_ID = "00000000-0000-7000-8000-00000000d0a2";
const ORGANIZATION_ID = "00000000-0000-7000-8000-00000000e0a1";
const OWNER = {
  userId: "00000000-0000-7000-8000-0000000000a1",
  user: {
    email: "klara.dvorakova@dvorak-advokati.cz",
    image: null,
    name: "Klára Dvořáková",
  },
};
const ASSOCIATE = {
  userId: "00000000-0000-7000-8000-0000000000a2",
  user: {
    email: "tomas.benes@dvorak-advokati.cz",
    image: null,
    name: "Tomáš Beneš",
  },
};
const PARALEGAL = {
  userId: "00000000-0000-7000-8000-0000000000a3",
  user: {
    email: "eva.kratochvilova@dvorak-advokati.cz",
    image: null,
    name: "Eva Kratochvílová",
  },
};

type Participant = {
  userId: string;
  name: string;
  email: string;
  role: "view" | "cowork";
  invitedByUserId: string;
  createdAt: string;
};
type ServerShares = {
  participants: Participant[];
  matterShare: {
    workspaceId: string;
    role: "view";
    invitedByUserId: string;
    createdAt: string;
  } | null;
};

const CREATED_AT = "2026-11-30T09:15:00.000Z";
const participantOf = (member: typeof ASSOCIATE): Participant => ({
  userId: member.userId,
  name: member.user.name,
  email: member.user.email,
  role: "view",
  invitedByUserId: OWNER.userId,
  createdAt: CREATED_AT,
});

type Refusal = {
  status: number;
  code: string;
  message: string;
  matters?: { id: string; name: string }[];
};

/** The API's state for one thread, and every write the dialog sent it. */
const server: {
  shares: ServerShares;
  /** The refusal the next share answers with, as the API sends one. */
  refuseNextShare: Refusal | null;
  /** The refusal the next role change answers with. */
  refuseNextRoleChange: Refusal | null;
  holdShare: Promise<undefined> | null;
  writes: string[];
} = {
  shares: { participants: [], matterShare: null },
  refuseNextShare: null,
  refuseNextRoleChange: null,
  holdShare: null,
  writes: [],
};

const sharedUserIdOf = (body: unknown): string | undefined =>
  typeof body === "object" &&
  body !== null &&
  "userId" in body &&
  typeof body.userId === "string"
    ? body.userId
    : undefined;

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const { pathname } = new URL(request.url);
    const sharesPath = `/v1/chat/threads/${THREAD_ID}/shares`;
    if (!pathname.startsWith(sharesPath)) {
      return Response.json(null);
    }
    const rest = pathname.slice(sharesPath.length);
    if (request.method === "GET" && rest === "") {
      return Response.json(server.shares);
    }
    server.writes.push(`${request.method} ${rest || "/"}`);
    if (request.method === "POST" && rest === "") {
      if (server.holdShare !== null) {
        await server.holdShare;
      }
      const refusal = server.refuseNextShare;
      if (refusal !== null) {
        server.refuseNextShare = null;
        return Response.json(
          {
            code: refusal.code,
            message: refusal.message,
            ...(refusal.matters === undefined
              ? {}
              : { matters: refusal.matters }),
          },
          { status: refusal.status },
        );
      }
      const sharedUserId = sharedUserIdOf(await request.json());
      const member = [ASSOCIATE, PARALEGAL].find(
        ({ userId }) => userId === sharedUserId,
      );
      if (member === undefined) {
        return Response.json(null, { status: 400 });
      }
      server.shares.participants.push(participantOf(member));
      return Response.json({
        userId: member.userId,
        role: "view",
        createdAt: CREATED_AT,
      });
    }
    if (request.method === "PATCH" && rest.startsWith("/members/")) {
      const refusal = server.refuseNextRoleChange;
      if (refusal !== null) {
        server.refuseNextRoleChange = null;
        return Response.json(
          { code: refusal.code, message: refusal.message },
          { status: refusal.status },
        );
      }
      const userId = rest.slice("/members/".length);
      const body: unknown = await request.json();
      const role =
        typeof body === "object" &&
        body !== null &&
        "role" in body &&
        body.role === "cowork"
          ? "cowork"
          : "view";
      server.writes[server.writes.length - 1] += ` ${role}`;
      server.shares.participants = server.shares.participants.map(
        (participant) =>
          participant.userId === userId
            ? { ...participant, role }
            : participant,
      );
      return Response.json({ userId, role, changed: true });
    }
    if (request.method === "DELETE" && rest.startsWith("/members/")) {
      const userId = rest.slice("/members/".length);
      server.shares.participants = server.shares.participants.filter(
        (participant) => participant.userId !== userId,
      );
      return Response.json({ removed: true });
    }
    if (request.method === "PUT" && rest === "/matter") {
      server.shares.matterShare = {
        workspaceId: MATTER_ID,
        role: "view",
        invitedByUserId: OWNER.userId,
        createdAt: CREATED_AT,
      };
      return Response.json({ workspaceId: MATTER_ID, role: "view" });
    }
    return Response.json(null, { status: 404 });
  },
  { preconnect: originalFetch.preconnect },
);

const testing = await import("@testing-library/react");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { stellaToast } = await import("@stll/ui/toast");
const { CHAT_THREAD_SHARE_REFUSAL_CODE } =
  await import("@stll/api-contract/chat-thread-shares");
const { default: messages } = await import("@/i18n/langs/en.json");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { toChatThreadId } = await import("@/lib/chat-thread-ref");
const { memberSessionFor } =
  await import("@/lib/account/auth-session.test-fixtures");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { organizationOptions } = await import("@/lib/organization/queries");
const { createAppQueryClient } = await import("@/lib/react-query");
const { ChatThreadShareDialog } = await import("./chat-thread-share-dialog");

type ThreadRef = Parameters<typeof ChatThreadShareDialog>[0]["threadRef"];
const GLOBAL_THREAD: ThreadRef = {
  scope: "global",
  threadId: toChatThreadId(THREAD_ID),
};
const MATTER_THREAD: ThreadRef = {
  scope: "workspace",
  threadId: toChatThreadId(THREAD_ID),
  workspaceId: MATTER_ID,
};

const share = messages.chat.share;

const renderDialog = (
  threadRef: ThreadRef,
  colleagues = [OWNER, ASSOCIATE, PARALEGAL],
) => {
  const queryClient = createAppQueryClient();
  // The owner is signed in: a share write refreshes their reads of the chat.
  const ownerSession = memberSessionFor({ userId: OWNER.userId, locale: "en" });
  const signedIn = {
    user: ownerSession.user,
    session: { ...ownerSession.session, activeOrganizationId: ORGANIZATION_ID },
  };
  queryClient.setQueryData(sessionOptions.queryKey, signedIn);
  const joinedAt = new Date("2026-01-05T08:00:00.000Z");
  queryClient.setQueryData(organizationOptions(ORGANIZATION_ID).queryKey, {
    createdAt: joinedAt,
    id: ORGANIZATION_ID,
    invitations: [],
    members: colleagues.map((member) => ({
      createdAt: joinedAt,
      billingAccess: false,
      id: `membership-${member.userId}`,
      organizationId: ORGANIZATION_ID,
      role: "member" as const,
      userId: member.userId,
      user: {
        email: member.user.email,
        id: member.userId,
        name: member.user.name,
      },
    })),
    name: "Dvořák & partneři",
    slug: "dvorak-partneri",
  });
  const ui = testing.render(
    <QueryClientProvider client={queryClient}>
      <AnalyticsContext value={noopAnalytics}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider
              user={{
                activeOrganizationId: ORGANIZATION_ID,
                email: OWNER.user.email,
                id: OWNER.userId,
                image: null,
                name: OWNER.user.name,
                preferredName: null,
                timezoneId: "UTC",
                wordEditShortcut: null,
              }}
            >
              <ChatThreadShareDialog
                onOpenChange={() => {}}
                open
                threadRef={threadRef}
              />
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </AnalyticsContext>
    </QueryClientProvider>,
  );
  return { queryClient, ui };
};

const dialogText = () => document.body.textContent;

const pickColleague = async (name: string) => {
  const input = await testing.screen.findByRole("combobox", {
    name: share.addPerson,
  });
  if (!(input instanceof HTMLInputElement)) {
    throw new TypeError("Expected the colleague picker input");
  }
  await testing.act(async () => {
    input.focus();
    testing.fireEvent.input(input, {
      target: { value: name },
      inputType: "insertText",
    });
  });
  await testing.waitFor(() =>
    expect(testing.screen.queryAllByRole("option").length).toBe(1),
  );
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "ArrowDown" });
  });
  await testing.act(async () => {
    testing.fireEvent.keyDown(input, { key: "Enter" });
  });
  await testing.waitFor(() => expect(input.value).toBe(name));
};

const click = async (name: string) => {
  const button = testing.screen.getByRole("button", { name });
  await testing.act(async () => {
    testing.fireEvent.click(button);
  });
};

afterEach(async () => {
  await testing.act(async () => stellaToast.dismiss());
  testing.cleanup();
  server.shares = { participants: [], matterShare: null };
  server.refuseNextShare = null;
  server.refuseNextRoleChange = null;
  server.holdShare = null;
  server.writes = [];
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

describe("an organization of one", () => {
  test.each([
    ["a chat of its own", GLOBAL_THREAD, 0],
    ["a matter's chat, still shareable with the matter", MATTER_THREAD, 1],
  ])("says there is no one to add in %s", async (_, threadRef, controls) => {
    renderDialog(threadRef, [OWNER]);
    await testing.screen.findByText(messages.workspaces.members.noOneLeftToAdd);
    await testing.waitFor(() => expect(dialogText()).toContain(share.onlyYou));
    expect(
      testing.screen.queryAllByRole("button", { name: share.shareWithMatter }),
    ).toHaveLength(controls);
    expect(
      testing.screen.queryAllByRole("combobox", { name: share.newShareRole }),
    ).toHaveLength(controls);
  });
});

describe("sharing a private chat", () => {
  test("the invite role uses the member field's desktop and mobile metrics", async () => {
    renderDialog(GLOBAL_THREAD);
    const member = await testing.screen.findByRole("combobox", {
      name: share.addPerson,
    });
    const role = testing.screen.getByRole("combobox", {
      name: share.newShareRole,
    });
    const textSizes = (field: HTMLElement) =>
      [...field.classList]
        .filter((token) => /^(?:sm:)?text-(?:base|sm|xs)$/u.test(token))
        .toSorted();
    const control = member.closest('[data-slot="input-control"]');
    if (!(control instanceof HTMLElement)) {
      throw new TypeError("Expected the member input control");
    }
    expect(textSizes(control)).not.toHaveLength(0);
    expect(textSizes(role)).toEqual(textSizes(control));
  });

  test("asks once that the whole chat becomes readable, then adds the colleague", async () => {
    const { queryClient } = renderDialog(GLOBAL_THREAD);
    await testing.waitFor(() => expect(dialogText()).toContain(share.onlyYou));

    await pickColleague(ASSOCIATE.user.name);
    await click(share.action);

    // The first share stops for a confirmation and has not been sent yet.
    await testing.screen.findByText(share.confirmTitle);
    expect(dialogText()).toContain(
      share.confirmMember.replace("{name}", () => ASSOCIATE.user.name),
    );
    expect(server.writes).toEqual([]);

    await click(share.action);
    await testing.waitFor(() => expect(server.writes).toEqual(["POST /"]));
    await testing.waitFor(() =>
      expect(
        testing.screen.getByRole("button", {
          name: share.removeAccessFor.replace(
            "{name}",
            () => ASSOCIATE.user.name,
          ),
        }),
      ).toBeDefined(),
    );
    expect(dialogText()).not.toContain(share.onlyYou);

    // The chat is no longer private: the next colleague is added at once.
    await pickColleague(PARALEGAL.user.name);
    await click(share.action);
    await testing.waitFor(() =>
      expect(server.writes).toEqual(["POST /", "POST /"]),
    );
    expect(testing.screen.queryByText(share.confirmTitle)).toBeNull();
    queryClient.clear();
  });

  test("going back from the confirmation sends nothing", async () => {
    renderDialog(GLOBAL_THREAD);
    await pickColleague(ASSOCIATE.user.name);
    await click(share.action);
    await testing.screen.findByText(share.confirmTitle);

    await click(messages.common.back);
    await testing.screen.findByText(share.title);
    expect(server.writes).toEqual([]);
  });
});

describe("refusals", () => {
  test("a colleague who cannot open the chat's matters is told which, beside the picker", async () => {
    server.shares.participants = [participantOf(PARALEGAL)];
    server.refuseNextShare = {
      status: 400,
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.inviteeLacksMatterAccess,
      message: "English text from the server",
      matters: [
        { id: MATTER_ID, name: "Nájem kanceláří Vinohrady" },
        { id: OTHER_MATTER_ID, name: "Spor o kupní cenu Hradec" },
      ],
    };
    renderDialog(MATTER_THREAD);
    await pickColleague(ASSOCIATE.user.name);
    await click(share.action);

    const alert = await testing.screen.findByRole("alert");
    expect(alert.textContent).toBe(
      share.refusalLacksMatterAccess
        .replace("{name}", () => ASSOCIATE.user.name)
        .replace(
          "{matters}",
          () => "Nájem kanceláří Vinohrady and Spor o kupní cenu Hradec",
        ),
    );
    expect(dialogText()).not.toContain("English text from the server");
  });

  test("locks the chosen colleague through a share and retains it for retry on refusal", async () => {
    server.shares.participants = [participantOf(PARALEGAL)];
    server.refuseNextShare = {
      status: 409,
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.limitReached,
      message: "English text from the server",
    };
    const response = Promise.withResolvers<undefined>();
    server.holdShare = response.promise;
    renderDialog(GLOBAL_THREAD);
    await pickColleague(ASSOCIATE.user.name);
    await click(share.action);
    const picker = () =>
      testing.screen.getByRole("combobox", { name: share.addPerson });
    try {
      await testing.waitFor(() => expect(server.writes).toEqual(["POST /"]));
      await testing.waitFor(() =>
        expect(isDisabledControl(picker())).toBe(true),
      );
    } finally {
      response.resolve(undefined);
    }
    await testing.screen.findByRole("alert");
    await testing.waitFor(() =>
      expect(isDisabledControl(picker())).toBe(false),
    );
    const input = picker();
    if (!(input instanceof HTMLInputElement)) {
      throw new TypeError("Expected the colleague picker input");
    }
    expect(input.value).toBe(ASSOCIATE.user.name);
    await click(share.action);
    await testing.waitFor(() =>
      expect(server.writes).toEqual(["POST /", "POST /"]),
    );
  });

  test("any other refusal reads as its own localized sentence", async () => {
    server.shares.participants = [participantOf(PARALEGAL)];
    server.refuseNextShare = {
      status: 409,
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.limitReached,
      message: "English text from the server",
    };
    renderDialog(GLOBAL_THREAD);
    await pickColleague(ASSOCIATE.user.name);
    await click(share.action);

    const alert = await testing.screen.findByRole("alert");
    expect(alert.textContent).toBe(
      messages.errors.apiCodes.chatShareLimitReached,
    );
  });
});

describe("matter share", () => {
  test("is offered only for a matter's chat", async () => {
    renderDialog(GLOBAL_THREAD);
    await testing.waitFor(() => expect(dialogText()).toContain(share.onlyYou));
    expect(
      testing.screen.queryByRole("button", { name: share.shareWithMatter }),
    ).toBeNull();
  });

  test("shares with everyone in the matter after one confirmation and lists it", async () => {
    renderDialog(MATTER_THREAD);
    await testing.screen.findByRole("button", { name: share.shareWithMatter });

    await click(share.shareWithMatter);
    await testing.screen.findByText(share.confirmMatter);
    await click(share.action);

    await testing.waitFor(() => expect(server.writes).toEqual(["PUT /matter"]));
    await testing.screen.findByText(share.everyoneInMatter);
    expect(
      testing.screen.queryByRole("button", { name: share.shareWithMatter }),
    ).toBeNull();
    expect(
      testing.screen.getByRole("button", { name: share.stopSharingWithMatter }),
    ).toBeDefined();
  });
});

describe("removing access", () => {
  test("removes a colleague from the list", async () => {
    server.shares.participants = [participantOf(ASSOCIATE)];
    renderDialog(GLOBAL_THREAD);
    const remove = share.removeAccessFor.replace(
      "{name}",
      () => ASSOCIATE.user.name,
    );
    await testing.screen.findByRole("button", { name: remove });

    await click(remove);
    await testing.waitFor(() =>
      expect(server.writes).toEqual([`DELETE /members/${ASSOCIATE.userId}`]),
    );
    await testing.waitFor(() => expect(dialogText()).toContain(share.onlyYou));
  });
});

describe("roles", () => {
  const roleFor = () =>
    share.roleFor.replace("{name}", () => ASSOCIATE.user.name);

  // The role picker opens on a press and picks on a pointer press, as the
  // members page's tests drive it.
  const chooseCowork = async (trigger: HTMLElement) => {
    await testing.act(async () => {
      testing.fireEvent.mouseDown(trigger, { button: 0 });
    });
    const option = (await testing.screen.findAllByRole("option")).find(
      (candidate) =>
        testing.within(candidate).queryByText(share.roleCowork, {
          exact: true,
        }) !== null,
    );
    if (option === undefined) {
      throw new Error("Expected the co-work option");
    }
    await testing.act(async () => {
      testing.fireEvent.pointerDown(option, {
        pointerType: "mouse",
        button: 0,
      });
      testing.fireEvent.click(option);
    });
  };

  test("lets a colleague co-work in the chat", async () => {
    server.shares.participants = [participantOf(ASSOCIATE)];
    renderDialog(GLOBAL_THREAD);
    const trigger = await testing.screen.findByRole("combobox", {
      name: roleFor(),
    });

    await chooseCowork(trigger);

    await testing.waitFor(() =>
      expect(server.writes).toEqual([
        `PATCH /members/${ASSOCIATE.userId} cowork`,
      ]),
    );
    await testing.waitFor(() =>
      expect(
        testing.screen.getByRole("combobox", { name: roleFor() }).textContent,
      ).toContain(share.roleCowork),
    );
  });

  test("a chat that runs on a computer refuses co-work in plain words", async () => {
    server.shares.participants = [participantOf(ASSOCIATE)];
    server.refuseNextRoleChange = {
      status: 409,
      code: CHAT_THREAD_SHARE_REFUSAL_CODE.coworkUnavailableForLocalRun,
      message: "This chat runs on a computer.",
    };
    renderDialog(GLOBAL_THREAD);
    await chooseCowork(
      await testing.screen.findByRole("combobox", { name: roleFor() }),
    );

    const alert = await testing.screen.findByRole("alert");
    expect(alert.textContent).toBe(
      messages.errors.apiCodes.chatShareCoworkUnavailableForLocalRun,
    );
  });
});
