import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic, Result } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { localeInputText } from "@stll/money";
import { BILLING_MATTER_READ_PERMISSION } from "@stll/permissions";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json";

import type { TimeEntryFormValues } from "./time-entry-form";
import type { TimeEntryPricingSelection } from "./time-entry-pricing.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/billing" });

const { act } = await import("react");
const { cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { entitySummariesOptions } =
  await import("@/lib/workspaces/queries/entities");
const { billingCodesOptions } =
  await import("@/lib/workspaces/queries/billing-codes");
const { resolvedRateOptions } = await import("@/lib/workspaces/queries/rates");
const { ownerGrant } =
  await import("@/lib/organization/permissions/permission-grant.test-fixtures");
const { roleOptions, activeMemberOptions } = await import("@/lib/auth-queries");
const { detached } = await import("@/lib/detached");
const { toSafeId } = await import("@/lib/safe-id");
const { DEFAULT_CURRENCY, formatCurrencyAmount } =
  await import("@/components/billing/format-currency");
const { TimeEntryForm } = await import("./time-entry-form");

const WORKSPACE_ID = "00000000-0000-7000-8000-00000000b001";
const USER_ID = "00000000-0000-7000-8000-00000000b002";
const DATE_WORKED = "2026-10-01";
const SUBMIT_LABEL = "Record time";
const MATTER_CODES = { scope: "matter", workspaceId: WORKSPACE_ID } as const;
const NO_RATE = { hourlyRate: null, currency: null, source: null };
const clients: InstanceType<typeof QueryClient>[] = [];
const originalFetch = globalThis.fetch;

/** A missing rate is read again, so the server answers it as the cache does. */
const serveMissingRate = () => {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { pathname, searchParams } = new URL(request.url);
      return request.method === "GET" &&
        pathname.endsWith(`/rates/${WORKSPACE_ID}/resolve`) &&
        searchParams.get("activityCode") === "A2"
        ? Response.json(NO_RATE)
        : await originalFetch(input, init);
    },
    { preconnect: originalFetch.preconnect },
  );
};

