import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

import type { SkillProposalDecision } from "./skill-history.logic";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { ProposalActionBar } = await import("./proposal-panel");

afterEach(cleanup);
afterAll(async () => unregisterDomEnvironment());

const noop = () => undefined;
type Proposal = ComponentProps<typeof ProposalActionBar>["proposal"];

const ordinary = {
  status: "proposed",
  summary: "Appeal deadline",
  baseIsCurrent: true,
  canReview: true,
  canSchedule: false,
  publishAt: null,
  lawSignalId: null,
} satisfies Proposal;

const lawChange = {
  ...ordinary,
  canSchedule: true,
  publishAt: "2027-01-01",
  lawSignalId: toSafeId<"signal">("01990000-0000-7000-8000-000000000204"),
} satisfies Proposal;

const showReview = (proposal: Proposal, isAuthor = false) => {
  const submitted: SkillProposalDecision[] = [];
  const ui = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="America/Los_Angeles">
        <ProposalActionBar
          deciding={false}
          isAuthor={isAuthor}
          onUpdateToCurrent={noop}
          onBack={noop}
          onDecide={(decision) => {
            submitted.push(decision);
          }}
          onDelete={async () => undefined}
          onSubmitForReview={noop}
          onSummaryChange={noop}
          proposal={proposal}
        />
      </FormattingProvider>
    </IntlProvider>,
  );
  const decisions = within(ui.container)
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.textContent)
    .filter((name) => name !== messages.skillHistory.backToCurrent);
  return { ui, decisions, submitted };
};

test.each([
  { status: "draft", decisions: [] },
  { status: "proposed", decisions: ["Accept", "Reject"] },
  { status: "accepted", decisions: [] },
  { status: "rejected", decisions: [] },
] as const)(
  "a manager sees decisions $decisions on a $status proposal",
  ({ status, decisions }) => {
    expect(showReview({ ...ordinary, status }).decisions).toEqual([
      ...decisions,
    ]);
  },
);

test.each([
  { label: "Publish now", decision: "accepted" },
  { label: "Publish on Jan 1, 2027", decision: "scheduled" },
  { label: "Reject", decision: "rejected" },
])("a law change sends $decision from $label", ({ label, decision }) => {
  const { ui, submitted, decisions } = showReview(lawChange);
  expect(decisions).toEqual([
    "Publish now",
    "Publish on Jan 1, 2027",
    "Reject",
  ]);
  fireEvent.click(ui.getByRole("button", { name: label }));
  expect(submitted).toEqual([decision]);
});

test.each([null, "2024-01-01"])(
  "an undated or already effective change (%s) can only be published immediately",
  (publishAt) => {
    expect(
      showReview({ ...lawChange, canSchedule: false, publishAt }).decisions,
    ).toEqual(["Publish now", "Reject"]);
  },
);

test("a reviewer may reject a superseded law change but cannot overwrite newer edits", () => {
  const { ui, decisions } = showReview({ ...lawChange, baseIsCurrent: false });
  expect(decisions).toEqual(["Reject"]);
  expect(ui.getByText(messages.common.outOfDate)).toBeDefined();
});

test("viewing the proposal alone gives no publication rights", () => {
  expect(showReview({ ...lawChange, canReview: false }).decisions).toEqual([]);
});

test.each([
  { status: "scheduled", label: messages.skillHistory.statusScheduled },
  { status: "stale", label: messages.common.outOfDate },
] as const)(
  "a $status proposal can no longer be decided",
  ({ status, label }) => {
    const { decisions, ui } = showReview({
      ...lawChange,
      status,
      canSchedule: false,
    });
    expect(decisions).toEqual([]);
    expect(ui.getByText(label)).toBeDefined();
    if (status === "scheduled") {
      expect(ui.getByText("Jan 1, 2027")).toBeDefined();
    }
  },
);

test("a manager who wrote the proposal may reject it but cannot accept it", () => {
  const { ui } = showReview(ordinary, true);
  expect(ui.queryByRole("button", { name: "Accept" })).toBeNull();
  expect(ui.getByRole("button", { name: "Reject" })).toBeDefined();
});

test("an ordinary stale proposal offers a base update before acceptance", () => {
  expect(showReview({ ...ordinary, baseIsCurrent: false }).decisions).toEqual([
    "Update to current version",
    "Reject",
  ]);
  expect(
    showReview({ ...ordinary, status: "draft", baseIsCurrent: false })
      .decisions,
  ).toEqual(["Update to current version"]);
});
