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
      ["EXAMPLE PARENT HOLDINGS LIMITED", "2024-10-01"],
      ["EXAMPLE GROUP PLC", "2019-04-01"],
    ],
  );
  expect(
    companiesHousePscStatementsPage.parse(sections.pscStatements, 0),
  ).toEqual({
    total: 1,
    items: [
      {
        statement: "no-individual-or-entity-with-signficant-control",
        notifiedOn: "2024-10-01",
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
        name: "EXAMPLE, Alex",
        role: "director",
        appointedOn: "2019-03-01",
        appointedBefore: null,
        resignedOn: null,
      },
      {
        name: "SAMPLE, Jordan",
        role: "secretary",
        appointedOn: "2012-06-15",
        appointedBefore: null,
        resignedOn: "2019-02-28",
      },
    ],
  });
});

test("reads charge status and rejects a page that cannot be complete", () => {
  expect(companiesHouseChargesPage.parse(sections.charges, 0)).toEqual({
    total: 18,
    items: [
      {
        chargeNumber: 18,
        chargeCode: "990000010018",
        status: "outstanding",
        createdOn: "2025-06-30",
        deliveredOn: "2025-07-08",
        satisfiedOn: null,
      },
    ],
  });
  expect(
    companiesHouseChargesPage.parse({ total_count: 18, items: [] }, 1),
  ).toBeNull();
  expect(companiesHousePscPage.parse(sections.reportedControl, 1)).toBeNull();
  expect(companiesHousePscPage.parse({ total_results: 0 }, 0)).toEqual({
    total: 0,
    items: [],
  });
});
