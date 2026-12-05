import { describe, expect, test } from "bun:test";
import { ValiError } from "valibot";

import { compareCodeUnit } from "@stll/collation";

import {
  PHONE_OVERFLOW_BASELINE_RELATIVE,
  phoneOverflowFailure,
  readPhoneOverflowBaseline,
  type SidewaysOverflow,
} from "../helpers/phone-overflow";
import { PHONE_ROUTE_DEFS } from "../helpers/smoke-route-defs";

const fits: SidewaysOverflow = {
  viewportWidth: 360,
  pageWidth: 360,
  widest: null,
};
const overflowing: SidewaysOverflow = {
  viewportWidth: 360,
  pageWidth: 412,
  widest: {
    element: '[data-testid="matter-toolbar"]',
    right: 412,
    container: "main#content",
    breaksOutAt: "div.flex inside main#content",
  },
};

describe("phone overflow baseline", () => {
  const baseline = readPhoneOverflowBaseline();

  test("lists each route once, sorted", () => {
    expect(baseline).toEqual([...new Set(baseline)].toSorted(compareCodeUnit));
  });

  test("lists only routes the phone walk visits", () => {
    const walked = new Set(PHONE_ROUTE_DEFS.map((def) => def.template));
    expect(
      baseline.filter((route) => !walked.has(route)),
      `remove these routes from ${PHONE_OVERFLOW_BASELINE_RELATIVE}: the phone walk no longer visits them`,
    ).toEqual([]);
  });

  test("rejects a file without a route list", () => {
    expect(() => readPhoneOverflowBaseline('{"route": []}')).toThrow(ValiError);
  });
});

describe("phone overflow failure", () => {
  test("a route that fits and is not baselined passes", () => {
    expect(
      phoneOverflowFailure({
        route: "/chat",
        overflow: fits,
        baselined: false,
      }),
    ).toBeNull();
  });

  test("a baselined route that still overflows passes", () => {
    expect(
      phoneOverflowFailure({
        route: "/chat",
        overflow: overflowing,
        baselined: true,
      }),
    ).toBeNull();
  });

  test("an overflowing route names its overflow, the culprit and the fix", () => {
    const failure = phoneOverflowFailure({
      route: "/workspaces/$workspaceId",
      overflow: overflowing,
      baselined: false,
    });
    expect(failure).toContain(
      "route /workspaces/$workspaceId overflows by 52 px at 360 px wide",
    );
    expect(failure).toContain(
      'widest element: [data-testid="matter-toolbar"], right edge at 412 px; it sticks out of main#content through div.flex inside main#content.',
    );
    expect(failure).toContain("overflow-x-auto");
    expect(failure).toContain(
      `Do not add the route to ${PHONE_OVERFLOW_BASELINE_RELATIVE}`,
    );
  });

  test("an overflow with no element found says where else to look", () => {
    expect(
      phoneOverflowFailure({
        route: "/chat",
        overflow: { ...overflowing, widest: null },
        baselined: false,
      }),
    ).toContain("no single element was found");
  });

  test("a baselined route that fits must leave the baseline", () => {
    expect(
      phoneOverflowFailure({ route: "/chat", overflow: fits, baselined: true }),
    ).toBe(
      `route /chat no longer scrolls sideways at 360 px. Remove "/chat" from ${PHONE_OVERFLOW_BASELINE_RELATIVE} so it stays fixed.`,
    );
  });
});
