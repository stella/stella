import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import {
  SHAREPOINT_ORGANIZATION_ACCESS,
  SHAREPOINT_SYNC_AVAILABILITY,
  type SharepointSyncAvailability,
} from "@stll/api-contract/sharepoint";
import { SHAREPOINT_ACCESS_POLICY } from "@stll/api-contract/sharepoint-access";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/tools",
});
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { stellaToast } = await import("@stll/ui/toast");
const { SharepointCard } = await import("./sharepoint-card");

afterEach(async () => {
  await act(async () => cleanup());
  mock.restore();
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const USER = {
  activeOrganizationId: "organization-fixture",
  id: "admin",
  email: "admin@example.test",
  image: null,
  name: "Admin",
  preferredName: null,
  timezoneId: "Europe/Rome",
  wordEditShortcut: null,
};

const fileWrite = messages.sharepoint.admin.fileWrite;

/** An organization with SharePoint off, as the API answers it today. */
const refuseOff = () =>
  Response.json({ message: "SharePoint is not enabled" }, { status: 403 });
/** The same, as a state instead of a refusal. */
const nameOff = () =>
  Response.json({ type: SHAREPOINT_ORGANIZATION_ACCESS.disabled });

const mount = async ({
  enabledCapabilities,
  sync = SHAREPOINT_SYNC_AVAILABILITY.available,
  role = "owner",
  sharepointOn = true,
  offAnswer = refuseOff,
  refuseFileWrite = false,
}: {
  enabledCapabilities: Microsoft365Capability[];
  sync?: SharepointSyncAvailability;
  role?: "owner" | "member";
  /** Whether the organization turned SharePoint on. */
  sharepointOn?: boolean;
  /** How the API says that it is off. */
  offAnswer?: () => Response;
  refuseFileWrite?: boolean;
}) => {
  const writes: { path: string; body: unknown }[] = [];
  let capabilities = enabledCapabilities;
  let on = sharepointOn;
  let offered = true;
  let availability = sync;
  let reads = 0;
  // Reads and writes in the order the server saw them.
  const requests: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(
        input instanceof Request
          ? input
          : new URL(String(input), "http://localhost:3000"),
        init,
      );
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/auth/get-session")) {
        return Response.json({
          session: {
            userId: USER.id,
            activeOrganizationId: USER.activeOrganizationId,
          },
          user: { id: USER.id, email: USER.email, name: USER.name },
        });
      }
      if (pathname.endsWith("/sharepoint/connection")) {
        reads += 1;
        requests.push("read");
        if (!offered) {
          return Response.json({ message: "Not found" }, { status: 404 });
        }
        if (!on) {
          return offAnswer();
        }
        return Response.json({
          connection: null,
          enabledCapabilities: capabilities,
          sync: availability,
          accessPolicy: SHAREPOINT_ACCESS_POLICY.off,
        });
      }
      if (
        request.method === "PUT" &&
        pathname.endsWith("/sharepoint/enablement")
      ) {
        const body: unknown = await request.json();
        writes.push({ path: pathname, body });
        // As the API: turning it on sets only the opt-in, and turning it off
        // cleared every other capability.
        on =
          typeof body === "object" && body !== null && "enabled" in body
            ? body.enabled === true
            : on;
        capabilities = on ? ["files.read"] : [];
        return Response.json({ enabled: on });
      }
      if (
        request.method === "PUT" &&
        pathname.endsWith("/sharepoint/capabilities")
      ) {
        const body: unknown = await request.json();
        writes.push({ path: pathname, body });
        requests.push(refuseFileWrite ? "refused write" : "write");
        if (refuseFileWrite) {
          return Response.json({ message: "Refused" }, { status: 400 });
        }
        if (
          typeof body === "object" &&
          body !== null &&
          "capabilities" in body &&
          Array.isArray(body.capabilities)
        ) {
          capabilities = body.capabilities;
        }
        return Response.json(body);
      }
      return Response.json(
        { message: `Unexpected request: ${pathname}` },
        { status: 500 },
      );
    },
    { preconnect: () => undefined },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  await queryClient.query(sessionOptions);
  queryClient.setQueryData(roleOptions.queryKey, role);
  render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider user={USER}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <SharepointCard />
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );
  return {
    writes,
    reads: () => reads,
    requests,
    enableCalendar: () => {
      capabilities = [...capabilities, "calendar.read"];
    },
    withdraw: (gate: "organization" | "deployment" | "sync") => {
      if (gate === "organization") {
        on = false;
      } else if (gate === "deployment") {
        offered = false;
      } else {
        availability = SHAREPOINT_SYNC_AVAILABILITY.unavailable;
      }
    },
  };
};

const fileWriteSwitch = async () =>
  await screen.findByRole("switch", { name: fileWrite.title });

test("allowing members to save files keeps calendar reading on", async () => {
  const server = await mount({
    enabledCapabilities: ["files.read", "calendar.read"],
  });

  const toggle = await fileWriteSwitch();
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);

  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)?.body).toEqual({
    expectedCapabilities: ["files.read", "calendar.read"],
    capabilities: ["files.read", "calendar.read", "files.readwrite"],
  });
  await waitFor(async () =>
    expect((await fileWriteSwitch()).getAttribute("aria-checked")).toBe("true"),
  );
});

test("turning saving off keeps reading files and calendars on", async () => {
  const server = await mount({
    enabledCapabilities: ["files.read", "calendar.read", "files.readwrite"],
  });

  const toggle = await fileWriteSwitch();
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);

  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)?.body).toEqual({
    expectedCapabilities: ["files.read", "calendar.read", "files.readwrite"],
    capabilities: ["files.read", "calendar.read"],
  });
});

