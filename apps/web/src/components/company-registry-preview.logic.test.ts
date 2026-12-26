import { describe, expect, test } from "bun:test";

import type { BusinessRegistrySlug } from "@stll/api-contract/business-registries";

import {
  REGISTRY_ID_FIELDS,
  registryDetailLabel,
} from "./company-registry-labels";
import {
  emptyAresRegisters,
  parseRegistryCalendarDate,
  registryAddressOf,
  registryFacts,
} from "./company-registry-preview.logic";

describe("registry calendar dates", () => {
  test("keeps the same source day for date-only and timestamp representations", () => {
    for (const day of [
      "2023-10-27",
      "2024-02-29",
      "2024-03-31",
      "2024-10-27",
    ]) {
      const expected = parseRegistryCalendarDate(day);
      expect(expected).not.toBeNull();
      for (const suffix of [
        "T00:00:00",
        "T00:00:00.0000000",
        "T00:00:00Z",
        "T00:00:00+14:00",
        "T23:59:59-12:00",
      ]) {
        expect(parseRegistryCalendarDate(`${day}${suffix}`)).toEqual(expected);
      }
    }
  });

  test("rejects impossible dates and malformed timestamps", () => {
    for (const value of [
      "",
      "Sro 61675/N",
      "2023-02-29",
      "2023-02-29T00:00:00",
      "2023-10-27T24:00:00",
      "2023-10-27T00:99:00",
      "2023-10-27garbage",
    ]) {
      expect(parseRegistryCalendarDate(value)).toBeNull();
    }
  });
});

describe("registry facts", () => {
  const address = {
    street: "Example Street",
    houseNumber: "1",
    district: null,
    textAddress: "Example Street 1, Exampletown",
  };

  test("an address is one line, its filled parts beside it", () => {
    expect(registryAddressOf(address)).toEqual({
      line: "Example Street 1, Exampletown",
      parts: { street: "Example Street", houseNumber: "1" },
    });
  });

  test("an address without a line keeps its parts as the field", () => {
    expect(registryAddressOf({ ...address, textAddress: null })).toBeNull();
    expect(registryAddressOf("Example Street 1, Exampletown")).toBeNull();
    expect(registryAddressOf([address])).toBeNull();
  });

  test("the number and a blank field say nothing twice", () => {
    expect(
      registryFacts({
        entries: [
          ["ico", "99000008"],
          ["legalForm", "121"],
          ["address", address],
          ["shareCapital", null],
          ["activities", []],
        ],
        id: "99000008",
        idField: "ico",
        textAddress: address.textAddress,
      }),
    ).toEqual({
      facts: [
        ["legalForm", "121"],
        ["address", address],
      ],
      emptyKeys: ["activities"],
      address: null,
    });
  });

  test("another number with the same digits keeps its own name", () => {
    expect(
      registryFacts({
        entries: [
          ["cik", "99000008"],
          ["taxId", "99000008"],
        ],
        id: "99000008",
        idField: "cik",
        textAddress: null,
      }).facts,
    ).toEqual([["taxId", "99000008"]]);
  });

  test("the number the list leads with is called what its register calls it", () => {
    expect(
      (["gleif", "edgar", "vies"] satisfies BusinessRegistrySlug[]).map(
        (registry) =>
          registryDetailLabel({ registry, key: REGISTRY_ID_FIELDS[registry] }),
      ),
    ).toEqual(["LEI", "CIK", "VAT number"]);
  });

  test("the address stands alone only where no field states it", () => {
    const facts = (entries: [string, unknown][]) =>
      registryFacts({
        entries,
        id: "1",
        idField: "ico",
        textAddress: address.textAddress,
      }).address;
    expect(facts([["legalForm", "121"]])).toBe(address.textAddress);
    expect(facts([["address", address.textAddress]])).toBeNull();
    expect(facts([["headOffice", { address }]])).toBeNull();
  });
});

describe("registers that hold nothing", () => {
  const statutoryBodies: [] = [];

  test("a register that answered with nothing is named", () => {
    for (const rzp of [
      { status: "not_found" },
      { status: "complete", asOf: "2024-01-01", licences: [] },
    ] as const) {
      expect(
        emptyAresRegisters({
          rzp: rzp.status === "complete" ? { ...rzp, licences: [] } : rzp,
          statutoryBodies,
          vrEnrichmentStatus: "not_found",
        }),
      ).toEqual(["statutoryBodies", "rzp"]);
    }
  });

  test("a register that did not answer is never called empty", () => {
    for (const answer of [
      { status: "unavailable" },
      { status: "not_requested" },
    ] as const) {
      expect(
        emptyAresRegisters({
          rzp: answer,
          statutoryBodies,
          vrEnrichmentStatus: answer.status,
        }),
      ).toEqual([]);
    }
  });
});
