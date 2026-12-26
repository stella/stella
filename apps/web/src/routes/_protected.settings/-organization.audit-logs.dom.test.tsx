import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  AUDIT_CHANGES_STATUS,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";
import type { AuditResource } from "@stll/api-contract/audit-log";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";
import type { fetchAuditLogs } from "@/routes/_protected.settings/organization/-queries/audit-logs";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { groupAuditLogDays, groupAuditLogRuns, resolveAuditResourceTypeFilter } =
  await import("./-organization.audit-logs.logic");
const { AuditActionSentence, AuditLogRow, AuditLogsPage, AuditResourceLabel } =
  await import("./-organization.audit-logs.page");

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

type AuditLogItem = Awaited<ReturnType<typeof fetchAuditLogs>>["items"][number];

const USER = {
  activeOrganizationId: "org_1234567890",
  email: "dana@example.test",
  id: "user_1234567890",
  image: null,
  name: "Dana Example",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};

const slugChange = {
  id: toSafeId<"auditLog">("0198c000-0000-7000-8000-000000000001"),
  userId: toSafeId<"user">("user_1234567890"),
  actor: "Dana Example",
  performerType: "user",
  action: "update",
  resourceType: "retired_record_kind",
  resourceId: "resource_1234567890",
  changes: { slug: { old: "before", new: "after" } },
  changesStatus: AUDIT_CHANGES_STATUS.visible,
  resource: {
    kind: "unknown",
    rawKind: "retired_record_kind",
    id: "resource_1234567890",
    name: null,
    available: false,
  },
  createdAt: "2026-11-04T09:30:00.000Z",
} as const satisfies AuditLogItem;

const renderRow = (...run: [AuditLogItem, ...AuditLogItem[]]) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <ul>
          <AuditLogRow run={run} />
        </ul>
      </FormattingProvider>
    </IntlProvider>,
  );

test("a closed row says who changed what, and when", () => {
  const view = renderRow({
    ...slugChange,
    changes: {
      slug: { old: "old-slug", new: "new-slug" },
      status: { old: "before", new: "after" },
    },
  });

  const row = view.getByRole("button", { expanded: false });
  expect(row.textContent).toContain("Dana Example");
  expect(row.textContent).toContain("Status: before changed to after");
  expect(row.textContent).not.toContain("old-slug");
  expect(row.textContent).toContain("9:30");
  expect(row.textContent).not.toContain("resource_1234567890");
});

test("an opened row gives the complete ids and the recorded kind", () => {
  const view = renderRow(slugChange);

  fireEvent.click(view.getByRole("button", { expanded: false }));

  const detail = (label: string) =>
    view.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
  const labels = messages.settings.organization;
  expect(detail(labels.auditLogsResourceId)).toBe("resource_1234567890");
  expect(detail(labels.auditLogsActorId)).toBe("user_1234567890");
  expect(detail(labels.auditLogsEntryId)).toBe(slugChange.id);
  expect(view.getByRole("cell", { name: "before" })).not.toBeNull();
  expect(view.getByRole("cell", { name: "after" })).not.toBeNull();
  expect(view.getByText("retired_record_kind")).not.toBeNull();
  expect(view.getByText(labels.auditLogsUnknownResource)).not.toBeNull();
});

test("an entry without changes shows no empty change", () => {
  const view = renderRow({ ...slugChange, changes: null });

  expect(view.getByRole("button").textContent).not.toContain(
    messages.settings.organization.auditLogsChangedTo,
  );
  expect(view.queryByText("-")).toBeNull();
});

test("a created item shows its values only in the opened row", () => {
  const view = renderRow({
    ...slugChange,
    action: "create",
    resourceType: "agent_skill",
    resource: {
      kind: "agent_skill",
      id: "resource_1234567890",
      name: null,
      available: true,
    },
    changes: { created: { old: null, new: { slug: "draft-default" } } },
  });

  const row = view.getByRole("button", { expanded: false });
  expect(row.textContent).toContain("Created a skill");
  expect(row.textContent).not.toContain("draft-default");
  fireEvent.click(row);
  expect(view.getByRole("cell", { name: "draft-default" })).not.toBeNull();
});