test("saving preserves newly granted calendar access", async () => {
  const server = await mount({ enabledCapabilities: ["files.read"] });
  const toggle = await fileWriteSwitch();
  server.enableCalendar();
  fireEvent.click(toggle);

  await waitFor(() => expect(server.writes).toHaveLength(1));
  expect(server.writes.at(0)?.body).toEqual({
    expectedCapabilities: ["files.read", "calendar.read"],
    capabilities: ["files.read", "calendar.read", "files.readwrite"],
  });
});

for (const { gate } of [
  { gate: "organization" },
  { gate: "deployment" },
  { gate: "sync" },
] as const) {
  test(`a stale switch sends no write after losing ${gate} access`, async () => {
    const server = await mount({ enabledCapabilities: ["files.read"] });
    const toggle = await fileWriteSwitch();
    server.withdraw(gate);
    fireEvent.click(toggle);

    await waitFor(() => {
      expect(
        screen.queryByRole("switch", { name: fileWrite.title }) === null,
      ).toBe(true);
    });
    expect(server.writes).toEqual([]);
  });
}

test("a deployment that keeps no file up to date offers no saving", async () => {
  await mount({
    enabledCapabilities: ["files.read"],
    sync: SHAREPOINT_SYNC_AVAILABILITY.unavailable,
  });

  expect(
    await screen.findByRole("switch", {
      name: messages.sharepoint.admin.toggleLabel,
    }),
  ).toBeDefined();
  expect(screen.queryByRole("switch", { name: fileWrite.title })).toBeNull();
});

test.each([
  { answer: "refused", offAnswer: refuseOff },
  { answer: "named", offAnswer: nameOff },
])(
  "an organization with SharePoint off, $answer by the API, offers no saving",
  async ({ offAnswer }) => {
    await mount({ enabledCapabilities: [], sharepointOn: false, offAnswer });

    const toggle = await screen.findByRole("switch", {
      name: messages.sharepoint.admin.toggleLabel,
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByRole("switch", { name: fileWrite.title })).toBeNull();
  },
);

test("a member who may not change settings sees the switch but cannot use it", async () => {
  const server = await mount({
    enabledCapabilities: ["files.read"],
    role: "member",
  });

  const toggle = await fileWriteSwitch();
  expect(
    isDisabledControl(toggle) || Object.hasOwn(toggle.dataset, "disabled"),
  ).toBe(true);
  fireEvent.click(toggle);
  expect(server.writes).toEqual([]);
});

const sharepointSwitch = async () =>
  await screen.findByRole("switch", {
    name: messages.sharepoint.admin.toggleLabel,
  });

test("turning SharePoint on turns saving on with it where files are kept up to date", async () => {
  const server = await mount({ enabledCapabilities: [], sharepointOn: false });

  fireEvent.click(await sharepointSwitch());

  await waitFor(() => expect(server.writes).toHaveLength(2));
  expect(server.writes).toEqual([
    { path: "/v1/sharepoint/enablement", body: { enabled: true } },
    {
      path: "/v1/sharepoint/capabilities",
      body: {
        expectedCapabilities: ["files.read"],
        capabilities: ["files.read", "files.readwrite"],
      },
    },
  ]);
  await waitFor(async () =>
    expect((await fileWriteSwitch()).getAttribute("aria-checked")).toBe("true"),
  );
});

test("turning SharePoint on where no file is kept up to date leaves saving off", async () => {
  const server = await mount({
    enabledCapabilities: [],
    sharepointOn: false,
    sync: SHAREPOINT_SYNC_AVAILABILITY.unavailable,
  });

  fireEvent.click(await sharepointSwitch());

  await waitFor(async () =>
    expect((await sharepointSwitch()).getAttribute("aria-checked")).toBe(
      "true",
    ),
  );
  expect(server.writes).toEqual([
    { path: "/v1/sharepoint/enablement", body: { enabled: true } },
  ]);
  expect(screen.queryByRole("switch", { name: fileWrite.title })).toBeNull();
});

test("saving turned off stays off while SharePoint stays on", async () => {
  const server = await mount({
    enabledCapabilities: ["files.read", "files.readwrite"],
  });

  fireEvent.click(await fileWriteSwitch());

  // The settings are read again after the write; nothing turns saving back.
  await waitFor(() => expect(server.reads()).toBeGreaterThan(1));
  await waitFor(async () =>
    expect((await fileWriteSwitch()).getAttribute("aria-checked")).toBe(
      "false",
    ),
  );
  expect((await sharepointSwitch()).getAttribute("aria-checked")).toBe("true");
  expect(server.writes).toEqual([
    {
      path: "/v1/sharepoint/capabilities",
      body: {
        expectedCapabilities: ["files.read", "files.readwrite"],
        capabilities: ["files.read"],
      },
    },
  ]);
});

test("SharePoint shows as on when saving files with it is refused", async () => {
  const server = await mount({
    enabledCapabilities: [],
    sharepointOn: false,
    refuseFileWrite: true,
  });

  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");

  fireEvent.click(await sharepointSwitch());

  await waitFor(() => expect(server.writes).toHaveLength(2));
  await waitFor(async () =>
    expect((await sharepointSwitch()).getAttribute("aria-checked")).toBe(
      "true",
    ),
  );
  expect((await fileWriteSwitch()).getAttribute("aria-checked")).toBe("false");
  // What shows was read after the refused write, not only before it.
  await waitFor(() => expect(server.requests.at(-1)).toBe("read"));
  expect(server.requests).toContain("refused write");
  await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(toast.mock.calls.at(0)?.at(0)).toMatchObject({
    title: messages.errors.actionFailed,
  });
});
