import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { revealInTable } from "./table-sideways";

GlobalRegistrator.register();

afterAll(async () => {
  await unregisterDomEnvironment();
});

const MATCH = new DOMRect(500, 0, 40, 20);

type Scene = {
  columns: readonly DOMRect[];
  dir: "ltr" | "rtl";
  matchIn: number;
};

/** A box 400 px wide, and where it is told to go for a match at 500 px. */
const revealed = ({ columns, dir, matchIn }: Scene) => {
  const box = document.createElement("div");
  box.dataset["readerTable"] = "";
  box.style.direction = dir;
  Object.defineProperty(box, "clientWidth", { value: 400 });
  box.getBoundingClientRect = () => new DOMRect(0, 0, 400, 100);
  const cells = [...columns, MATCH].map((rect, index) => {
    const cell = document.createElement("span");
    if (index < columns.length) {
      cell.dataset["readerHeldColumn"] = String(index + 1);
    }
    cell.getBoundingClientRect = () => rect;
    return cell;
  });
  box.append(...cells);
  document.body.replaceChildren(box);
  const moves: (number | undefined)[] = [];
  box.scrollTo = (options?: ScrollToOptions | number) => {
    moves.push(typeof options === "object" ? options.left : undefined);
  };
  const element = cells[matchIn];
  if (element === undefined) {
    throw new TypeError("The scene has no such cell");
  }
  revealInTable({ behavior: "instant", element, rect: MATCH });
  return moves;
};

const ONE = [new DOMRect(0, 0, 60, 20)];
const TWO = [...ONE, new DOMRect(60, 0, 80, 20)];
/** Together over 40 % of the box, so only the first stays. */
const TOO_WIDE = [...ONE, new DOMRect(60, 0, 120, 20)];

test("a match comes to the middle of what the held columns leave", () => {
  // No held column: the middle of the box.
  expect(revealed({ columns: [], dir: "ltr", matchIn: 0 })).toEqual([320]);
  // Beside 60 px, or 140 px, and the fade of 32 px.
  expect(revealed({ columns: ONE, dir: "ltr", matchIn: 1 })).toEqual([
    520 - (92 + 400) / 2,
  ]);
  expect(revealed({ columns: TWO, dir: "ltr", matchIn: 2 })).toEqual([
    520 - (172 + 400) / 2,
  ]);
  expect(revealed({ columns: TOO_WIDE, dir: "ltr", matchIn: 2 })).toEqual([
    520 - (92 + 400) / 2,
  ]);
  expect(revealed({ columns: TWO, dir: "rtl", matchIn: 2 })).toEqual([
    520 - (0 + 228) / 2,
  ]);
});

test("a match in a held column moves nothing", () => {
  expect(revealed({ columns: ONE, dir: "ltr", matchIn: 0 })).toEqual([]);
  expect(revealed({ columns: TWO, dir: "ltr", matchIn: 1 })).toEqual([]);
  // The second column scrolls where only the first one stays.
  expect(revealed({ columns: TOO_WIDE, dir: "ltr", matchIn: 1 })).toHaveLength(
    1,
  );
});
