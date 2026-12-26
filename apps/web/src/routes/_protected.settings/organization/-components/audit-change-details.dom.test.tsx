import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { AUDIT_CHANGES_STATUS } from "@stll/api-contract/audit-log";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import arabicMessages from "@/i18n/langs/ar.json";
import czechMessages from "@/i18n/langs/cs.json";
import messages from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { AuditChangeDetails, AuditChangeSummary } =
  await import("./audit-change-details");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

type MountOptions = { locale: string; localizedMessages: typeof messages };
const DEFAULT_MOUNT_OPTIONS = { locale: "en", localizedMessages: messages };
type Props = Parameters<typeof AuditChangeDetails>[0];

const mountSummary = (
  { action = "update", ...props }: Props & { action?: string },
  { locale, localizedMessages }: MountOptions = DEFAULT_MOUNT_OPTIONS,
) =>
  render(
    <IntlProvider locale={locale} messages={localizedMessages}>
      <div data-testid="summary">
        <AuditChangeSummary action={action} {...props} />
      </div>
    </IntlProvider>,
  );

const mountDetails = (
  props: Props,
  { locale, localizedMessages }: MountOptions = DEFAULT_MOUNT_OPTIONS,
) =>
  render(
    <IntlProvider locale={locale} messages={localizedMessages}>
      <div data-testid="details">
        <AuditChangeDetails {...props} />
      </div>
    </IntlProvider>,
  );

test("unavailable audit details show a label distinct from no changes", () => {
  const view = mountDetails({
    changes: null,
    changesStatus: AUDIT_CHANGES_STATUS.featureUnavailable,
  });
  expect(view.getByTestId("details").textContent).toBe(
    messages.common.detailsHiddenFeatureUnavailable,
  );
});

test("the summary says nothing where no named field changed", () => {
  for (const props of [
    { changes: null },
    { changes: { slug: { old: "a", new: "b" }, ownerId: { old: 1, new: 2 } } },
    {
      changes: { created: { old: null, new: { name: "N" } } },
      action: "create",
    },
    {
      changes: { deleted: { old: { name: "N" }, new: null } },
      action: "delete",
    },
  ]) {
    const view = mountSummary({
      ...props,
      changesStatus: AUDIT_CHANGES_STATUS.visible,
    });
    expect(view.getByTestId("summary").textContent).toBe("");
    cleanup();
  }
});

test("the summary reads the first change as before and after, then counts the rest", () => {
  const view = mountSummary({
    changes: {
      status: { old: "completed", new: "pending" },
      editionId: { old: null, new: "2026-10" },
    },
    changesStatus: AUDIT_CHANGES_STATUS.visible,
  });
  expect(view.getByTestId("summary").textContent).toBe(
    "Status: completed changed to pending+1 more",
  );
});

test("the arrow from before to after turns with the reading direction", () => {
  const view = mountSummary(
    {
      changes: { status: { old: "completed", new: "pending" } },
      changesStatus: AUDIT_CHANGES_STATUS.visible,
    },
    { locale: "ar", localizedMessages: arabicMessages },
  );
  const summary = view.getByTestId("summary");
  expect(summary.textContent).not.toContain("→");
  expect(summary.textContent).toContain(
    arabicMessages.settings.organization.auditLogsChangedTo,
  );
  expect(summary.querySelector("svg")?.getAttribute("class")).toContain(
    "rtl:-scale-x-100",
  );
});

test("the details list every field with both sides, empty sides labelled", () => {
  const view = mountDetails({
    changes: {
      status: { old: "completed", new: "pending" },
      editionId: { old: null, new: "2026-10" },
    },
    changesStatus: AUDIT_CHANGES_STATUS.visible,
  });
  const rows = view.getAllByRole("row").map((row) => row.textContent);
  expect(rows).toEqual([
    "FieldBeforeAfter",
    "Statuscompletedpending",
    `Edition Id${messages.settings.organization.auditLogsEmptyValue}2026-10`,
  ]);
});

test("changes for an unrecognized resource show a withheld note", () => {
  const details = mountDetails({
    changes: null,
    changesStatus: AUDIT_CHANGES_STATUS.unrecognizedResource,
  });
  expect(details.getByTestId("details").textContent).toBe(
    messages.common.detailsHiddenUnrecognizedResource,
  );
});

test("before and after envelopes read as a diff with a plain field label", () => {
  const view = mountDetails({
    changes: { due_date: { before: "2026-01-01", after: "2026-02-01" } },
    changesStatus: AUDIT_CHANGES_STATUS.visible,
  });
  const rows = view.getAllByRole("row").map((row) => row.textContent);
  expect(rows).toEqual(["FieldBeforeAfter", "Due date2026-01-012026-02-01"]);
});

test("the details keep the recorded changes behind an explicit disclosure", () => {
  const changes = { amount: { old: 100, new: 200 } };
  const view = mountDetails({
    changes,
    changesStatus: AUDIT_CHANGES_STATUS.visible,
  });
  const trigger = view.getByRole("button", { name: messages.common.details });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(view.container.querySelector("pre")?.textContent).toBe(
    JSON.stringify(changes, null, 2),
  );
});

test("unavailable label uses the selected locale", () => {
  const view = mountDetails(
    { changes: null, changesStatus: AUDIT_CHANGES_STATUS.featureUnavailable },
    { locale: "cs", localizedMessages: czechMessages },
  );
  expect(view.getByTestId("details").textContent).toBe(
    czechMessages.common.detailsHiddenFeatureUnavailable,
  );
});
