import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";
import { IntlProvider } from "use-intl";

import messages from "@/i18n/langs/en.json";
import { AnswerSource } from "@/routes/_protected.workspaces/$workspaceId/-components/table/answer-source";
import {
  CitedPagesShown,
  TableCellOpen,
} from "@/routes/_protected.workspaces/$workspaceId/-components/table/table-cell-engagement";

type Cell = {
  pagesShown?: boolean;
  engaged?: boolean;
  open?: boolean;
  numeric?: boolean;
  cited?: boolean;
};

const render = ({
  pagesShown = false,
  engaged = false,
  open = false,
  numeric = false,
  cited = true,
}: Cell) =>
  renderToStaticMarkup(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <CitedPagesShown value={pagesShown}>
        <TableCellOpen value={open}>
          <AnswerSource
            engaged={engaged}
            numeric={numeric}
            source={
              cited
                ? {
                    onOpen: () => undefined,
                    place: { kind: "page", pageNumber: 3 },
                  }
                : null
            }
          />
        </TableCellOpen>
      </CitedPagesShown>
    </IntlProvider>,
  );

const placementOf = (cell: Cell) =>
  /data-cited-page="([^"]*)"/u.exec(render(cell))?.[1];

test("a cell at rest draws nothing for its page unless the reader asks for pages", () => {
  for (const numeric of [true, false]) {
    for (const cited of [true, false]) {
      expect(render({ numeric, cited })).toBe("");
    }
  }
  expect(placementOf({ pagesShown: true })).toBe("column");
});

test("the cell in use lays its page over the cell, so nothing in the row moves", () => {
  for (const numeric of [true, false]) {
    for (const use of [{ engaged: true }, { open: true }]) {
      expect(placementOf({ ...use, numeric })).toBe("over");
      expect(render({ ...use, numeric })).toContain("absolute");
    }
  }
  // An open cell needs its width even where every page is shown.
  expect(placementOf({ pagesShown: true, open: true })).toBe("over");
});

test("with pages shown, a figure without one keeps the same room", () => {
  expect(render({ pagesShown: true, numeric: true, cited: false })).toContain(
    "w-9",
  );
  expect(render({ pagesShown: true, cited: false })).toBe("");
});

test("a closed cell names its page for the keyboard and touch only, and never beside its card", () => {
  const closed = render({ engaged: true });
  expect(closed).toContain("group-not-focus-within/cell-content:hidden");
  expect(closed).toContain("peer-data-popup-open/source:");
  expect(render({ open: true })).not.toContain("group-not-focus-within");
  expect(render({ pagesShown: true })).not.toContain("group-not-focus-within");
});
