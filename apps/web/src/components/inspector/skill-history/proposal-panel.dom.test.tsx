import { useState } from "react";
import type { ComponentProps } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json";
import { toSafeId } from "@/lib/safe-id";

import type { SkillProposalDecision } from "./skill-history.logic";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { Tabs, TabsPanel } = await import("@stll/ui/tabs");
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
  takeOver: null,
  writtenOn: null,
} satisfies Proposal;

const lawChange = {
  ...ordinary,
  canSchedule: true,
  publishAt: "2027-01-01",
  lawSignalId: toSafeId<"signal">("01990000-0000-7000-8000-000000000204"),
} satisfies Proposal;

const showReview = (proposal: Proposal, isAuthor = false, canSend = true) => {
  const statuses: string[] = [];
  const submitted: SkillProposalDecision[] = [];
  let takenOver = 0;
  const ui = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="America/Los_Angeles">
        <ProposalActionBar
          deciding={false}
          isAuthor={isAuthor}
          onUpdateToCurrent={noop}
          onTakeOver={() => {
            takenOver += 1;
          }}
          onBack={noop}
          onDecide={(decision) => {
            submitted.push(decision);
          }}
          onDelete={async () => "done"}
          canSend={canSend}
          onChangeStatus={(status) => {
            statuses.push(status);
          }}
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
  return { ui, decisions, submitted, statuses, takeOvers: () => takenOver };
};

test.each([
  { status: "draft", decisions: [] },
  { status: "proposed", decisions: ["Reject", "Accept"] },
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
    "Reject",
    "Publish on Jan 1, 2027",
  ]);
  fireEvent.click(ui.getByRole("button", { name: label }));
  expect(submitted).toEqual([decision]);
});

test.each([null, "2024-01-01"])(
  "an undated or already effective change (%s) can only be published immediately",
  (publishAt) => {
    expect(
      showReview({ ...lawChange, canSchedule: false, publishAt }).decisions,
    ).toEqual(["Reject", "Publish now"]);
  },
);

test("a reviewer may reject a superseded law change but cannot overwrite newer edits", () => {
  const { ui, decisions } = showReview({ ...lawChange, baseIsCurrent: false });
  expect(decisions).toEqual(["Reject"]);
  expect(ui.getByText(messages.skillHistory.changedMeanwhile)).toBeDefined();
});

const { writtenInCloudInstead } = messages.skillHistory;

test.each<{
  name: string;
  writtenOn: Proposal["writtenOn"];
  line: string | null;
}>([
  {
    name: "a member's computer",
    writtenOn: { target: "desktop", harness: "codex" },
    line: "Written on a member's computer · Codex",
  },
  {
    name: "the cloud, as no computer handled it",
    writtenOn: { target: "cloud", reason: "no_computer_answered" },
    line: writtenInCloudInstead,
  },
  {
    name: "the cloud, as nobody agreed",
    writtenOn: { target: "cloud", reason: "no_member_agreed" },
    line: null,
  },
  { name: "an unknown place", writtenOn: null, line: null },
])("a law change written on $name says so only where it helps", (written) => {
  const { ui } = showReview({ ...lawChange, writtenOn: written.writtenOn });
  expect(
    ui.queryAllByText(/^Written /u).map((line) => line.textContent),
  ).toEqual(written.line === null ? [] : [written.line]);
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

test("a proposal the server lets into the draft offers exactly that", () => {
  const { ui, submitted, takeOvers } = showReview(
    { ...ordinary, status: "draft", takeOver: "available" },
    true,
  );
  fireEvent.click(
    ui.getByRole("button", { name: messages.skillHistory.takeOver }),
  );
  expect(takeOvers()).toBe(1);
  expect(submitted).toEqual([]);
});

test.each([
  null,
  "base_changed",
  "decided",
  "draft_changed",
  "law_change",
  "taken",
  "unchanged",
] as const)("nothing is offered for the draft when it is %s", (takeOver) => {
  const { ui } = showReview({ ...ordinary, takeOver });
  expect(
    ui.queryByRole("button", { name: messages.skillHistory.takeOver }) === null,
  ).toBe(true);
  expect(ui.queryByText(messages.skillHistory.takenOver) !== null).toBe(
    takeOver === "taken",
  );
  expect(
    ui.container.textContent.includes(
      messages.skillHistory.takeOverDraftChangedDescription,
    ),
  ).toBe(takeOver === "draft_changed");
});

test("a private draft can go straight into the skill without waiting for another editor", () => {
  const { ui, takeOvers } = showReview(
    { ...ordinary, status: "draft", takeOver: "available" },
    true,
    false,
  );
  expect(
    ui.queryByRole("button", { name: messages.skillHistory.submitForReview }),
  ).toBeNull();
  fireEvent.click(
    ui.getByRole("button", { name: messages.skillHistory.takeOver }),
  );
  expect(takeOvers()).toBe(1);
});

test("a sole editor can withdraw a submitted change and put it into the draft", () => {
  const authoring = { ...ordinary, takeOver: "available" } as const;
  const initial = showReview({ ...authoring, status: "draft" }, true);
  fireEvent.click(
    initial.ui.getByRole("button", {
      name: messages.skillHistory.submitForReview,
    }),
  );
  expect(initial.statuses).toEqual(["proposed"]);
  initial.ui.unmount();
  const sent = showReview({ ...authoring, status: "proposed" }, true);
  fireEvent.click(
    sent.ui.getByRole("button", {
      name: messages.skillHistory.withdrawProposal,
    }),
  );
  expect(sent.statuses).toEqual(["draft"]);
  sent.ui.unmount();
  const again = showReview({ ...authoring, status: "draft" }, true);
  fireEvent.click(
    again.ui.getByRole("button", { name: messages.skillHistory.takeOver }),
  );
  expect(again.takeOvers()).toBe(1);
});

test("the focus stays in the text's tab when the open proposal is deleted", async () => {
  const proposedHeading = "Proposed text";
  const publishedHeading = "Published text";
  const Review = () => {
    const [isOpen, setIsOpen] = useState(true);
    return (
      <Tabs value="text">
        <TabsPanel aria-label="Edit" value="text">
          {isOpen ? (
            <>
              <ProposalActionBar
                canSend
                deciding={false}
                isAuthor
                onBack={noop}
                onChangeStatus={noop}
                onDecide={noop}
                onDelete={async () => {
                  setIsOpen(false);
                  return await Promise.resolve("done");
                }}
                onSummaryChange={noop}
                onTakeOver={noop}
                onUpdateToCurrent={noop}
                proposal={ordinary}
              />
              <div contentEditable suppressContentEditableWarning>
                <h2>{proposedHeading}</h2>
              </div>
            </>
          ) : (
            <section>
              <div contentEditable suppressContentEditableWarning>
                <h2>{publishedHeading}</h2>
              </div>
            </section>
          )}
        </TabsPanel>
      </Tabs>
    );
  };
  const ui = render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="America/Los_Angeles">
        <Review />
      </FormattingProvider>
    </IntlProvider>,
  );
  const remove = ui.getByRole("button", { name: messages.common.delete });
  await act(async () => {
    remove.focus();
    fireEvent.click(remove);
  });
  const dialog = await ui.findByRole("alertdialog");
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true),
  );
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: messages.skillHistory.deleteProposal,
      }),
    );
  });
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Edit");
});
