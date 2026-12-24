import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import fc from "fast-check";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { assertProperty } from "@stll/property-testing";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { MEMBER_SESSION } from "@/lib/account/auth-session.test-fixtures";

GlobalRegistrator.register({ url: "http://localhost:3000/settings" });

const ORGANIZATION = "settings-org-a";
const OTHER_ORGANIZATION = "settings-org-b";

const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    throw new Error(`Unexpected request: ${request.method} ${request.url}`);
  },
  { preconnect: () => undefined },
);

const { QueryClient, QueryClientProvider, QueryObserver, queryOptions } =
  await import("@tanstack/react-query");
const testing = await import("@testing-library/react");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { APIError } = await import("@/lib/errors/api");
const { resetUserErrorReportDedupeForTests } =
  await import("@/lib/errors/user-toast");
const { createAppQueryClient } = await import("@/lib/react-query");
const { stellaToast } = await import("@stll/ui/toast");
const { setPageMember } = await import("@/lib/account/page-member");
const { SettingsOrganizationChangedError } =
  await import("@/lib/organization/settings-write");
const { resourceMutation } = await import("@/lib/workspace-realtime");
const { resourceQueryOptions } =
  await import("@/lib/workspaces/resource-query-options");
const { SETTINGS_SAVE_ORDER } = await import("./settings-save-order.logic");
const { useSettingsMutation } = await import("./use-settings-mutation");

afterEach(() => {
  testing.cleanup();
  mock.restore();
  resetUserErrorReportDedupeForTests();
  setPageMember(null);
});
afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

type InFlight = {
  value: number;
  settle: ReturnType<typeof Promise.withResolvers<number>>;
};

type Step =
  { kind: "submit" } | { kind: "settle"; pick: number; succeeds: boolean };

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constant({ kind: "submit" as const }),
  fc.record({
    kind: fc.constant("settle" as const),
    pick: fc.nat(),
    succeeds: fc.boolean(),
  }),
);

// Lets every queued mutation that is allowed to start reach the transport:
// TanStack continues the next scoped mutation from a settled promise chain.
const drain = async () =>
  await testing.act(async () => await Promise.resolve());

const mountSettingsMutation = ({
  client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  }),
  errorToast,
}: {
  client?: InstanceType<typeof QueryClient>;
  errorToast?: { title: string };
} = {}) => {
  const inFlight: InFlight[] = [];
  // Values the fake server has committed, in commit order.
  const applied: number[] = [];
  // Values in the order the transport sent them.
  const sent: number[] = [];
  let maxConcurrent = 0;
  // Errors the hook reported through `onError`, in order.
  const errors: unknown[] = [];
  // Values the hook confirmed through `onSuccess`, in order.
  const confirmed: number[] = [];
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <AuthenticatedUserProvider
        user={{
          activeOrganizationId: ORGANIZATION,
          email: "admin@example.com",
          id: "user",
          image: null,
          name: "Admin",
          preferredName: null,
          timezoneId: "UTC",
          wordEditShortcut: null,
        }}
      >
        {children}
      </AuthenticatedUserProvider>
    </QueryClientProvider>
  );
  const save = resourceMutation({
    mutation: "updateOrganizationSettings",
    queryClient: client,
    scope: { type: "organization" },
    mutationFn: async (value: number) => {
      const settle = Promise.withResolvers<number>();
      sent.push(value);
      inFlight.push({ value, settle });
      maxConcurrent = Math.max(maxConcurrent, inFlight.length);
      return await settle.promise;
    },
  });
  const { result, unmount } = testing.renderHook(
    () =>
      useSettingsMutation({
        exceptionScope: {
          type: "handler",
          handlerId: "mountSettingsMutation.useSettingsMutation",
        },
        mutationFn: save,
        saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
        ...(errorToast === undefined ? {} : { errorToast }),
        onSuccess: (value) => {
          confirmed.push(value);
        },
        onError: (error) => {
          errors.push(error);
        },
      }),
    { wrapper },
  );
  const waitForTransport = async () => {
    await testing.waitFor(() => {
      expect(client.isMutating() === 0 || inFlight.length > 0).toBe(true);
    });
  };
  const settle = async (pick: number, succeeds: boolean) => {
    const index = pick % inFlight.length;
    const [call] = inFlight.splice(index, 1);
    if (!call) {
      throw new Error("Expected an in-flight settings write");
    }
    await testing.act(async () => {
      if (succeeds) {
        applied.push(call.value);
        call.settle.resolve(call.value);
      } else {
        call.settle.reject(new Error(`write ${call.value} failed`));
      }
    });
    await drain();
    await waitForTransport();
  };
  return {
    client,
    inFlight,
    applied,
    sent,
    errors,
    confirmed,
    maxConcurrent: () => maxConcurrent,
    submit: async (value: number) => {
      testing.act(() => {
        // swallow-ok: each write's outcome is asserted via the fake server log
        result.current.mutateAsync(value).catch(() => undefined);
      });
      await drain();
      await waitForTransport();
    },
    settle,
    unmount,
  };
};

