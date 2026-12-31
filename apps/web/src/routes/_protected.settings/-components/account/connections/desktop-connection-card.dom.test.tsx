import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { Result } from "better-result";
import type { InferOk } from "better-result";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { desktopPresenceSchema } from "@stll/api-contract/desktop-presence";
import type { DesktopPresence } from "@stll/api-contract/desktop-presence";
import { DESKTOP_ACCOUNT_POLICY } from "@stll/api-contract/desktop-registry";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

GlobalRegistrator.register({ url: "http://localhost:3000/settings/account" });

const originalFetch = globalThis.fetch;
// Auth initializes during imports; DOM tests own the network boundary too.
const idleFetch = Object.assign(async () => Response.json(null), {
  preconnect: originalFetch.preconnect,
});
globalThis.fetch = idleFetch;

const { act } = await import("react");
const { cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { DesktopConnectionGroup } =
  await import("@/routes/_protected.settings/-components/account/connections/desktop-connection-card");
const { desktopPresenceOptions } =
  await import("@/features/desktop/desktop-presence");
const desktopBridge = await import("@/lib/desktop-bridge");
const userToast = await import("@/lib/errors/user-toast");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");

const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(async () => {
  await act(async () => {
    cleanup();
    for (const client of clients) {
      client.clear();
    }
    clients.length = 0;
    globalThis.fetch = idleFetch;
  });
  mock.restore();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const user = {
  id: "desktop-card-test-user",
  activeOrganizationId: "desktop-card-test-organization",
  email: "desktop-card@example.test",
  name: "Desktop card test",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const desktop = {
  version: "1.0.0",
  protocol: 2,
  deviceName: "Example Laptop",
  lastSeenAt: "2026-10-06T07:00:00.000Z",
};
const PRESENCE_FIXTURES = {
  current: { type: "current", desktop },
  outdated: { type: "outdated", desktop },
  not_connected: { type: "not_connected", desktop },
  none: { type: "none" },
} as const satisfies {
  [Type in DesktopPresence["type"]]: Extract<DesktopPresence, { type: Type }>;
};

const mountCard = (presence: DesktopPresence) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, refetchOnMount: false },
    },
  });
  clients.push(client);
  client.setQueryData(
    desktopPresenceOptions({
      userId: user.id,
      organizationId: user.activeOrganizationId,
    }).queryKey,
    presence,
  );
  return render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <DesktopConnectionGroup />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

const openDesktop = async (view: ReturnType<typeof mountCard>) => {
  const trigger = view.getByRole("button", { name: /stella desktop/iu });
  if (trigger.getAttribute("aria-expanded") !== "true") {
    await act(async () => {
      fireEvent.click(trigger);
    });
  }
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
};

test.each([PRESENCE_FIXTURES.none, PRESENCE_FIXTURES.current])(
  "setup keeps the connection action separate from the installers for %o",
  async (presence) => {
    spyOn(desktopBridge, "hasDesktopAccountChallenge").mockReturnValue(false);
    const view = mountCard(presence);
    const account = messages.settings.account;
    const group = within(
      view.getByRole("region", {
        name: messages.settings.connections.computer,
      }),
    );
    expect(group.queryByRole("link")).toBeNull();
    await openDesktop(view);
    const rows = within(
      group.getAllByRole("list").at(-1) ?? group.getByRole("list"),
    ).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    const [connection, downloads] = rows;
    if (!connection || !downloads) {
      throw new TypeError(
        "Desktop setup requires connection and installer rows",
      );
    }
    expect(
      within(connection).getByText(
        presence.type === "none"
          ? account.desktopCardMissingTitle
          : account.desktopCardConnectedTitle,
      ),
    ).toBeDefined();
    if (presence.type === "none") {
      expect(
        within(connection).getByText(account.desktopCardMissingDetail),
      ).toBeDefined();
    }
    expect(group.getByText(account.desktopPrivacyDescription)).toBeDefined();
    expect(
      within(connection).getByRole("button", {
        name: account.desktopConnectInstalled,
      }),
    ).toBeDefined();
    expect(within(connection).queryByRole("link")).toBeNull();
    expect(within(downloads).getAllByRole("link")).toHaveLength(2);
    expect(within(downloads).queryByRole("button")).toBeNull();
  },
);

