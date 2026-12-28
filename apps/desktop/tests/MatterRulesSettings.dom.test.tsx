import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

GlobalRegistrator.register({ url: "http://localhost/" });

const { act, cleanup, fireEvent, render, within } =
  await import("@testing-library/react");
const { clearMocks, mockIPC } = await import("@tauri-apps/api/mocks");
const { MatterRulesSettings } =
  await import("../src/activity/MatterRulesSettings");
const { DesktopIntlProvider, defaultMessages } = await import("../src/i18n");

afterEach(() => {
  cleanup();
  clearMocks();
});

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

const messages = defaultMessages.activity;
const MATTER_ID = "2d0b882a-911b-404b-98b2-ff61c8dcec96";
const RULE = {
  id: "lease",
  field: "title",
  op: "contains",
  value: "Renewal notes",
  matterId: MATTER_ID,
};

const renderRules = (save: (args: unknown) => unknown) => {
  mockIPC(
    (command, args) => {
      switch (command) {
        case "activity_get_matter_rules":
          return {
            type: "stored",
            revision: 1,
            rules: [RULE],
            reviewRuleIds: [],
          };
        case "time_entry_resolve_rule_matters":
          return [
            {
              type: "accessible",
              matter: { id: MATTER_ID, name: "Quayside lease renewal" },
            },
          ];
        case "activity_save_matter_rules":
          return save(args);
        default:
          return null;
      }
    },
    { shouldMockEvents: true },
  );
  return render(
    <DesktopIntlProvider language="en" messages={defaultMessages}>
      <MatterRulesSettings date="2026-03-10" />
    </DesktopIntlProvider>,
  );
};

test.each([
  { name: "is refused", answer: { type: "unavailable" } },
  { name: "conflicts twice", answer: { type: "conflict" } },
])("a rule whose delete $name keeps the question open", async ({ answer }) => {
  const saves: unknown[] = [];
  const view = renderRules((args) => {
    saves.push(args);
    if (answer.type === "unavailable") {
      throw new Error("The store is locked");
    }
    return answer;
  });
  fireEvent.click(
    await view.findByRole("button", { name: messages.matterRuleDelete }),
  );
  const dialog = await view.findByRole("alertdialog");
  expect(saves).toEqual([]);

  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: messages.matterRuleDelete }),
    );
  });
  const failure = await within(dialog).findByRole("alert");
  expect(failure.textContent).toBe(messages.matterLearningSaveFailed);
  expect(saves).not.toEqual([]);
  expect(view.getByDisplayValue(RULE.value)).toBeTruthy();
});

test("a rule edit that is not saved says so on the page", async () => {
  const view = renderRules(() => {
    throw new Error("The store is locked");
  });
  const field = await view.findByDisplayValue(RULE.value);
  fireEvent.change(field, { target: { value: "Signed renewal" } });

  await act(async () => {
    fireEvent.click(
      view.getByRole("button", { name: defaultMessages.clipboard.save }),
    );
  });

  expect((await view.findByRole("alert")).textContent).toBe(
    messages.matterLearningSaveFailed,
  );
  expect(view.getByDisplayValue("Signed renewal")).toBeTruthy();
});
