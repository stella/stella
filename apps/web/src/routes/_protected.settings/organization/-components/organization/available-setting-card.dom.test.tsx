import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, describe, expect, test } from "bun:test";

import { MAX_NEW_LAW_SUGGESTIONS_PER_DAY } from "@stll/api-contract/organization-ai-config";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { isDisabledControl } from "@/__fixtures__/disabled-control";
import messages from "@/i18n/langs/en.json" with { type: "json" };

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/models",
});
const { cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { PendingTextIntlScope } = await import("@/components/pending-text");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AvailableSettingControl } = await import("./available-setting-card");
const { LawSuggestionsControl } = await import("./law-suggestions-card");
const { LAW_SUGGESTIONS_COPY, VERIFICATION_DECISION_MODEL_COPY } =
  await import("./available-setting-card.pending");

afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

describe.each([
  {
    name: "verification verdicts",
    keys: VERIFICATION_DECISION_MODEL_COPY,
    copy: messages.settings.organization.verificationDecisionModel,
  },
  {
    name: "law suggestions",
    keys: LAW_SUGGESTIONS_COPY,
    copy: messages.settings.organization.lawSuggestions,
  },
])("the switch of $name", ({ keys, copy }) => {
  type MountOptions = {
    enabled: boolean;
    available: boolean;
    canEdit?: boolean;
    pending?: boolean;
  };

  const mount = ({
    enabled,
    available,
    canEdit = true,
    pending = false,
  }: MountOptions) => {
    const changes: boolean[] = [];
    render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <PendingTextIntlScope formattingLocale="en">
          <AvailableSettingControl
            copy={keys}
            setting={{ enabled, available }}
            canEdit={canEdit}
            pending={pending}
            onChange={(next) => {
              changes.push(next);
            }}
          />
        </PendingTextIntlScope>
      </IntlProvider>,
    );
    const disclosure = screen.queryByRole("button", {
      name: new RegExp(`${copy.title} .+`, "u"),
    });
    if (keys.section === null) {
      expect(screen.queryByRole("switch")).toBeNull();
      fireEvent.click(
        disclosure ?? panic("Expected law suggestions disclosure"),
      );
    }
    return {
      changes,
      readControl: () => screen.getByRole("switch", { name: copy.title }),
    };
  };

  const isDisabled = (control: HTMLElement) =>
    isDisabledControl(control) || Object.hasOwn(control.dataset, "disabled");

  test("off with what it needs, it can be turned on", () => {
    const { readControl, changes } = mount({ enabled: false, available: true });
    const control = readControl();
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(isDisabled(control)).toBe(false);
    expect(screen.queryByText(copy.unavailable)).toBeNull();
    fireEvent.click(control);
    expect(changes).toEqual([true]);
  });

  test("off without what it needs, it cannot be turned on", () => {
    if (keys.whileUnavailable === "leftOut") {
      mount({ enabled: false, available: false });
      expect(screen.queryByRole("switch")).toBeNull();
      expect(screen.queryByRole("heading")).toBeNull();
      return;
    }
    const { readControl, changes } = mount({
      enabled: false,
      available: false,
    });
    const control = readControl();
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(isDisabled(control)).toBe(true);
    expect(screen.getByText(copy.unavailable)).toBeDefined();
    fireEvent.click(control);
    expect(changes).toEqual([]);
  });

  test("left on after what it needs went away, it can still be turned off", () => {
    const { readControl, changes } = mount({ enabled: true, available: false });
    const control = readControl();
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(isDisabled(control)).toBe(false);
    expect(screen.getByText(copy.unavailable)).toBeDefined();
    fireEvent.click(control);
    expect(changes).toEqual([false]);
  });

  test.each([
    { canEdit: false, pending: false },
    { canEdit: true, pending: true },
  ])(
    "a member who cannot edit, or a save in flight, disables it ($canEdit, $pending)",
    ({ canEdit, pending }) => {
      const { readControl } = mount({
        enabled: true,
        available: true,
        canEdit,
        pending,
      });
      expect(isDisabled(readControl())).toBe(true);
    },
  );
});

const USED_UP = "stella can draft more new wording tomorrow.";
const { nobodyAgreed } = messages.settings.organization.lawSuggestions;

test.each([
  {
    name: "on and used up",
    enabled: true,
    usedUpToday: 5,
    writer: "own_key" as const,
    shown: USED_UP,
  },
  {
    name: "on with calls left",
    enabled: true,
    usedUpToday: null,
    writer: "own_key" as const,
    shown: null,
  },
  {
    name: "on and written on members' computers",
    enabled: true,
    usedUpToday: null,
    writer: "member_computers" as const,
    shown: null,
  },
  {
    name: "on with nobody to write them",
    enabled: true,
    usedUpToday: null,
    writer: "nothing" as const,
    shown: nobodyAgreed,
  },
  {
    name: "off",
    enabled: false,
    usedUpToday: 5,
    writer: null,
    shown: null,
  },
])("law suggestions $name", async ({ enabled, usedUpToday, writer, shown }) => {
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <FormattingProvider locale="en" timeZone="UTC">
        <PendingTextIntlScope formattingLocale="en">
          <LawSuggestionsControl
            setting={{
              enabled,
              available: true,
              writer,
              usedUpToday,
            }}
            canEdit
            pending={false}
            onChange={() => {}}
          />
        </PendingTextIntlScope>
      </FormattingProvider>
    </IntlProvider>,
  );
  const rule = messages.settings.organization.lawSuggestions;
  const status = enabled
    ? messages.knowledge.mcp.on
    : messages.knowledge.mcp.off;
  const trigger = screen.getByRole("button", {
    name: `${rule.title} ${status}`,
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  if (shown !== null) {
    expect(screen.getByText(shown)).toBeDefined();
  }
  expect(screen.queryByRole("switch")).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByRole("switch", { name: rule.title })).toBeDefined();
  expect(
    [USED_UP, nobodyAgreed].filter(
      (line) => screen.queryAllByText(line).length > 0,
    ),
  ).toEqual(shown === null ? [] : [shown]);
  fireEvent.click(screen.getByRole("button", { name: rule.title }));
  expect(
    await screen.findByText(
      `Your organization gets at most ${MAX_NEW_LAW_SUGGESTIONS_PER_DAY} new suggestions a day.`,
      { exact: false },
    ),
  ).toBeDefined();
});