afterEach(async () => {
  await act(async () => {
    cleanup();
  });
  for (const client of clients) {
    client.clear();
  }
  clients.length = 0;
  globalThis.fetch = originalFetch;
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

const OWNER_GRANT = ownerGrant(BILLING_MATTER_READ_PERMISSION);

const rateOptions = (activityCode: string) =>
  resolvedRateOptions(OWNER_GRANT, {
    workspaceId: WORKSPACE_ID,
    userId: USER_ID,
    date: DATE_WORKED,
    activityCode,
  });

const mount = (role: "owner" | "member" | "loading" = "owner") => {
  const submitted: TimeEntryFormValues[] = [];
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  clients.push(client);
  const heldRole = role === "loading" ? "owner" : role;
  const roleRead = Promise.withResolvers<"owner">();
  if (role === "loading") {
    // The form's observers join this read instead of asking the server.
    detached(
      client.query({
        ...roleOptions,
        queryFn: async () => await roleRead.promise,
      }),
      "time-entry-form.load-role",
    );
  } else {
    client.setQueryData(roleOptions.queryKey, role);
  }
  // The member holds no additional billing grant: their role decides.
  client.setQueryData(activeMemberOptions.queryKey, {
    id: "member-1",
    organizationId: "organization-1",
    role: heldRole,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    userId: "user-1",
    user: {
      id: "user-1",
      email: "member@example.test",
      name: "Member",
      image: undefined,
    },
    billingAccess: false,
  });
  client.setQueryData(entitySummariesOptions(WORKSPACE_ID).queryKey, [
    { id: "work-item-1", name: "Work item" },
  ]);
  client.setQueryData(billingCodesOptions(MATTER_CODES, "task").queryKey, []);
  client.setQueryData(billingCodesOptions(MATTER_CODES, "activity").queryKey, [
    {
      id: toSafeId<"billingCode">("00000000-0000-7000-8000-00000000b003"),
      type: "activity",
      code: "A1",
      label: "Review",
      scope: "matter",
      active: true,
      sortOrder: 1,
    },
    {
      id: toSafeId<"billingCode">("00000000-0000-7000-8000-00000000b004"),
      type: "activity",
      code: "A2",
      label: "Preparation",
      scope: "matter",
      active: true,
      sortOrder: 2,
    },
  ]);
  client.setQueryData(rateOptions("A1").queryKey, {
    hourlyRate: 10_000,
    currency: "EUR",
    source: "matter",
  });
  client.setQueryData(rateOptions("A2").queryKey, NO_RATE);
  render(
    <QueryClientProvider client={client}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <FormattingProvider locale="en" timeZone="UTC">
          <AuthenticatedUserProvider
            user={{
              activeOrganizationId: "00000000-0000-7000-8000-00000000b005",
              email: "member@example.test",
              id: USER_ID,
              image: null,
              name: "Member",
              preferredName: null,
              timezoneId: "UTC",
              wordEditShortcut: null,
            }}
          >
            <TimeEntryForm
              defaultValues={{
                matterId: "work-item-1",
                dateWorked: DATE_WORKED,
                activityCode: "A1",
                narrative: "Review documents",
              }}
              onSubmit={(values) => {
                submitted.push(values);
              }}
              submitLabel={SUBMIT_LABEL}
              userId={USER_ID}
              workspaceId={WORKSPACE_ID}
            />
          </AuthenticatedUserProvider>
        </FormattingProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
  return { client, submitted, finishRole: () => roleRead.resolve("owner") };
};

const chooseActivity = async (code: "A1" | "A2") => {
  const trigger = screen.getByRole("combobox", {
    name: messages.billing.codes.activityCode,
  });
  await act(async () => {
    fireEvent.mouseDown(trigger, { button: 0 });
  });
  const option = await screen.findByRole("option", {
    name: new RegExp(code, "u"),
  });
  await act(async () => {
    fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
    fireEvent.click(option);
  });
};

const overrideRate = async () => {
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.billing.rates.override }),
    );
  });
  await act(async () => {
    fireEvent.change(screen.getByPlaceholderText("350.00"), {
      target: { value: "275.50" },
    });
    fireEvent.change(screen.getByDisplayValue("EUR"), {
      target: { value: "EUR" },
    });
  });
};

const submit = async () => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: SUBMIT_LABEL }));
  });
};

const expectAutomaticRate = async () => {
  await screen.findByText(
    `${formatCurrencyAmount(10_000, "EUR")}${messages.billing.rates.perHour}`,
  );
};

