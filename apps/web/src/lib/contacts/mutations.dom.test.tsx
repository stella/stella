import type { ReactNode } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import { posthog } from "posthog-js/dist/module.slim";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { rejectionOf } from "@stll/property-testing/rejection";
import { stellaToast } from "@stll/ui/toast";

import englishMessages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.defineProperty(globalThis, "__APP_VERSION__", {
  configurable: true,
  value: "test",
});
Object.defineProperty(globalThis, "__APP_COMMIT_SHA__", {
  configurable: true,
  value: "abc123",
});
const originalFetch = globalThis.fetch;
let contactResponse: Error | Response = new DOMException(
  "Cancelled",
  "AbortError",
);
globalThis.fetch = Object.assign(
  async () => {
    if (contactResponse instanceof Response) {
      return contactResponse;
    }
    return await Promise.reject(contactResponse);
  },
  { preconnect: originalFetch.preconnect },
);

const { act, cleanup, renderHook, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { AnalyticsContext } = await import("@/lib/analytics/provider");
const { noopAnalytics } = await import("@/lib/analytics/noop");
const { createPostHogAnalytics } = await import("@/lib/analytics/posthog");
const { useCreateContact } = await import("./mutations");

const createAnalytics = () => {
  spyOn(posthog, "init").mockReturnValue(posthog);
  return createPostHogAnalytics({
    host: "https://posthog.test",
    key: "phc_test",
  }).at({
    time: { type: "live" },
    page: {
      href: "https://app.example.test/contacts",
      origin: "https://app.example.test",
      pathname: "/contacts",
    },
  }).analytics;
};

const renderCreateContact = () => {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const analytics = createAnalytics();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <AnalyticsContext value={{ ...noopAnalytics, ...analytics }}>
        <IntlProvider locale="en" messages={englishMessages} timeZone="UTC">
          {children}
        </IntlProvider>
      </AnalyticsContext>
    </QueryClientProvider>
  );
  return renderHook(useCreateContact, { wrapper });
};

const createContact = async (
  hook: ReturnType<typeof renderCreateContact>,
  reason: { status: number } | { transportKind: "aborted" | "network" },
): Promise<void> => {
  await act(async () => {
    const error = await rejectionOf(
      hook.result.current.mutateAsync({
        type: "person",
        displayName: "Test contact",
      }),
    );
    expect(error).toMatchObject(reason);
  });
  await waitFor(() => expect(hook.result.current.isError).toBe(true));
};

afterEach(async () => {
  await act(async () => cleanup());
  mock.restore();
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

test("an aborted contact creation reaches neither analytics nor toast", async () => {
  contactResponse = new DOMException("Cancelled", "AbortError");
  const captureException = spyOn(posthog, "captureException");
  const addToast = spyOn(stellaToast, "add");
  const hook = renderCreateContact();

  await createContact(hook, { transportKind: "aborted" });

  expect(captureException).not.toHaveBeenCalled();
  expect(addToast).not.toHaveBeenCalled();
});

test("a contact creation network failure is signaled and shown", async () => {
  contactResponse = new TypeError("Failed to fetch");
  const captureException = spyOn(posthog, "captureException");
  const capture = spyOn(posthog, "capture");
  const addToast = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
  const hook = renderCreateContact();

  await createContact(hook, { transportKind: "network" });

  expect(captureException).not.toHaveBeenCalled();
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture).toHaveBeenCalledWith("client_transient", {
    $current_url: "https://app.example.test/contacts",
    $pathname: "/contacts",
    query_owner: "useCreateContact:failure",
    transport_kind: "network",
  });
  expect(addToast).toHaveBeenCalledTimes(1);
});

test("a contact creation HTTP 500 is captured and shown", async () => {
  contactResponse = Response.json(
    { message: "Contact creation failed" },
    { status: 500 },
  );
  const captureException = spyOn(posthog, "captureException");
  const capture = spyOn(posthog, "capture");
  const addToast = spyOn(stellaToast, "add").mockReturnValue("failure-toast");
  const hook = renderCreateContact();

  await createContact(hook, { status: 500 });

  expect(captureException).toHaveBeenCalledTimes(1);
  expect(capture).not.toHaveBeenCalledWith(
    "client_transient",
    expect.anything(),
  );
  expect(addToast).toHaveBeenCalledTimes(1);
});
