import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  AUDIT_ACTION,
  LEGAL_LIST_ITEM_OPERATION,
} from "@stll/api-contract/audit-log";
import type { LegalListItemOperation } from "@stll/api-contract/audit-log";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import english from "@/i18n/langs/en.json";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, render } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { ListItemActivityLabel } = await import("./list-item-activity-label");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const label = (operation: string | null, action: string) =>
  render(
    <IntlProvider locale="en" messages={english} timeZone="UTC">
      <ListItemActivityLabel action={action} operation={operation} />
    </IntlProvider>,
  ).container.textContent;

// Total: a new operation needs the words a reader sees for it.
const WORDS = {
  comment_added: "Updated",
  fact_details_set: "Updated",
  list_item_updated: "Updated",
  occurred_on_set: "Updated",
  review_recorded: "Reviewed",
  sample_case_fact_created: "Updated",
  source_added: "Added · Document",
  source_verification_changed: "Reviewed · Document",
} satisfies Record<LegalListItemOperation, string>;

for (const operation of Object.values(LEGAL_LIST_ITEM_OPERATION)) {
  test(`an update recorded as ${operation} reads “${WORDS[operation]}”`, () => {
    expect(label(operation, AUDIT_ACTION.UPDATE)).toBe(WORDS[operation]);
  });
}

test("a record with another or no operation is named by its action", () => {
  expect(label(null, AUDIT_ACTION.CREATE)).toBe("Created");
  expect(label("assignee_added", AUDIT_ACTION.UPDATE)).toBe("Updated");
});