test("settings writes to one resource reach the server in submission order", async () => {
  await assertProperty(
    "settings writes to one resource reach the server in submission order",
    fc.asyncProperty(
      fc
        .array(step)
        .chain((steps) =>
          fc.tuple(
            fc.constant(steps),
            fc.array(fc.boolean(), { maxLength: steps.length }),
          ),
        ),
      async ([steps, tailOutcomes]) => {
        const harness = mountSettingsMutation();
        const submitted: number[] = [];
        const succeeded = new Set<number>();
        const runSettle = async (pick: number, succeeds: boolean) => {
          const index = pick % harness.inFlight.length;
          const value = harness.inFlight[index]?.value;
          if (value !== undefined && succeeds) {
            succeeded.add(value);
          }
          await harness.settle(pick, succeeds);
        };
        for (const next of steps) {
          if (next.kind === "submit") {
            const value = submitted.length;
            submitted.push(value);
            await harness.submit(value);
          } else if (harness.inFlight.length > 0) {
            await runSettle(next.pick, next.succeeds);
          }
        }
        let tail = 0;
        while (harness.inFlight.length > 0) {
          await runSettle(tail, tailOutcomes[tail] ?? true);
          tail += 1;
        }

        // Every submitted write was sent exactly once, in submission order.
        expect(harness.sent).toEqual(submitted);
        expect(harness.client.isMutating()).toBe(0);
        // Never more than one write to the resource on the wire at a time.
        expect(harness.maxConcurrent()).toBeLessThanOrEqual(1);
        // The server committed the successful writes in submission order.
        expect(harness.applied).toEqual(
          submitted.filter((value) => succeeded.has(value)),
        );
        // When the last submitted write succeeds, it is the persisted value.
        const last = submitted.at(-1);
        if (last !== undefined && succeeded.has(last)) {
          expect(harness.applied.at(-1)).toBe(last);
        }
        harness.unmount();
        harness.client.clear();
      },
    ),
  );
});

test("a write submitted while another is in flight waits until it settles", async () => {
  const harness = mountSettingsMutation();
  await harness.submit(0);
  await harness.submit(1);
  expect(harness.inFlight.map((call) => call.value)).toEqual([0]);
  await harness.settle(0, false);
  expect(harness.inFlight.map((call) => call.value)).toEqual([1]);
  await harness.settle(0, true);
  expect(harness.applied).toEqual([1]);
  expect(harness.client.isMutating()).toBe(0);
  harness.unmount();
  harness.client.clear();
});

const lost = (transportKind: "network" | "timeout") =>
  new APIError({ message: "No reply", status: 0, transportKind });