// Presence is recorded per account, not per computer: no account-level state
// may hide this computer's connect while it holds no link of its own.
test.each(
  desktopPresenceSchema.options.map(({ entries }) => entries.type.literal),
)(
  "%s account presence without a pending approval still connects this computer",
  async (presence) => {
    const outcome = { status: "started" } satisfies InferOk<
      Awaited<ReturnType<typeof desktopBridge.linkDesktopAccount>>
    >;
    const started = Result.ok(outcome);
    const attempt = Promise.withResolvers<typeof started>();
    const link = spyOn(desktopBridge, "linkDesktopAccount").mockReturnValue(
      attempt.promise,
    );
    // The bridge keeps a captured challenge per page; this case has none.
    spyOn(desktopBridge, "hasDesktopAccountChallenge").mockReturnValue(false);
    const view = mountCard(PRESENCE_FIXTURES[presence]);
    if (presence !== "outdated") {
      await openDesktop(view);
    } else {
      expect(
        view.getByText(messages.settings.account.desktopCardOutdatedTitle),
      ).toBeDefined();
    }
    const connect = view.getByRole("button", {
      name: messages.settings.account.desktopConnectInstalled,
    });
    await act(async () => {
      fireEvent.click(connect);
    });
    const busy = connect.getAttribute("aria-busy");
    const disabled = isDisabledControl(connect);
    await act(async () => {
      attempt.resolve(started);
      await attempt.promise;
    });
    expect(link).toHaveBeenCalledTimes(1);
    expect(busy).toBe("true");
    expect(disabled).toBe(true);
    expect(isDisabledControl(connect)).toBe(false);
    expect(connect.hasAttribute("aria-busy")).toBe(false);
  },
);

test("a linked app shows the computer it runs on, and nothing when it named none", async () => {
  spyOn(desktopBridge, "hasDesktopAccountChallenge").mockReturnValue(false);
  const named = mountCard(PRESENCE_FIXTURES.current);
  await openDesktop(named);
  expect(named.container.textContent).toContain(
    "Computer: \u2068Example Laptop\u2069",
  );
  cleanup();
  const unnamed = mountCard({
    type: "current",
    desktop: { ...desktop, deviceName: null },
  });
  await openDesktop(unnamed);
  expect(unnamed.container.textContent).not.toContain("Computer:");
});

const challengeFragment = `#desktop-account?${new URLSearchParams({
  correlationId: "90123344-5566-7788-9900-aabbccddeeff",
  verifierHash: "a".repeat(64),
  deviceJkt: "A".repeat(43),
  portSecret: "b".repeat(64),
  protocol: String(DESKTOP_ACCOUNT_POLICY.linkProtocol),
}).toString()}`;

const arriveFromDesktop = () => {
  window.history.replaceState(
    null,
    "",
    `/settings/account/desktop${challengeFragment}`,
  );
};

