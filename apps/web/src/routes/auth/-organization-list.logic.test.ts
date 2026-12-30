import { expect, test } from "bun:test";

import { organizationListDetail } from "./-organization-list.logic";

const HARBROOK = { id: "1", name: "Harbrook & Partners", slug: "harbrook" };
const NORTHSTAR = { id: "2", name: "Northstar", slug: "northstar" };

test("a name of its own needs no address", () => {
  expect(organizationListDetail(HARBROOK, [HARBROOK, NORTHSTAR])).toBeNull();
});

test("two of one name are told apart by their addresses", () => {
  const other = { ...HARBROOK, id: "3", slug: "harbrook-brno" };
  const all = [HARBROOK, other, NORTHSTAR];
  expect(organizationListDetail(HARBROOK, all)).toBe("harbrook");
  expect(organizationListDetail(other, all)).toBe("harbrook-brno");
});
