import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const originalFetch = globalThis.fetch;
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { activeMemberOptions, roleOptions } = await import("@/lib/auth-queries");
const { Input } = await import("@stll/ui/input");
const { PermissionGate } = await import("./permission-gate");

const USER = "00000000-0000-7000-8000-000000000001";

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const Draft = () => {
  const [text, setText] = useState("");
  return (
    <Input
      dir="ltr"
      aria-label="Draft"
      onChange={(event) => setText(event.currentTarget.value)}
      value={text}
    />
  );
};

const mount = (standing: { role: "owner" | "member"; billing: boolean }) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const setBilling = (billingAccess: boolean) =>
    client.setQueryData(activeMemberOptions.queryKey, {
      id: "member",
      organizationId: "organization-1",
      role: "member",
      billingAccess,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      userId: USER,
      user: {
        id: USER,
        name: "Ada Example",
        email: "ada@example.test",
        image: undefined,
      },
    });
  client.setQueryData(roleOptions.queryKey, standing.role);
  setBilling(standing.billing);
  render(
    <QueryClientProvider client={client}>
      <PermissionGate
        denied={<output data-testid="denied" />}
        pending={<output data-testid="pending" />}
        permissions={BILLING_MATTER_READ_PERMISSION}
      >
        {() => <Draft />}
      </PermissionGate>
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText("Draft"), {
    target: { value: "Typed" },
  });
  return { client, setBilling };
};

test("an open page loses its grant when the role changes", async () => {
  const { client } = mount({ role: "owner", billing: false });
  act(() => {
    client.setQueryData(roleOptions.queryKey, "member");
  });
  await screen.findByTestId("denied");
  expect(screen.queryByLabelText("Draft")).toBeNull();
});

test("an open page loses its grant when billing access is removed", async () => {
  const { setBilling } = mount({ role: "member", billing: true });
  act(() => {
    setBilling(false);
  });
  await screen.findByTestId("denied");
  expect(screen.queryByLabelText("Draft")).toBeNull();
});

test.each([
  { held: "a role", standing: { role: "owner", billing: false } },
  { held: "billing access", standing: { role: "member", billing: true } },
] as const)(
  "a page opened with $held keeps what was typed when the refresh fails",
  async ({ standing }) => {
    globalThis.fetch = Object.assign(
      async () => await Promise.reject(new TypeError("Offline")),
      { preconnect: () => undefined },
    );
    const { client } = mount(standing);
    const options =
      standing.role === "owner" ? roleOptions : activeMemberOptions;
    await act(async () => {
      await client.refetchQueries({ queryKey: options.queryKey });
    });
    await waitFor(() =>
      expect(client.getQueryState(options.queryKey)?.status).toBe("error"),
    );
    expect(screen.getByLabelText("Draft")).toHaveProperty("value", "Typed");
  },
);
