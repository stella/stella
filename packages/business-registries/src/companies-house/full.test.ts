import { expect, test } from "bun:test";

import excerpts from "./__fixtures__/full-public-excerpts.json" with { type: "json" };
import officers from "./__fixtures__/officers-tesco.json" with { type: "json" };
import {
  companiesHouseChargesPage,
  companiesHouseOfficersPage,
  companiesHousePscPage,
  companiesHousePscStatementsPage,
} from "./full.js";

test("keeps ceased reported control and statements as separate records", () => {
  const reported = companiesHousePscPage.parse(excerpts.reportedControl, 0);
  expect(reported?.items.map(({ name, ceasedOn }) => [name, ceasedOn])).toEqual(
    [
      ["National Grid Electricity System Operator Limited", "2024-10-01"],
      ["National Grid Electricity Transmission Plc", "2019-04-01"],
    ],
  );
  expect(
    companiesHousePscStatementsPage.parse(excerpts.pscStatements, 0),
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
  const result = companiesHouseOfficersPage.parse(officers, 0);
  expect(result?.items.map((item) => item.name)).toEqual(
    officers.items.map((item) => item.name),
  );
  const first = officers.items.at(0);
  if (!first) {
    throw new Error("Recorded officer fixture must contain an appointment");
  }
  expect(result?.items[0]).toEqual({
    name: first.name,
    role: first.officer_role,
    appointedOn: first.appointed_on ?? null,
    appointedBefore: null,
    resignedOn: null,
  });
});

test("reads charge status and rejects a page that cannot be complete", () => {
  expect(companiesHouseChargesPage.parse(excerpts.charges, 0)).toEqual({
    total: 18,
    items: [
      {
        chargeNumber: 18,
        chargeCode: "110316320018",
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
  expect(companiesHousePscPage.parse(excerpts.reportedControl, 1)).toBeNull();
  expect(companiesHousePscPage.parse({ total_results: 0 }, 0)).toEqual({
    total: 0,
    items: [],
  });
});
