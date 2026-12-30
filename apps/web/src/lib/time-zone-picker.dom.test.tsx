import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/", width: 1280 });

const testing = await import("@testing-library/react");
const { useState } = await import("react");
const { IntlProvider } = await import("use-intl");
const { default: messages } = await import("@/i18n/langs/en.json");
const { TimeZonePicker } = await import("@/lib/time-zone-picker");

afterEach(() => {
  setSystemTime();
  testing.cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("time zone picker", () => {
  test("searches and selects a zone while keeping the complete selected name visible", async () => {
    const changes: string[] = [];
    const Host = () => {
      const [value, setValue] = useState("America/New_York");
      return (
        <TimeZonePicker
          id="organization-time-zone"
          jurisdictionCountries={["CZ"]}
          label="Time zone"
          onValueChange={(zone) => {
            changes.push(zone);
            setValue(zone);
          }}
          value={value}
        />
      );
    };
    const ui = testing.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Host />
      </IntlProvider>,
    );
    const trigger = ui.getByRole("combobox", {
      name: "Time zone: America/New York",
    });
    expect(trigger.textContent).toContain("America/New York");

    await testing.act(async () => {
      testing.fireEvent.click(trigger);
    });
    // Before a search only the likely zones stand there, the chosen one first.
    const opened = ui
      .getAllByRole("option")
      .map(({ textContent }) => textContent);
    expect(opened.at(0)).toStartWith("SelectedAmerica/New York");
    expect(opened.length).toBeLessThan(5);
    ui.getByText(messages.common.searchFinds.timeZones);
    const input = ui.getByRole("combobox", { name: messages.common.search });
    if (!(input instanceof HTMLInputElement)) {
      throw new TypeError("Expected the time zone search input");
    }
    await testing.act(async () => {
      testing.fireEvent.input(input, {
        target: { value: "Prague" },
        inputType: "insertText",
      });
    });

    await testing.waitFor(() =>
      expect(
        ui.getAllByRole("option").map((option) => option.textContent),
      ).toEqual([expect.stringContaining("Europe/Prague")]),
    );
    await testing.act(async () => {
      testing.fireEvent.keyDown(input, { key: "ArrowDown" });
      testing.fireEvent.keyDown(input, { key: "Enter" });
    });

    await testing.waitFor(() => expect(changes).toEqual(["Europe/Prague"]));
    expect(trigger.getAttribute("aria-label")).toBe("Time zone: Europe/Prague");
    expect(trigger.textContent).toContain("Europe/Prague");
  });

  test("shows the offsets of the moment the list opens", async () => {
    setSystemTime(new Date("2026-01-15T12:00:00.000Z"));
    const ui = testing.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <TimeZonePicker
          id="open-time-zone"
          label="Time zone"
          onValueChange={() => {}}
          value="Europe/Prague"
        />
      </IntlProvider>,
    );
    setSystemTime(new Date("2026-07-15T12:00:00.000Z"));
    await testing.act(async () => {
      testing.fireEvent.click(
        ui.getByRole("combobox", { name: "Time zone: Europe/Prague" }),
      );
    });

    await testing.waitFor(() => {
      const row = ui
        .getAllByRole("option")
        .find((option) => option.textContent.includes("Europe/Prague"));
      expect(row?.textContent).toContain("UTC+02:00");
    });
  });

  test("only the automatic UTC fallback asks for a choice", () => {
    for (const [value, expected] of [
      ["follow", "Choose time zone"],
      ["UTC", "UTC"],
      ["Europe/Prague", "Prague"],
      ["America/New_York", "New York"],
    ] as const) {
      const ui = testing.render(
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <TimeZonePicker
            id="organization-zone"
            label="Time zone"
            follow={{
              value: "follow",
              zone: "UTC",
              label: "Follow",
              trigger: "Choose time zone",
            }}
            value={value}
            onValueChange={() => {}}
          />
        </IntlProvider>,
      );
      expect(ui.getByRole("combobox").textContent).toContain(expected);
      ui.unmount();
    }
  });

  test("shows the complete follow-jurisdiction choice on the trigger", async () => {
    const label =
      messages.settings.organization.timeZone.followingJurisdiction.replace(
        "{timeZone}",
        "Prague",
      );
    const ui = testing.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <TimeZonePicker
          follow={{ value: "follow-primary", label, zone: "Europe/Prague" }}
          id="follow-time-zone"
          label="Time zone"
          onValueChange={() => {}}
          value="follow-primary"
        />
      </IntlProvider>,
    );
    const trigger = ui.getByRole("combobox", { name: `Time zone: ${label}` });
    expect(trigger.textContent).toContain(label);
    await testing.act(async () => {
      testing.fireEvent.click(trigger);
    });
    const input = ui.getByRole("combobox", { name: messages.common.search });
    await testing.act(async () => {
      testing.fireEvent.input(input, {
        target: { value: "Europe/Prague" },
        inputType: "insertText",
      });
    });
    await testing.waitFor(() => {
      const rows = ui
        .getAllByRole("option")
        .map(({ textContent }) => textContent);
      expect(rows).toHaveLength(2);
      expect(rows).toContainEqual(expect.stringContaining(label));
      expect(rows).toContainEqual(expect.stringContaining("Europe/Prague"));
    });
  });
});
