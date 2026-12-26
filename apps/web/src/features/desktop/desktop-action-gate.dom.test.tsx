import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result } from "better-result";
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
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import type { DesktopAction } from "./desktop-action-gate.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const originalFetch = globalThis.fetch;
// Auth initializes during imports; DOM tests own the network boundary too.
const idleFetch = Object.assign(async () => Response.json(null), {
  preconnect: originalFetch.preconnect,
});
globalThis.fetch = idleFetch;

const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider, focusManager } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { DesktopRequiredDialog, DesktopSetupMenuItem, useDesktopActionGate } =
  await import("@/features/desktop/desktop-action-gate");
const { Menu, MenuPopup } = await import("@stll/ui/menu");
const { desktopPresenceOptions } = await import("./desktop-presence");
const { DesktopConnectionStatus } = await import("./desktop-connection-status");
const { detectDesktopPlatform, MACOS_DMG_URL, WINDOWS_EXE_URL } =
  await import("@/lib/desktop-downloads");
const desktopBridge = await import("@/lib/desktop-bridge");
const { getAnalytics } = await import("@/lib/analytics/provider");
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
    focusManager.setFocused(undefined);
  });
  mock.restore();
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const gate = messages.workspaces.files.desktopGate;

type MountOptions = Pick<
  ComponentProps<typeof DesktopRequiredDialog>,
  "action" | "required"
>;

const mount = ({ action, required }: MountOptions) => {
  const calls: string[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <DesktopRequiredDialog
        action={action}
        onClose={() => {
          calls.push("close");
        }}
        onConnect={() => {
          calls.push("connect");
        }}
        required={required}
      />
    </IntlProvider>,
  );
  return calls;
};

describe("DesktopRequiredDialog", () => {
  test("without the app, says why signing needs it and offers the download", async () => {
    mount({ action: "sign-pdf", required: "none" });

    expect(await screen.findByText(gate.signNone)).toBeDefined();
    expect(screen.getByText(gate.signReason)).toBeDefined();
    expect(screen.getAllByRole("link").length).toBeGreaterThan(0);
  });

  test("an app that is installed but not linked can be connected instead", async () => {
    const calls = mount({ action: "sign-pdf", required: "none" });

    fireEvent.click(
      await screen.findByRole("button", { name: gate.alreadyInstalled }),
    );
    expect(calls).toEqual(["connect"]);
  });

  test("an outdated app is asked to update, with no connect offer", async () => {
    mount({ action: "edit-file", required: "outdated" });

    expect(await screen.findByText(gate.editOutdated)).toBeDefined();
    expect(screen.getByText(gate.editReason)).toBeDefined();
    expect(
      screen.queryByRole("button", { name: gate.alreadyInstalled }),
    ).toBeNull();
  });

  test("renders nothing while no requirement is pending", () => {
    mount({ action: "sign-pdf", required: null });

    expect(screen.queryByText(gate.signNone)).toBeNull();
  });
});

const user = {
  id: "presence-test-user",
  activeOrganizationId: "presence-test-organization",
  email: "presence@example.test",
  name: "Presence test",
  image: null,
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const desktop = {
  version: "1.0.0",
  protocol: 2,
  deviceName: null,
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

const EXPECTED_ACTION_LABELS = {
  current: {
    "edit-file": messages.workspaces.files.desktopEdit.openAction,
    "sign-pdf": gate.signCurrent,
  },
  outdated: { "edit-file": gate.editOutdated, "sign-pdf": gate.signOutdated },
  not_connected: { "edit-file": gate.connect, "sign-pdf": gate.connect },
  none: { "edit-file": gate.editNone, "sign-pdf": gate.signNone },
} as const satisfies Record<
  DesktopPresence["type"],
  Record<DesktopAction, string>
>;

type GateHarnessProps = {
  action: DesktopAction;
  onPerform: () => void;
  onCapture: (run: ReturnType<typeof useDesktopActionGate>["run"]) => void;
};
const GateHarness = ({ action, onPerform, onCapture }: GateHarnessProps) => {
  const desktopGate = useDesktopActionGate(action);
  return (
    <>
      <button
        disabled={desktopGate.isConnecting}
        onClick={() => desktopGate.run(onPerform)}
        type="button"
      >
        {desktopGate.label}
      </button>
      <button onClick={() => onCapture(desktopGate.run)} type="button">
        {messages.common.copy}
      </button>
      <DesktopRequiredDialog {...desktopGate.requiredDialog} />
    </>
  );
};

type MountGateOptions = {
  action: DesktopAction;
  presence?: DesktopPresence | undefined;
  authenticated?: boolean | undefined;
};
const mountGate = ({
  action,
  presence,
  authenticated = true,
}: MountGateOptions) => {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, refetchOnMount: false },
    },
  });
  clients.push(client);
  const options = desktopPresenceOptions({
    userId: user.id,
    organizationId: user.activeOrganizationId,
  });
  if (presence !== undefined) {
    client.setQueryData(options.queryKey, presence);
  }
  const performed: string[] = [];
  const retained: ReturnType<typeof useDesktopActionGate>["run"][] = [];
  const content = (
    <GateHarness
      action={action}
      onPerform={() => {
        performed.push(action);
      }}
      onCapture={(run) => {
        retained.push(run);
      }}
    />
  );
  const view = render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        {authenticated ? (
          <AuthenticatedUserProvider user={user}>
            {content}
          </AuthenticatedUserProvider>
        ) : (
          content
        )}
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { client, options, performed, retained, view };
};

