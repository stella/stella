import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };

import type { SheetRows } from "./silurus-office-viewer";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { SpreadsheetRowDetails } = await import("./spreadsheet-row-details");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const sheet: SheetRows = {
  source: new ArrayBuffer(0),
  name: "Invoices",
  visible: (col) => col !== 2,
  text: (cell) => (cell.value.type === "text" ? cell.value.text : ""),
  rows: [
    {
      index: 1,
      height: null,
      cells: [
        { row: 1, col: 1, value: { type: "text", text: "Client" } },
        { row: 1, col: 2, value: { type: "text", text: "Hidden column" } },
      ],
    },
    ...[4, 8, 12].map((row) => ({
      index: row,
      height: null,
      cells: [
        {
          row,
          col: 1,
          value: { type: "text" as const, text: `Client ${row}` },
        },
        { row, col: 2, value: { type: "text" as const, text: "Hidden value" } },
        {
          row,
          col: 27,
          value: { type: "text" as const, text: "30" },
          formula: "10+20",
        },
      ],
    })),
  ],
};
const mount = (data: SheetRows, selected?: number) =>
  render(
    <IntlProvider locale="en" messages={messages}>
      <TooltipProvider>
        <SpreadsheetRowDetails sheet={data} selected={selected} />
      </TooltipProvider>
    </IntlProvider>,
  );

test("row controls keep keyboard focus across sparse rows and omit hidden columns", async () => {
  mount(sheet);
  expect(screen.getByText("Client 4")).toBeTruthy();
  expect(screen.queryByText("Hidden column")).toBeNull();
  expect(screen.queryByText("Hidden value")).toBeNull();
  expect(screen.getByText("AA")).toBeTruthy();
  expect(screen.getByText("=10+20")).toBeTruthy();
  const next = screen.getByRole("button", { name: messages.common.next });
  await act(async () => {
    next.focus();
  });
  fireEvent.click(next);
  expect(screen.getByText("Client 8")).toBeTruthy();
  expect(document.activeElement === next).toBe(true);
});

test("row details start at the selected row", () => {
  mount(sheet, 12);
  expect(screen.getByText("Client 12")).toBeTruthy();
});

test("an empty sheet has no row controls", () => {
  mount({ ...sheet, rows: [] });
  expect(screen.queryByRole("button")).toBeNull();
});
