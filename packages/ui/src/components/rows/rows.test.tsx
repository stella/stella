import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import {
  ActionRow,
  ItemRow,
  LinkRow,
  RowsSection,
  SelectRow,
  ShortcutRow,
  TextFieldRow,
  ToggleRow,
} from "./index";
import type { RowState } from "./index";

const REASON = "Turn on sync to change this";
const DISABLED: RowState = { type: "disabled", reason: REASON };
const PENDING: RowState = { type: "pending" };
const noop = () => undefined;

test("a menu is as wide as a text field, and both fill a narrow window", () => {
  const classesOf = (markup: string, pattern: RegExp) =>
    (pattern.exec(markup)?.[1] ?? "").split(" ");
  const menu = renderToStaticMarkup(
    <SelectRow
      onChange={noop}
      options={[{ label: "On", value: "on" }]}
      presentation="menu"
      title="Mode"
      value="on"
    />,
  );
  const field = renderToStaticMarkup(
    <TextFieldRow
      controlId="name"
      description=""
      dir="auto"
      maxLength={10}
      onSave={noop}
      state={{ type: "ready" }}
      title="Name"
      value=""
    />,
  );
  const trigger = classesOf(
    /<button[^>]*data-slot="select-trigger"[^>]*>/u.exec(menu)?.[0] ?? "",
    /class="([^"]*)"/u,
  );
  const box = classesOf(field, /<div class="(ms-auto [^"]*)"/u);
  for (const width of ["w-64", "max-sm:w-full"]) {
    expect(trigger).toContain(width);
    expect(box).toContain(width);
  }
});

/** Every row kind with an interactive control, in the given state. */
const rowsIn = (state: RowState) =>
  [
    [
      "toggle",
      <ToggleRow
        checked={false}
        key="toggle"
        onChange={noop}
        state={state}
        title="Sync"
      />,
    ],
    [
      "select",
      <SelectRow
        key="select"
        onChange={noop}
        options={[
          { label: "On", value: "on" },
          { label: "Off", value: "off" },
        ]}
        presentation="segmented"
        state={state}
        title="Mode"
        value="on"
      />,
    ],
    [
      "action",
      <ActionRow
        action={{ kind: "button", label: "Refresh", onPress: noop }}
        key="action"
        state={state}
        title="Cache"
      />,
    ],
    [
      "link",
      <LinkRow key="link" onOpen={noop} state={state} title="Devices" />,
    ],
    [
      "item",
      <ItemRow
        actions={[{ kind: "button", label: "Open", onPress: noop }]}
        key="item"
        state={state}
        title="Lease.docx"
      />,
    ],
    [
      "item with a menu",
      <ItemRow
        actions={[
          {
            kind: "menu",
            label: "More",
            items: [
              { label: "Rename", onSelect: noop },
              { label: "Move", onSelect: noop },
            ],
          },
        ]}
        key="item-menu"
        state={state}
        title="Brief.docx"
      />,
    ],
    [
      "action with a confirmation",
      <ActionRow
        action={{
          kind: "destructive",
          label: "Delete",
          confirm: {
            title: "Delete the day?",
            description: "Its recorded activity is removed.",
            confirmLabel: "Delete",
            cancelLabel: "Cancel",
            confirmation: "delete",
            describeFailure: () => "The day was not deleted.",
            inputLabel: "Type delete to confirm",
          },
          onConfirm: async () => "done",
        }}
        key="action-destructive"
        state={state}
        title="Today"
      />,
    ],
    [
      "download",
      <ActionRow
        key="download"
        title="Copy"
        state={state}
        action={{
          kind: "link",
          label: "Download",
          href: "/export",
          download: true,
        }}
      />,
    ],
    [
      "dedicated confirmation",
      <ActionRow
        key="confirmation"
        title="Account"
        state={state}
        action={{ kind: "destructive-dialog", label: "Delete", onOpen: noop }}
      />,
    ],
    [
      "shortcut",
      <ShortcutRow
        editLabel="Change shortcut"
        key="shortcut"
        keys={["Mod", "K"]}
        onEdit={noop}
        state={state}
        title="Search"
      />,
    ],
  ] as const;

const markupOf = (row: React.ReactNode) =>
  renderToStaticMarkup(<RowsSection title="Settings">{row}</RowsSection>);

/** Whether the markup holds a control that cannot be used. */
const hasInactiveControl = (markup: string) =>
  /\sdisabled=""|aria-disabled="true"|data-disabled=""/u.test(markup);

describe("a row's state", () => {
  test.each(rowsIn(DISABLED))(
    "a disabled %s row says why, inline, and its control cannot be used",
    (_kind, row) => {
      const markup = markupOf(row);
      expect(markup).toContain(REASON);
      expect(hasInactiveControl(markup)).toBe(true);
    },
  );

  test.each(rowsIn(PENDING))(
    "a pending %s row cannot be used again until it settles",
    (_kind, row) => {
      expect(hasInactiveControl(markupOf(row))).toBe(true);
    },
  );

  test.each(rowsIn({ type: "ready" }))(
    "a ready %s row is usable and says nothing about state",
    (_kind, row) => {
      const markup = markupOf(row);
      expect(markup).not.toContain(REASON);
      expect(hasInactiveControl(markup)).toBe(false);
    },
  );
});

test("a row that leads to an address is the app's link, with its value inside", () => {
  const pattern = "{YYYY}".repeat(20);
  const markup = renderToStaticMarkup(
    <LinkRow
      link={<a href="/numbering" />}
      title="Matter numbering"
      value={pattern}
    />,
  );
  expect(markup).not.toContain("<button");
  expect(markup).toContain('href="/numbering"');
  expect(markup).toMatch(
    /<a [^>]*>.*Matter numbering.*wrap-anywhere[^>]*>\{YYYY\}.*<\/a>/u,
  );
  expect(markup).not.toContain("disabled=");
});