describe("desktop action gate uses observed presence", () => {
  test.each(
    desktopPresenceSchema.options.map(({ entries }) => entries.type.literal),
  )(
    "%s presents both desktop actions and preserves their availability",
    async (presence) => {
      for (const action of Object.keys(EXPECTED_ACTION_LABELS[presence])) {
        if (action !== "edit-file" && action !== "sign-pdf") {
          panic(`Unexpected test action: ${action}`);
        }
        const { view, performed } = mountGate({
          action,
          presence: PRESENCE_FIXTURES[presence],
        });
        const trigger = view.getByRole("button", {
          name: EXPECTED_ACTION_LABELS[presence][action],
        });
        expect(isDisabledControl(trigger)).toBe(false);
        if (presence === "current") {
          fireEvent.click(trigger);
          expect(performed).toEqual([action]);
          expect(screen.queryByRole("dialog")).toBeNull();
        }
        if (presence === "none" || presence === "outdated") {
          fireEvent.click(trigger);
          expect(await screen.findByRole("dialog")).toBeDefined();
          expect(performed).toEqual([]);
          expect(
            screen.getByText(
              action === "sign-pdf" ? gate.signReason : gate.editReason,
            ),
          ).toBeDefined();
          expect(screen.getAllByRole("link").length).toBeGreaterThan(0);
        }
        view.unmount();
      }
    },
  );

  test.each(Object.keys(EXPECTED_ACTION_LABELS.not_connected))(
    "an unlinked desktop connects once without performing %s or offering a download",
    async (action) => {
      if (action !== "edit-file" && action !== "sign-pdf") {
        panic(`Unexpected test action: ${action}`);
      }
      const started = Result.ok({ status: "started" } as const);
      const connect = spyOn(
        desktopBridge,
        "linkDesktopAccount",
      ).mockResolvedValue(started);
      const { performed, view } = mountGate({
        action,
        presence: PRESENCE_FIXTURES.not_connected,
      });
      const trigger = view.getByRole("button", { name: gate.connect });
      await act(async () => {
        fireEvent.click(trigger);
      });
      expect(connect).toHaveBeenCalledTimes(1);
      expect(performed).toEqual([]);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText(gate.signReason)).toBeNull();
      expect(screen.queryByText(gate.editReason)).toBeNull();
      expect(screen.queryByRole("link")).toBeNull();
    },
  );

  test("a pending observation keeps the signing action enabled and opens its workflow", async () => {
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = Object.assign(async () => await response.promise, {
      preconnect: originalFetch.preconnect,
    });
    const { client, options, performed, view } = mountGate({
      action: "sign-pdf",
    });
    await waitFor(() =>
      expect(client.getQueryState(options.queryKey)?.fetchStatus).toBe(
        "fetching",
      ),
    );
    const trigger = view.getByRole("button", { name: gate.signCurrent });
    expect(isDisabledControl(trigger)).toBe(false);
    fireEvent.click(trigger);
    expect(performed).toEqual(["sign-pdf"]);
    expect(screen.queryByRole("dialog")).toBeNull();
    response.resolve(Response.json(PRESENCE_FIXTURES.current));
    await waitFor(() =>
      expect(client.getQueryState(options.queryKey)?.status).toBe("success"),
    );
  });

  test("a failed observation keeps the desktop open action enabled", async () => {
    const captureError = spyOn(
      getAnalytics(),
      "captureError",
    ).mockImplementation(() => undefined);
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({ message: "Presence unavailable" }, { status: 503 }),
      { preconnect: originalFetch.preconnect },
    );
    const { client, options, performed, view } = mountGate({
      action: "edit-file",
    });
    await waitFor(() =>
      expect(client.getQueryState(options.queryKey)?.status).toBe("error"),
    );
    const queryError = client.getQueryState(options.queryKey)?.error;
    expect(queryError).toBeDefined();
    expect(queryError).not.toBeNull();
    expect(captureError).toHaveBeenCalledTimes(1);
    expect(captureError).toHaveBeenCalledWith(
      queryError,
      expect.objectContaining({
        fingerprintKey: expect.any(String),
        scope: { type: "handler", handlerId: expect.any(String) },
      }),
    );
    const trigger = view.getByRole("button", {
      name: messages.workspaces.files.desktopEdit.openAction,
    });
    expect(isDisabledControl(trigger)).toBe(false);
    fireEvent.click(trigger);
    expect(performed).toEqual(["edit-file"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("anonymous surfaces enable the deep link without querying account presence", () => {
    let calls = 0;
    globalThis.fetch = Object.assign(
      async () => {
        calls += 1;
        return Response.json(PRESENCE_FIXTURES.none);
      },
      { preconnect: originalFetch.preconnect },
    );
    const { performed, view } = mountGate({
      action: "edit-file",
      authenticated: false,
    });
    fireEvent.click(
      view.getByRole("button", {
        name: messages.workspaces.files.desktopEdit.openAction,
      }),
    );
    expect(performed).toEqual(["edit-file"]);
    expect(calls).toBe(0);
  });

  test("a refetch error enables the deep link even when cached presence required download", async () => {
    globalThis.fetch = Object.assign(
      async () =>
        Response.json({ message: "Presence unavailable" }, { status: 503 }),
      { preconnect: originalFetch.preconnect },
    );
    const { client, options, performed, view } = mountGate({
      action: "sign-pdf",
      presence: PRESENCE_FIXTURES.none,
    });
    expect(view.getByRole("button", { name: gate.signNone })).toBeDefined();
    await act(
      async () =>
        await client.invalidateQueries({ queryKey: options.queryKey }),
    );
    await waitFor(() =>
      expect(client.getQueryState(options.queryKey)?.status).toBe("error"),
    );
    const trigger = view.getByRole("button", { name: gate.signCurrent });
    expect(isDisabledControl(trigger)).toBe(false);
    fireEvent.click(trigger);
    expect(performed).toEqual(["sign-pdf"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("returning to a focused window refreshes presence before its cache becomes stale", async () => {
    globalThis.fetch = Object.assign(
      async () => Response.json(PRESENCE_FIXTURES.current),
      { preconnect: originalFetch.preconnect },
    );
    const { client, options, view } = mountGate({
      action: "sign-pdf",
      presence: PRESENCE_FIXTURES.none,
    });
    expect(view.getByRole("button", { name: gate.signNone })).toBeDefined();
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() =>
      expect(client.getQueryData(options.queryKey)?.type).toBe("current"),
    );
    expect(
      isDisabledControl(view.getByRole("button", { name: gate.signCurrent })),
    ).toBe(false);
  });

  test("a retained desktop action asks for download after the presence becomes absent", async () => {
    const { client, options, retained, view } = mountGate({
      action: "sign-pdf",
      presence: PRESENCE_FIXTURES.current,
    });
    fireEvent.click(view.getByRole("button", { name: messages.common.copy }));
    const run = retained.at(0);
    if (run === undefined) {
      panic("The desktop action was not captured");
    }
    await act(async () => {
      client.setQueryData(options.queryKey, PRESENCE_FIXTURES.none);
    });
    await waitFor(() =>
      expect(view.getByRole("button", { name: gate.signNone })).toBeDefined(),
    );
    const performed: string[] = [];
    await act(async () => {
      run(() => {
        performed.push("sign");
      });
    });
    expect(await screen.findByRole("dialog")).toBeDefined();
    expect(screen.getByText(gate.signReason)).toBeDefined();
    expect(performed).toEqual([]);
  });

  test("a retained desktop action performs after the desktop app becomes current", async () => {
    const { client, options, retained, view } = mountGate({
      action: "edit-file",
      presence: PRESENCE_FIXTURES.none,
    });
    fireEvent.click(view.getByRole("button", { name: messages.common.copy }));
    const run = retained.at(0);
    if (run === undefined) {
      panic("The desktop action was not captured");
    }
    await act(async () => {
      client.setQueryData(options.queryKey, PRESENCE_FIXTURES.current);
    });
    await waitFor(() =>
      expect(
        view.getByRole("button", {
          name: messages.workspaces.files.desktopEdit.openAction,
        }),
      ).toBeDefined(),
    );
    const performed: string[] = [];
    await act(async () => {
      run(() => {
        performed.push("open");
      });
    });
    expect(performed).toEqual(["open"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

const SetupMenuHarness = ({ action }: { action: DesktopAction }) => {
  const desktopGate = useDesktopActionGate(action);
  return (
    <>
      <Menu open>
        <MenuPopup>
          <DesktopSetupMenuItem
            onSetUp={desktopGate.setUp}
            status={desktopGate.status}
          />
        </MenuPopup>
      </Menu>
      <DesktopRequiredDialog {...desktopGate.requiredDialog} />
    </>
  );
};

const mountSetupMenu = (presence: DesktopPresence) => {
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
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <SetupMenuHarness action="sign-pdf" />
        </AuthenticatedUserProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
};

describe("desktop status line in a menu", () => {
  test("a current app shows no status line", () => {
    mountSetupMenu(PRESENCE_FIXTURES.current);

    expect(screen.queryByRole("menuitem")).toBeNull();
  });

  test("an unlinked app is connected from its status line", async () => {
    const started = Result.ok({ status: "started" } as const);
    const connect = spyOn(
      desktopBridge,
      "linkDesktopAccount",
    ).mockResolvedValue(started);
    mountSetupMenu(PRESENCE_FIXTURES.not_connected);

    await act(async () => {
      fireEvent.click(
        await screen.findByRole("menuitem", { name: gate.connect }),
      );
    });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test.each([
    { presence: PRESENCE_FIXTURES.none, label: gate.download },
    { presence: PRESENCE_FIXTURES.outdated, label: gate.update },
  ])(
    "$presence.type opens the install or update dialog from its status line",
    async ({ presence, label }) => {
      mountSetupMenu(presence);

      fireEvent.click(await screen.findByRole("menuitem", { name: label }));
      expect(await screen.findByRole("dialog")).toBeDefined();
      expect(screen.getByText(gate.signReason)).toBeDefined();
    },
  );
});

describe("desktop account update requirement", () => {
  test("a pre-device-proof desktop challenge is scrubbed and offers the platform update without network or a new deep link", async () => {
    const originalHref = window.location.href;
    const requests: unknown[] = [];
    globalThis.fetch = Object.assign(
      async (request: RequestInfo | URL) => {
        requests.push(request);
        throw new TypeError(
          "Legacy desktop refusal must precede all network services",
        );
      },
      { preconnect: originalFetch.preconnect },
    );
    try {
      const challenge = new URLSearchParams({
        correlationId: "90123344-5566-7788-9900-aabbccddeeff",
        verifierHash: "a".repeat(64),
        portSecret: "b".repeat(64),
        protocol: "4",
      });
      window.location.hash = `desktop-account?${challenge.toString()}`;
      const outcome = await desktopBridge.linkDesktopAccount({
        apiBaseUrl: "https://api.example.test",
        approval: "explicit",
        onDesktopOpening: () => {
          panic("Legacy desktop must not open the app");
        },
      });
      expect(outcome.isOk()).toBe(true);
      if (outcome.isErr()) {
        panic(
          "Legacy desktop must produce a successful update-required refusal",
        );
      }
      expect(outcome.value).toEqual({ status: "update-required" });
      if (outcome.value.status !== "update-required") {
        panic("Legacy desktop must not connect or start another deep link");
      }
      expect(window.location.hash).toBe("");
      expect(window.location.protocol).toBe("http:");
      expect(requests).toEqual([]);
      render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <DesktopConnectionStatus
            onSwitchAccount={() => undefined}
            state={outcome.value}
          />
        </IntlProvider>,
      );
      expect(
        await screen.findByText(
          messages.workspaces.files.desktopEdit.updateRequiredTitle,
        ),
      ).toBeDefined();
      const platform = detectDesktopPlatform();
      const downloadLabel =
        platform === "mac"
          ? messages.settings.account.desktopDownloadMac
          : messages.settings.account.desktopDownloadWindows;
      const downloadHref = platform === "mac" ? MACOS_DMG_URL : WINDOWS_EXE_URL;
      expect(
        screen.getByRole("link", { name: downloadLabel }).getAttribute("href"),
      ).toBe(downloadHref);
      expect(
        screen.queryByText(messages.settings.account.desktopConnectFailed),
      ).toBeNull();
      expect(requests).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      window.history.replaceState(null, "", originalHref);
    }
  });
});
