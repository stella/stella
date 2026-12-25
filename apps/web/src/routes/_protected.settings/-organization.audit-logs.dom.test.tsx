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
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { groupAuditLogDays, resolveAuditResourceTypeFilter } =
  await import("./-organization.audit-logs.logic");
const { AuditActionSentence, AuditLogRow, AuditResourceLabel } =
  await import("./-organization.audit-logs.page");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

type AuditLogItem = Awaited<ReturnType<typeof fetchAuditLogs>>["items"][number];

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

const renderRow = (log: AuditLogItem) =>
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <ul>
          <AuditLogRow log={log} />
        </ul>
      </FormattingProvider>
    </IntlProvider>,
  );

test("a closed row says who changed what, and when", () => {
  const view = renderRow(slugChange);

  const row = view.getByRole("button", { expanded: false });
  expect(row.textContent).toContain("Dana Example");
  expect(row.textContent).toContain("before → after");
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
  expect(view.getByText("retired_record_kind")).not.toBeNull();
  expect(view.getByText(labels.auditLogsUnknownResource)).not.toBeNull();
});

test("an entry without changes shows no empty change", () => {
  const view = renderRow({ ...slugChange, changes: null });

  expect(view.getByRole("button").textContent).not.toContain("→");
  expect(view.queryByText("-")).toBeNull();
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
        action="contact.retired_action"
        resource={resource}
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
        <AuditActionSentence action="delete" resource={resource} />
      </p>
      <AuditResourceLabel action="delete" resource={resource} />
    </IntlProvider>,
  );

  expect(view.getByTestId("sentence").textContent).toBe("Deleted contact.");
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