/** The whole IDs listed, in order; a narrow row cuts only their picture. */
const entryIds = (container: HTMLElement) =>
  Array.from(
    container.querySelectorAll('[data-slot="middle-truncate"]'),
    ({ textContent }) => textContent,
  );

test("entries alike in a row are one row that lists each of them", () => {
  const entry = (minute: string, n: number) =>
    ({
      ...slugChange,
      id: toSafeId<"auditLog">(`0198c000-0000-7000-8000-00000000000${n}`),
      changes: { status: { old: `s${n - 1}`, new: `s${n}` } },
      createdAt: `2026-11-04T09:${minute}:00.000Z`,
    }) satisfies AuditLogItem;
  const view = renderRow(entry("45", 3), entry("40", 2), entry("30", 1));

  const row = view.getByRole("button", { expanded: false });
  expect(row.textContent).toContain("3 times");
  expect(row.textContent).toContain("9:30");
  expect(row.textContent).toContain("9:45");
  fireEvent.click(row);
  expect(entryIds(view.container)).toEqual([
    "0198c000-0000-7000-8000-000000000003",
    "0198c000-0000-7000-8000-000000000002",
    "0198c000-0000-7000-8000-000000000001",
  ]);
  expect(view.getAllByRole("table")).toHaveLength(3);
});

test("a long run lists five entries until all are asked for", () => {
  const entry = (n: number) =>
    ({
      ...slugChange,
      id: toSafeId<"auditLog">(`0198c000-0000-7000-8000-00000000000${n}`),
      changes: null,
    }) satisfies AuditLogItem;
  const view = renderRow(entry(7), ...[6, 5, 4, 3, 2, 1].map(entry));
  fireEvent.click(view.getByRole("button", { expanded: false }));
  const shownIds = () => entryIds(view.container);

  expect(shownIds()).toHaveLength(5);
  fireEvent.click(view.getByRole("button", { name: "Show 2 more" }));
  expect(shownIds()).toEqual(
    [7, 6, 5, 4, 3, 2, 1].map((n) => `0198c000-0000-7000-8000-00000000000${n}`),
  );
  // Reading goes on from the first entry that was hidden.
  expect(document.activeElement?.textContent).toContain(
    "0198c000-0000-7000-8000-000000000002",
  );
});

test("a log that could not be read says so outside the list of entries", async () => {
  globalThis.fetch = Object.assign(
    async () => Response.json({ message: "Unavailable" }, { status: 503 }),
    { preconnect: () => undefined },
  );
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <AuthenticatedUserProvider user={USER}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuditLogsPage />
          </FormattingProvider>
        </IntlProvider>
      </AuthenticatedUserProvider>
    </QueryClientProvider>,
  );

  // The log and the members its filter offers are read beside each other, and
  // both reads fail: each says so in its own place.
  const retries = await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
    const shown = view.getAllByRole("button", { name: messages.common.retry });
    expect(shown).toHaveLength(2);
    return shown;
  });
  expect(
    retries.map((retry) => retry.closest('[data-slot="audit-log-filters"]')),
  ).toContain(null);
  expect(
    view.container.querySelector('[data-slot="audit-log-entries"]'),
  ).toBeNull();
});

test("runs join only neighbours alike and keep every entry in order", () => {
  const base = {
    action: "access",
    actor: "Dana Example",
    performerType: "user",
    resourceId: "log",
    resourceType: "audit_log",
    userId: "u1",
  };
  const entries = [
    base,
    base,
    { ...base, userId: "u2" },
    { ...base, action: "download" },
    { ...base, resourceId: "other" },
    { ...base, performerType: "service" },
    base,
  ];
  const runs = groupAuditLogRuns(entries);
  expect(runs.map((run) => run.length)).toEqual([2, 1, 1, 1, 1, 1]);
  expect(runs.flat()).toEqual(entries);
});

