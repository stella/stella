import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import {
  ActionRow,
  ItemRow,
  LinkRow,
  RowsSection,
  SelectRow,
  ShortcutRow,
  ToggleRow,
} from "./index";
import type { RowState } from "./index";

const REASON = "Turn on sync to change this";
const DISABLED: RowState = { type: "disabled", reason: REASON };
const PENDING: RowState = { type: "pending" };
const noop = () => undefined;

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
            items: [{ label: "Rename", onSelect: noop }],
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
