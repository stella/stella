import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { DetachedWindowAPI } from "happy-dom";

import {
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_EXTENSION_MESSAGE_SOURCE,
  BROWSER_EXTENSION_STATUS,
  BROWSER_EXTENSION_STORE_URL,
  type BrowserExtensionResponse,
  type BrowserExtensionStatus,
  PRODUCTION_STELLA_ORIGINS,
} from "@stll/api-contract/browser-control";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { restoreRealTimers } from "@stll/property-testing/fake-timers";

import arMessages from "@/i18n/langs/ar.json";
import messages from "@/i18n/langs/en.json";

// Not a hosted origin: the store build never connects here, so no store link.
const TEST_URL = "https://app.stella.test";
GlobalRegistrator.register({ url: TEST_URL });
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const router = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { BrowserExtensionChip } = await import("./browser-extension-chip");
const {
  BROWSER_EXTENSION_ANNOUNCEMENT_DEADLINE_MS,
  getBrowserExtensionState,
  mountBrowserExtensionBridge,
} = await import("@/features/chat/browser-control/browser-extension-bridge");

const originalNavigator = Object.getOwnPropertyDescriptor(
  globalThis,
  "navigator",
);
let unmountBridge: (() => void) | undefined;

const visit = (url: string) => {
  const happyDom: unknown = Reflect.get(globalThis, "happyDOM");
  if (!(happyDom instanceof DetachedWindowAPI)) {
    throw new TypeError("Missing HappyDOM browser lifecycle");
  }
  happyDom.setURL(url);
};

beforeEach(() => {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: window.navigator,
  });
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36",
  });
  unmountBridge = mountBrowserExtensionBridge();
});

afterEach(() => {
  cleanup();
  unmountBridge?.();
  unmountBridge = undefined;
  restoreRealTimers();
  visit(TEST_URL);
  if (originalNavigator) {
    Object.defineProperty(globalThis, "navigator", originalNavigator);
  } else {
    Reflect.deleteProperty(globalThis, "navigator");
  }
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const report = async ({
  allSitesGranted,
  controllerId,
}: {
  allSitesGranted: boolean;
  controllerId: string | null;
}) => {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          allSitesGranted,
          controlledTabId: null,
          controllerId,
          protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
          requestId: "chip-state",
          source: BROWSER_EXTENSION_MESSAGE_SOURCE.extension,
          type: "pong",
        } satisfies BrowserExtensionResponse,
        origin: window.location.origin,
        source: window,
      }),
    );
  });
};

/** An extension on another protocol announces itself in a shape this tab rejects. */
const announceVersion = async (protocolVersion: number) => {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: {
          allSitesGranted: true,
          protocolVersion,
          requestId: "extension-ready",
          source: BROWSER_EXTENSION_MESSAGE_SOURCE.extension,
          type: "pong",
        },
        origin: window.location.origin,
        source: window,
      }),
    );
  });
};

const showChip = () =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <BrowserExtensionChip />
    </IntlProvider>,
  );

// The connected state links to a settings route, so it mounts in a router.
const showChipInRouter = async () => {
  const rootRoute = router.createRootRoute({
    component: () => (
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <BrowserExtensionChip />
      </IntlProvider>
    ),
  });
  const appRouter = router.createRouter({
    history: router.createMemoryHistory({ initialEntries: ["/"] }),
    isServer: false,
    routeTree: rootRoute,
  });
  await appRouter.load();
  render(<router.RouterProvider router={appRouter} />);
};

const openInstallPopover = async () => {
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.chat.browserExtension.install,
    }),
  );
  expect(
    await screen.findByText(messages.chat.browserExtension.installDescription),
  ).toBeTruthy();
};