describe("TimeEntryForm activity pricing", () => {
  test("clears the automatic rate and currency when the next activity has no rate", async () => {
    serveMissingRate();
    const { submitted } = mount();
    await expectAutomaticRate();
    // The automatic rate names whose table priced it.
    screen.getByText(messages.billing.rates.source.matter);
    await chooseActivity("A2");
    await screen.findByText(messages.billing.rates.noRateFound);
    expect(
      screen.queryByText(
        `${formatCurrencyAmount(10_000, "EUR")}${messages.billing.rates.perHour}`,
      ),
    ).toBeNull();
    expect(screen.queryByText(messages.billing.rates.source.matter)).toBeNull();
    await submit();
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted.at(0)).toMatchObject({
      activityCode: "A2",
      rateAtEntry: 0,
      currency: DEFAULT_CURRENCY,
    });
  });

  const pricingCases = {
    automatic: { type: "automatic" },
    manual: {
      type: "manual",
      draft: localeInputText({ value: "275.50", tagName: "INPUT" }),
      currency: "EUR",
    },
  } as const satisfies Record<
    Exclude<TimeEntryPricingSelection["type"], "hidden">,
    TimeEntryPricingSelection
  >;
  test.each(Object.values(pricingCases))(
    "blocks button and direct form submission while the current activity lookup is pending in $type mode",
    async ({ type: mode }) => {
      const { client, submitted } = mount();
      await expectAutomaticRate();
      if (mode === "manual") {
        await overrideRate();
      }
      const deferred = Promise.withResolvers<typeof NO_RATE>();
      const options = rateOptions("A2");
      client.removeQueries({ queryKey: options.queryKey, exact: true });
      // The observer must join this in-flight lookup instead of making a request.
      const pending = Result.tryPromise(
        async () =>
          await client.query({
            ...options,
            queryFn: async () => await deferred.promise,
          }),
      );
      await chooseActivity("A2");
      const button = screen.getByRole("button", { name: SUBMIT_LABEL });
      await waitFor(() =>
        expect(button.getAttribute("aria-disabled")).toBe("true"),
      );
      await submit();
      const form = button.closest("form");
      if (form === null) {
        panic("Time-entry submit button is outside the form");
      }
      await act(async () => {
        fireEvent.submit(form);
      });
      expect(submitted).toEqual([]);
      await act(async () => {
        deferred.resolve(NO_RATE);
        expect(Result.isOk(await pending)).toBe(true);
      });
      await waitFor(() => expect(isDisabledControl(button)).toBe(false));
      await submit();
      await waitFor(() => expect(submitted).toHaveLength(1));
      expect(submitted.at(0)).toMatchObject(
        mode === "manual"
          ? { activityCode: "A2", rateAtEntry: 27_550, currency: "EUR" }
          : { activityCode: "A2", rateAtEntry: 0, currency: DEFAULT_CURRENCY },
      );
    },
  );

  test("preserves an explicit manual rate and currency when the activity changes", async () => {
    serveMissingRate();
    const { submitted } = mount();
    await expectAutomaticRate();
    await overrideRate();
    await chooseActivity("A2");
    expect(screen.getByPlaceholderText("350.00")).toHaveProperty(
      "value",
      "275.50",
    );
    expect(screen.getByDisplayValue("EUR")).toBeDefined();
    await submit();
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted.at(0)).toMatchObject({
      activityCode: "A2",
      rateAtEntry: 27_550,
      currency: "EUR",
    });
  });
});

test("members without monetary visibility submit time independently of cached rates", async () => {
  const { client, submitted } = mount("member");
  expect(client.getQueryData(rateOptions("A1").queryKey)).toEqual({
    hourlyRate: 10_000,
    currency: "EUR",
    source: "matter",
  });
  expect(screen.queryByText(messages.billing.rates.hourlyRate)).toBeNull();
  expect(
    screen.queryByRole("button", { name: messages.billing.rates.override }),
  ).toBeNull();
  await submit();
  await waitFor(() => expect(submitted).toHaveLength(1));
  expect(submitted.at(0)).toMatchObject({
    rateAtEntry: 0,
    currency: DEFAULT_CURRENCY,
  });
  expect(client.getQueryState(rateOptions("A1").queryKey)?.fetchStatus).toBe(
    "idle",
  );
});

test("an owner whose role is still loading cannot save without the price", async () => {
  const { submitted, finishRole } = mount("loading");
  const button = screen.getByRole("button", { name: SUBMIT_LABEL });
  expect(button.getAttribute("aria-disabled")).toBe("true");
  await submit();
  expect(submitted).toEqual([]);
  await act(async () => {
    finishRole();
  });
  await expectAutomaticRate();
  await submit();
  await waitFor(() => expect(submitted).toHaveLength(1));
  expect(submitted.at(0)).toMatchObject({
    rateAtEntry: 10_000,
    currency: "EUR",
  });
});

test("an authorized time entry can override an absent automatic rate", async () => {
  serveMissingRate();
  mount();
  await chooseActivity("A2");
  await screen.findByText(messages.billing.rates.noRateFound);
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.billing.rates.override }),
    );
  });
  expect(screen.getByPlaceholderText("350.00")).toBeDefined();
});
