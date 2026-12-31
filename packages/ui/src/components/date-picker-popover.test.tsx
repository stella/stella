import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { TOUCH_TARGET_CLASS } from "../lib/touch-target";
import { DatePickerPopover } from "./date-picker-popover";

const noop = () => undefined;

/** The popup portals on open, so the trigger is the only server-rendered button. */
const triggerTag = (markup: string): string =>
  /<button[^>]*>/u.exec(markup)?.[0] ?? "";

describe("DatePickerPopover trigger", () => {
  test("today is opt-in and never replaces an overdue warning", () => {
    const trigger = (isToday: boolean, isOverdue: boolean) =>
      triggerTag(
        renderToStaticMarkup(
          <DatePickerPopover
            onChange={noop}
            isToday={isToday}
            isOverdue={isOverdue}
            value="2026-03-05"
          />,
        ),
      );
    expect(trigger(false, false)).not.toContain("text-warning");
    expect(trigger(true, false)).toContain("text-warning");
    expect(trigger(true, true)).toContain("text-destructive");
  });

  test("a disabled picker cannot be opened", () => {
    const trigger = triggerTag(
      renderToStaticMarkup(
        <DatePickerPopover disabled onChange={noop} value="2026-03-05" />,
      ),
    );

    expect(trigger).toContain(" disabled=");
    expect(trigger).toContain("data-disabled");
  });

  test("merges the host's classes into the trigger", () => {
    const trigger = triggerTag(
      renderToStaticMarkup(
        <DatePickerPopover className="w-40" onChange={noop} value={null} />,
      ),
    );

    expect(trigger).toContain("w-40");
    expect(trigger).not.toContain("w-full");
  });

  test("a form date has one bordered text input and a trailing calendar button", () => {
    const inline = triggerTag(
      renderToStaticMarkup(<DatePickerPopover onChange={noop} value={null} />),
    );
    const field = renderToStaticMarkup(
      <DatePickerPopover
        editable
        yearlessDate="nearest"
        onChange={noop}
        value={null}
        variant="field"
      />,
    );
    const filter = renderToStaticMarkup(
      <DatePickerPopover onChange={noop} value={null} variant="field" />,
    );
    expect(filter).not.toContain("<input");
    expect(triggerTag(filter)).toContain("border-input");
    expect(field).toContain('data-slot="input-group"');
    expect(field).toContain('data-align="inline-end"');
    expect(field.indexOf("<input")).toBeGreaterThan(0);
    expect(field.indexOf("<button")).toBeGreaterThan(field.indexOf("<input"));

    expect(inline).not.toContain("border-input");
    expect(field).toContain("border-input");
    for (const reach of TOUCH_TARGET_CLASS.split(" ")) {
      expect(triggerTag(field)).toContain(Bun.escapeHTML(reach));
    }
  });

  test("the toolbar variant uses compact button metrics at both breakpoints", () => {
    const toolbar = triggerTag(
      renderToStaticMarkup(
        <DatePickerPopover onChange={noop} value={null} variant="toolbar" />,
      ),
    );

    for (const metric of ["h-8", "sm:h-7", "text-sm", "sm:text-xs"]) {
      expect(toolbar).toContain(metric);
    }
  });

  test("date-time mode shows the time in the locale's own format", () => {
    const czech = renderToStaticMarkup(
      <DatePickerPopover
        locale="cs"
        mode="date-time"
        onChange={noop}
        value="2026-03-05T14:30"
      />,
    );
    const english = renderToStaticMarkup(
      <DatePickerPopover
        locale="en-US"
        mode="date-time"
        onChange={noop}
        value="2026-03-05T14:30"
      />,
    );

    expect(czech).toContain("14:30");
    expect(english).toMatch(/2:30\s?PM/u);
  });

  test("date mode keeps the date-only trigger", () => {
    const markup = renderToStaticMarkup(
      <DatePickerPopover locale="en-US" onChange={noop} value="2026-03-05" />,
    );

    expect(markup).toContain("Mar 5, 2026");
    expect(markup).not.toMatch(/\d:\d{2}/u);
  });

  test("date-time mode reads a Date at its UTC wall-clock time", () => {
    const markup = renderToStaticMarkup(
      <DatePickerPopover
        locale="cs"
        mode="date-time"
        onChange={noop}
        value={new Date(Date.UTC(2026, 2, 5, 14, 30))}
      />,
    );

    expect(markup).toContain("14:30");
  });
});