// Counts the reads the save itself causes. A live event the server sends for
// the same write can add another; none is delivered here.
test.each([
  { outcome: "a success", failure: undefined, rereads: 1 },
  { outcome: "a lost reply", failure: lost("network"), rereads: 1 },
  { outcome: "a timeout", failure: lost("timeout"), rereads: 1 },
  {
    outcome: "a refusal",
    failure: new APIError({ message: "Refused", status: 409 }),
    rereads: 0,
  },
])(
  "$outcome itself reads the settings again $rereads times without holding back the save",
  async ({ failure, rereads }) => {
    const client = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    // The refresh after a save takes its organization from the session.
    client.setQueryData(sessionOptions.queryKey, {
      ...MEMBER_SESSION,
      session: {
        ...MEMBER_SESSION.session,
        activeOrganizationId: ORGANIZATION,
      },
    });
    // The reads after the first stay open until the test releases them.
    const held = Promise.withResolvers<undefined>();
    let reads = 0;
    const readSettings = async () => {
      reads += 1;
      if (reads > 1) {
        await held.promise;
      }
      return reads;
    };
    const reader = new QueryObserver(
      client,
      resourceQueryOptions(
        queryOptions({
          queryKey: ["settings-mutation-reader"],
          queryFn: readSettings,
        }),
        {
          resources: [RESOURCE_TYPE.ORGANIZATION],
          scope: { type: "organization", organizationId: ORGANIZATION },
        },
      ),
    );
    const stop = reader.subscribe(() => undefined);
    await testing.waitFor(() => expect(client.isFetching()).toBe(0));
    const harness = mountSettingsMutation({ client });
    await harness.submit(1);
    const [write] = harness.inFlight;
    await testing.act(async () => {
      if (failure === undefined) {
        write?.settle.resolve(1);
      } else {
        write?.settle.reject(failure);
      }
    });
    // The save settles while the settings are still being read again.
    await testing.waitFor(() => expect(client.isMutating()).toBe(0));
    expect(harness.confirmed).toEqual(failure === undefined ? [1] : []);
    expect(harness.errors).toEqual(failure === undefined ? [] : [failure]);
    expect(client.isFetching()).toBe(rereads);
    held.resolve(undefined);
    await testing.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(reads).toBe(1 + rereads);
    expect(harness.sent).toEqual([1]);
    stop();
    harness.unmount();
    client.clear();
  },
);

test.each([
  { status: 409, errorToast: undefined },
  { status: 409, errorToast: { title: "Not saved" } },
  { status: 500, errorToast: undefined },
  { status: 500, errorToast: { title: "Not saved" } },
])(
  "the app reports each failed save once, under the card that sent it ($status, $errorToast)",
  async ({ status, errorToast }) => {
    const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
      () => undefined,
    );
    const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
    const harness = mountSettingsMutation({
      client: createAppQueryClient(),
      ...(errorToast === undefined ? {} : { errorToast }),
    });
    for (const save of [1, 2]) {
      await harness.submit(save);
      const write = harness.inFlight.shift();
      await testing.act(async () => {
        write?.settle.reject(new APIError({ message: "Refused", status }));
      });
      await testing.waitFor(() => expect(harness.errors).toHaveLength(save));
      expect(capture.mock.calls.map(([, options]) => options)).toEqual(
        Array.from({ length: save }, () => ({
          fingerprintKey: "useSettingsMutation:failure",
          scope: {
            type: "handler",
            handlerId: "mountSettingsMutation.useSettingsMutation",
          },
        })),
      );
      expect(toast).toHaveBeenCalledTimes(errorToast === undefined ? 0 : save);
    }
    harness.unmount();
    harness.client.clear();
  },
);

/** This tab reads that `organizationId` is open. */
const showOrganization = (organizationId: string) => {
  setPageMember({ userId: "user", organizationId });
};

test("a queued write is not sent once the page shows another organization", async () => {
  showOrganization(ORGANIZATION);
  const harness = mountSettingsMutation();
  await harness.submit(0);
  await harness.submit(1);
  expect(harness.sent).toEqual([0]);
  // The member switches organization while write 0 is in flight.
  showOrganization(OTHER_ORGANIZATION);
  await harness.settle(0, true);
  // Write 0 was already sent for the submitting organization; write 1 is not.
  expect(harness.sent).toEqual([0]);
  expect(harness.applied).toEqual([0]);
  expect(harness.inFlight).toEqual([]);
  expect(harness.errors).toHaveLength(1);
  expect(SettingsOrganizationChangedError.is(harness.errors[0])).toBe(true);
  expect(harness.client.isMutating()).toBe(0);
  harness.unmount();
  harness.client.clear();
});

test("a write is not sent when the page moved on before its submission", async () => {
  const harness = mountSettingsMutation();
  showOrganization(OTHER_ORGANIZATION);
  await harness.submit(0);
  expect(harness.sent).toEqual([]);
  expect(harness.errors).toHaveLength(1);
  expect(SettingsOrganizationChangedError.is(harness.errors[0])).toBe(true);
  harness.unmount();
  harness.client.clear();
});