// Total over the contract: adding a bridge state requires choosing and exercising its UI.
const states = {
  [BROWSER_EXTENSION_STATUS.checking]: async () => undefined,
  [BROWSER_EXTENSION_STATUS.unsupportedBrowser]: async () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 Firefox/140.0",
    });
  },
  [BROWSER_EXTENSION_STATUS.unsupportedDevice]: async () => {
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (iPhone) CriOS/140.0 Safari/604.1",
    });
  },
  [BROWSER_EXTENSION_STATUS.notInstalled]: async () => {
    // Restart under the fake clock so only the announcement deadline advances.
    unmountBridge?.();
    jest.useFakeTimers();
    unmountBridge = mountBrowserExtensionBridge();
    await act(async () => {
      jest.advanceTimersByTime(BROWSER_EXTENSION_ANNOUNCEMENT_DEADLINE_MS);
    });
    restoreRealTimers();
  },
  [BROWSER_EXTENSION_STATUS.needsSiteAccess]: async () => {
    await report({ allSitesGranted: false, controllerId: null });
  },
  [BROWSER_EXTENSION_STATUS.notPaired]: async () => {
    await report({ allSitesGranted: true, controllerId: null });
  },
  [BROWSER_EXTENSION_STATUS.connected]: async () => {
    await report({ allSitesGranted: true, controllerId: "controller-1" });
  },
  [BROWSER_EXTENSION_STATUS.extensionOutdated]: async () => {
    await announceVersion(BROWSER_CONTROL_PROTOCOL_VERSION - 1);
  },
  [BROWSER_EXTENSION_STATUS.stellaOutdated]: async () => {
    await announceVersion(BROWSER_CONTROL_PROTOCOL_VERSION + 1);
  },
} satisfies Record<BrowserExtensionStatus, () => Promise<void>>;

const expectSteps = async (label: string, description: string) => {
  fireEvent.click(screen.getByRole("button", { name: label }));
  expect(await screen.findByText(description)).toBeTruthy();
  expect(screen.queryByRole("link")).toBeNull();
};

for (const status of Object.values(BROWSER_EXTENSION_STATUS)) {
  test(`the live bridge renders ${status}`, async () => {
    await states[status]();
    expect(getBrowserExtensionState().status).toBe(status);
    const ui = showChip();
    switch (status) {
      case BROWSER_EXTENSION_STATUS.checking:
      case BROWSER_EXTENSION_STATUS.unsupportedBrowser:
      case BROWSER_EXTENSION_STATUS.unsupportedDevice:
        expect(ui.container.innerHTML).toBe("");
        break;
      case BROWSER_EXTENSION_STATUS.connected:
        expect(
          screen.getByRole("button", {
            name: messages.chat.browserExtension.connected,
          }),
        ).toBeTruthy();
        break;
      case BROWSER_EXTENSION_STATUS.needsSiteAccess:
      case BROWSER_EXTENSION_STATUS.notPaired:
        expect(
          screen.queryByRole("button", {
            name: messages.chat.browserExtension.connected,
          }),
        ).toBeNull();
        fireEvent.click(
          screen.getByRole("button", {
            name: messages.chat.browserExtension.connect,
          }),
        );
        expect(
          await screen.findByText(
            status === BROWSER_EXTENSION_STATUS.needsSiteAccess
              ? messages.chat.browserExtension.siteAccessDescription
              : messages.chat.browserExtension.connectDescription,
          ),
        ).toBeTruthy();
        expect(screen.queryByRole("link")).toBeNull();
        break;
      case BROWSER_EXTENSION_STATUS.notInstalled:
        fireEvent.click(
          screen.getByRole("button", {
            name: messages.chat.browserExtension.install,
          }),
        );
        expect(
          await screen.findByText(
            messages.chat.browserExtension.installDescription,
          ),
        ).toBeTruthy();
        expect(screen.queryByRole("link")).toBeNull();
        break;
      case BROWSER_EXTENSION_STATUS.extensionOutdated:
        await expectSteps(
          messages.chat.browserExtension.updating,
          messages.chat.browserExtension.updatingDescription,
        );
        break;
      case BROWSER_EXTENSION_STATUS.stellaOutdated:
        await expectSteps(
          messages.chat.browserExtension.reload,
          messages.chat.browserExtension.reloadDescription,
        );
        break;
    }
  });
}