describe("a challenge the desktop app just opened", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/settings/account");
  });

  test("without the app's local proof it keeps the approve button", async () => {
    const unproven = Result.ok({ status: "approval-required" } as const);
    const link = spyOn(desktopBridge, "linkDesktopAccount").mockResolvedValue(
      unproven,
    );
    arriveFromDesktop();
    const view = mountCard(PRESENCE_FIXTURES.none);

    const approve = await view.findByRole("button", {
      name: messages.common.approve,
    });
    expect(link).toHaveBeenCalledTimes(1);
    expect(link.mock.calls.at(0)?.[0].approval).toBe("local-proof");
    expect(
      view.queryByRole("button", {
        name: messages.settings.account.desktopOpenApp,
      }),
    ).toBeNull();

    await act(async () => {
      fireEvent.click(approve);
    });
    expect(link).toHaveBeenCalledTimes(2);
    expect(link.mock.calls.at(1)?.[0].approval).toBe("explicit");
  });

  test("with the app's local proof it opens the app and offers it again", async () => {
    const desktopUrl = "stella://account/complete?correlationId=fixture";
    const settled =
      Promise.withResolvers<
        Awaited<ReturnType<typeof desktopBridge.linkDesktopAccount>>
      >();
    const link = spyOn(desktopBridge, "linkDesktopAccount").mockImplementation(
      async ({ onDesktopOpening }) => {
        onDesktopOpening(desktopUrl);
        return await settled.promise;
      },
    );
    const open = spyOn(desktopBridge, "openDesktopUrl").mockImplementation(
      () => undefined,
    );
    arriveFromDesktop();
    const view = mountCard(PRESENCE_FIXTURES.none);

    expect(
      await view.findByText(messages.settings.account.desktopCardOpeningTitle),
    ).toBeDefined();
    expect(
      view.queryByRole("button", { name: messages.common.approve }),
    ).toBeNull();
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: messages.settings.account.desktopOpenApp,
        }),
      );
    });
    expect(open).toHaveBeenCalledWith(desktopUrl);
    expect(link).toHaveBeenCalledTimes(1);

    // The connection store is shared by the module, so the attempt ends on an
    // outcome that returns it to idle: shuffled tests must not inherit a link.
    // Built outside the call, as the test above builds its outcome: inferred
    // inside `resolve`, its error type comes from the union the deferred
    // takes, which the checker does not resolve the same way every run.
    const approvalRequired = Result.ok({
      status: "approval-required",
    } as const);
    await act(async () => {
      settled.resolve(approvalRequired);
      await settled.promise;
    });
    expect(
      await view.findByRole("button", { name: messages.common.approve }),
    ).toBeDefined();
  });

  test("a failed link shows one notice and can be retried", async () => {
    const failed: Awaited<ReturnType<typeof desktopBridge.linkDesktopAccount>> =
      Result.err(new Error("link failed"));
    const approvalRequired = Result.ok({
      status: "approval-required",
    } as const);
    const link = spyOn(desktopBridge, "linkDesktopAccount")
      .mockResolvedValueOnce(failed)
      .mockResolvedValue(approvalRequired);
    const problem = spyOn(userToast, "notifyUserProblem");
    arriveFromDesktop();
    const view = mountCard(PRESENCE_FIXTURES.none);

    expect(
      await view.findByText(messages.settings.account.desktopConnectFailed),
    ).toBeDefined();
    expect(problem.mock.calls).toEqual([
      ["reported", messages.errors.actionFailed],
    ]);

    // Retrying also returns the shared connection store to idle, so later
    // tests start without this failure.
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", { name: messages.common.retry }),
      );
    });
    expect(link).toHaveBeenCalledTimes(2);
    expect(
      view.queryByText(messages.settings.account.desktopConnectFailed),
    ).toBeNull();
  });

  test("an app linked to another account says so and offers to switch it", async () => {
    const conflict = Result.ok({
      status: "refused",
      reason: "account_conflict",
    } as const);
    spyOn(desktopBridge, "linkDesktopAccount").mockResolvedValue(conflict);
    const requestSwitch = spyOn(
      desktopBridge,
      "openDesktopAccountSwitch",
    ).mockImplementation(() => undefined);
    const problem = spyOn(userToast, "notifyUserProblem");
    arriveFromDesktop();
    const view = mountCard(PRESENCE_FIXTURES.none);

    expect(
      await view.findByText(messages.settings.account.desktopAccountConflict),
    ).toBeDefined();
    expect(problem).not.toHaveBeenCalled();
    // The page only asks: the app confirms the switch in its own window.
    expect(requestSwitch).not.toHaveBeenCalled();

    // Switching also returns the shared connection store to idle, so later
    // tests start without this refusal.
    await act(async () => {
      fireEvent.click(
        view.getByRole("button", {
          name: messages.settings.account.desktopSwitchAccount,
        }),
      );
    });
    expect(requestSwitch).toHaveBeenCalledTimes(1);
    expect(
      view.queryByText(messages.settings.account.desktopAccountConflict),
    ).toBeNull();
  });
});
