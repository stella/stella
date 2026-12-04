import { expect, test } from "bun:test";

import sections from "./__fixtures__/full-sections.json" with { type: "json" };
import {
  companiesHouseChargesPage,
  companiesHouseOfficersPage,
  companiesHousePscPage,
  companiesHousePscStatementsPage,
} from "./full.js";

test("keeps ceased reported control and statements as separate records", () => {
  const reported = companiesHousePscPage.parse(sections.reportedControl, 0);
  expect(reported?.items.map(({ name, ceasedOn }) => [name, ceasedOn])).toEqual(
    [
      ["HALLOWBY PARENT HOLDINGS LIMITED", "2023-08-17"],
      ["HALLOWBY GROUP PLC", "2018-02-14"],
    ],
  );
  expect(
    companiesHousePscStatementsPage.parse(sections.pscStatements, 0),
  ).toEqual({
    total: 1,
    items: [
      {
        statement: "no-individual-or-entity-with-signficant-control",
        notifiedOn: "2023-08-17",
        ceasedOn: null,
        withdrawalReason: null,
        linkedPscName: null,
      },
    ],
  });
});

test("retains protected PSC and beneficial-owner statuses with identity withheld", () => {
  const hidden = [
    { kind: "super-secure-person-with-significant-control", ceased: true },
    { kind: "super-secure-beneficial-owner", ceased: false },
  ];
  const payload = {
    total_results: 2,
    items: hidden,
  };
  expect(
    companiesHousePscPage
      .parse(payload, 0)
      ?.items.map(({ kind, name, status, ceasedOn }) => [
        kind,
        name,
        status,
        ceasedOn,
      ]),
  ).toEqual([
    ["super-secure-person-with-significant-control", null, "ceased", null],
    ["super-secure-beneficial-owner", null, "active", null],
  ]);
});

test("projects officer names, roles and dates without forwarding private fields", () => {
  expect(companiesHouseOfficersPage.parse(sections.officers, 0)).toEqual({
    total: 2,
    items: [
      {
        name: "MARLOWE, Alex",
        role: "director",
        appointedOn: "2020-05-11",
        appointedBefore: null,
        resignedOn: null,
      },
      {
        name: "PENROSE, Jordan",
        role: "secretary",
        appointedOn: "2011-09-21",
        appointedBefore: null,
        resignedOn: "2020-05-10",
      },
    ],
  });
});

test("reads charge status and rejects a page that cannot be complete", () => {
  expect(companiesHouseChargesPage.parse(sections.charges, 0)).toEqual({
    total: 7,
    items: [
      {
        chargeNumber: 7,
        chargeCode: "990000010007",
        status: "outstanding",
        createdOn: "2022-11-03",
        deliveredOn: "2022-11-15",
        satisfiedOn: null,
      },
    ],
  });
  expect(
    companiesHouseChargesPage.parse({ total_count: 7, items: [] }, 1),
  ).toBeNull();
  expect(companiesHousePscPage.parse(sections.reportedControl, 1)).toBeNull();
  expect(companiesHousePscPage.parse({ total_results: 0 }, 0)).toEqual({
    total: 0,
    items: [],
  });
});