test("the mounted chip changes from checking to install when the announcement deadline expires", async () => {
  unmountBridge?.();
  jest.useFakeTimers();
  unmountBridge = mountBrowserExtensionBridge();
  const ui = showChip();
  expect(ui.container.innerHTML).toBe("");
  await act(async () => {
    jest.advanceTimersByTime(BROWSER_EXTENSION_ANNOUNCEMENT_DEADLINE_MS);
  });
  expect(
    screen.getByRole("button", {
      name: messages.chat.browserExtension.install,
    }),
  ).toBeTruthy();
});

test("the connected chip names its state, explains the plugin and links to allowed sites", async () => {
  await states[BROWSER_EXTENSION_STATUS.connected]();
  await showChipInRouter();
  const trigger = await screen.findByRole("button", {
    name: messages.chat.browserExtension.connected,
  });
  expect(
    document.querySelector(
      `[id="${trigger.getAttribute("aria-describedby") ?? ""}"]`,
    )?.textContent,
  ).toBe(messages.chat.browserExtensionPreview.connected);

  fireEvent.click(trigger);
  expect(
    await screen.findByText(
      messages.chat.browserExtension.connectedDescription,
    ),
  ).toBeTruthy();
  expect(screen.getByText(messages.common.connected)).toBeTruthy();
  const manageLink = screen.getByRole("link", {
    name: messages.chat.browserExtension.manageSites,
  });
  expect(manageLink.getAttribute("href")).toBe("/settings/account/connections");
});

test("the not-installed chip describes its state before clicking", async () => {
  await states[BROWSER_EXTENSION_STATUS.notInstalled]();
  showChip();
  const trigger = screen.getByRole("button", {
    name: messages.chat.browserExtension.install,
  });
  expect(
    document.querySelector(
      `[id="${trigger.getAttribute("aria-describedby") ?? ""}"]`,
    )?.textContent,
  ).toBe(messages.chat.browserExtensionPreview.notInstalled);
});

for (const origin of PRODUCTION_STELLA_ORIGINS) {
  test(`the install popover links to the extension store on ${origin}`, async () => {
    visit(`${origin}/chat`);
    await states[BROWSER_EXTENSION_STATUS.notInstalled]();
    showChip();
    await openInstallPopover();
    const link = screen.getByRole("link", {
      name: messages.common.addToChrome,
    });
    expect(link.getAttribute("href")).toBe(BROWSER_EXTENSION_STORE_URL);
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });
}

test("the install popover stays text-only where the store build never connects", async () => {
  await states[BROWSER_EXTENSION_STATUS.notInstalled]();
  showChip();
  await openInstallPopover();
  expect(screen.queryByRole("link")).toBeNull();
});

test("pongs update the mounted chip and a missing controller never shows connected", async () => {
  showChip();
  expect(
    screen.queryByRole("button", {
      name: messages.chat.browserExtension.connected,
    }),
  ).toBeNull();
  await report({ allSitesGranted: true, controllerId: null });
  expect(
    screen.queryByRole("button", {
      name: messages.chat.browserExtension.connected,
    }),
  ).toBeNull();
  expect(
    screen.getByRole("button", {
      name: messages.chat.browserExtension.connect,
    }),
  ).toBeTruthy();
  await report({ allSitesGranted: true, controllerId: "controller-1" });
  expect(
    screen.getByRole("button", {
      name: messages.chat.browserExtension.connected,
    }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", {
      name: messages.chat.browserExtension.connect,
    }),
  ).toBeNull();
  await report({ allSitesGranted: true, controllerId: null });
  expect(
    screen.queryByRole("button", {
      name: messages.chat.browserExtension.connected,
    }),
  ).toBeNull();
  expect(
    screen.getByRole("button", {
      name: messages.chat.browserExtension.connect,
    }),
  ).toBeTruthy();
});

test("Arabic setup uses the translated instructions and label", async () => {
  await states[BROWSER_EXTENSION_STATUS.notPaired]();
  render(
    <IntlProvider locale="ar" messages={arMessages} timeZone="UTC">
      <div dir="rtl">
        <BrowserExtensionChip />
      </div>
    </IntlProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: arMessages.chat.browserExtension.connect,
    }),
  );
  expect(
    await screen.findByText(
      arMessages.chat.browserExtension.connectDescription,
    ),
  ).toBeTruthy();
});