test("the days keep the log's order and every entry", () => {
  const second = { id: 2, day: "Tuesday" };
  const third = { id: 3, day: "Tuesday" };
  const first = { id: 1, day: "Monday" };
  expect(groupAuditLogDays([third, second, first], ({ day }) => day)).toEqual([
    { day: "Tuesday", entries: [third, second] },
    { day: "Monday", entries: [first] },
  ]);
});

test("an action the log does not recognise stays visible", () => {
  const resource = {
    kind: "contact",
    id: "resource_1234567890",
    name: "Acme",
    available: true,
  } as const satisfies AuditResource;
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <AuditActionSentence
        log={{ action: "contact.retired_action", changes: null, resource }}
      />
    </IntlProvider>,
  );

  expect(view.getByText("contact.retired_action")).not.toBeNull();
});

test("a deleted resource without a name says deleted once", () => {
  const resource = {
    kind: "contact",
    id: "resource_1234567890",
    name: null,
    available: false,
  } as const satisfies AuditResource;
  const view = render(
    <IntlProvider locale="en" messages={messages}>
      <p data-testid="sentence">
        <AuditActionSentence
          log={{ action: "delete", changes: null, resource }}
        />
      </p>
      <AuditResourceLabel action="delete" resource={resource} />
    </IntlProvider>,
  );

  expect(view.getByTestId("sentence").textContent).toBe("Deleted a contact");
  expect(view.getByText("deleted contact")).not.toBeNull();
});

test("resource type filter translates matter and localized labels to internal resource types", () => {
  expect(resolveAuditResourceTypeFilter("matter")).toEqual({
    type: "kind",
    kind: AUDIT_RESOURCE_TYPE.WORKSPACE,
  });
  expect(resolveAuditResourceTypeFilter("  Matter  ")).toEqual({
    type: "kind",
    kind: AUDIT_RESOURCE_TYPE.WORKSPACE,
  });
  expect(
    resolveAuditResourceTypeFilter("spis", (resourceType) =>
      resourceType === AUDIT_RESOURCE_TYPE.WORKSPACE ? "spis" : resourceType,
    ),
  ).toEqual({ type: "kind", kind: AUDIT_RESOURCE_TYPE.WORKSPACE });
  expect(resolveAuditResourceTypeFilter("workspace")).toEqual({
    type: "kind",
    kind: AUDIT_RESOURCE_TYPE.WORKSPACE,
  });
  expect(resolveAuditResourceTypeFilter(" CONTACT ")).toEqual({
    type: "kind",
    kind: AUDIT_RESOURCE_TYPE.CONTACT,
  });
  expect(resolveAuditResourceTypeFilter("contact")).toEqual({
    type: "kind",
    kind: AUDIT_RESOURCE_TYPE.CONTACT,
  });
  expect(resolveAuditResourceTypeFilter("   ")).toEqual({ type: "any" });
  expect(resolveAuditResourceTypeFilter("no such kind")).toEqual({
    type: "unmatched",
  });
});

test("a sentence names the item when the entry carries its name", () => {
  const sentence = (log: Parameters<typeof AuditActionSentence>[0]["log"]) => {
    const view = render(
      <IntlProvider locale="en" messages={messages}>
        <p data-testid="sentence">
          <AuditActionSentence log={log} />
        </p>
      </IntlProvider>,
    );
    const text = view.getByTestId("sentence").textContent;
    cleanup();
    return text;
  };
  const resource = { id: "r1", name: null, available: true } as const;

  expect(
    sentence({
      action: "access",
      changes: null,
      resource: { ...resource, kind: "audit_log" },
    }),
  ).toBe("Opened the activity logs");
  expect(
    sentence({
      action: "create",
      changes: { created: { old: null, new: { name: "Lease review" } } },
      resource: { ...resource, kind: "playbook" },
    }),
  ).toBe("Created the playbook Lease review");
  expect(
    sentence({
      action: "delete",
      changes: { deleted: { old: { name: "Standard" }, new: null } },
      resource: { ...resource, kind: "rate_table" },
    }),
  ).toBe("Deleted: rate table Standard");
});
