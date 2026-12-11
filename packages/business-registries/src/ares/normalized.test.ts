import { describe, expect, test } from "bun:test";

import { toNormalizedEntity, toNormalizedSearchResult } from "./normalized.js";
import type { AresCompany } from "./types.js";

const company: AresCompany = {
  ico: "99000008",
  name: "Hřebenář a.s.",
  legalForm: "121",
  address: {
    street: "Example Street",
    houseNumber: "1",
    orientationNumber: "2",
    orientationLetter: "A",
    municipalityPart: "District",
    municipality: "Prague",
    postalCode: "11000",
    district: "Prague",
    country: "Česká republika",
    textAddress: "Example Street 1/2A, Prague",
  },
  dateEstablished: "2010-01-04",
  dateDissolved: null,
  dateRegistered: "2010-01-04",
  czNace: [],
  registryUrl: "https://ares.gov.cz/ekonomicke-subjekty?ico=99000008",
  source: "res",
  status: "AKTIVNI",
  courtFile: { court: "Městský soud v Praze", section: "B", insert: "1001" },
  shareCapital: "10 000 000 Kc",
  statutoryBodies: [
    {
      organName: "Představenstvo",
      members: [
        {
          name: "Alex Example",
          role: "člen",
          address: null,
          since: "2024-01-01",
        },
      ],
    },
  ],
  actingClause: "Two members act jointly.",
  rzp: { status: "not_requested" },
  vrEnrichmentStatus: "complete",
};

describe("ARES normalized projection", () => {
  test.each([
    ["112", "Společnost s ručením omezeným"],
    ["121", "Akciová společnost"],
    ["964", "Historická právnická osoba – církevní fond"],
    ["999", null],
    ["__proto__", null],
    ["constructor", null],
  ])(
    "preserves legal form code %s with its official name when known",
    (code, label) => {
      expect(
        toNormalizedEntity({ ...company, legalForm: code }, { vrLoaded: true })
          .legalForm,
      ).toEqual({ availability: "available", value: { code, label } });
    },
  );

  test("preserves rich registry fields and declares unsupported fields", () => {
    const entity = toNormalizedEntity(company, { vrLoaded: true });
    expect(entity.registryId.scheme).toBe("CZ-ICO");
    expect(String(entity.registryId.value)).toBe("99000008");
    expect(entity.registryRecord).toMatchObject({
      availability: "available",
      value: { reference: "B 1001 Městský soud v Praze" },
    });
    expect(entity.keyPeople).toMatchObject({
      availability: "available",
      value: [{ people: [{ name: "Alex Example" }] }],
    });
    expect(entity.shareCapital).toMatchObject({
      availability: "available",
      value: { text: "10 000 000 Kc" },
    });
    expect(entity.nameWithoutLegalForm).toEqual({
      availability: "not-supported",
    });
    expect(entity.shareCapitalPaid).toEqual({
      availability: "not-supported",
    });
  });

  test("does not confuse skipped enrichment with absent registry data", () => {
    const entity = toNormalizedEntity(
      { ...company, vrEnrichmentStatus: "not_requested" },
      { vrLoaded: false },
    );
    expect(entity.keyPeople).toEqual({ availability: "not-loaded" });
    expect(entity.registryRecord).toEqual({ availability: "not-loaded" });
    expect(entity.actingClause).toEqual({ availability: "not-loaded" });
  });

  test("does not turn unavailable VR enrichment into known-empty fields", () => {
    const entity = toNormalizedEntity(
      {
        ...company,
        courtFile: null,
        statutoryBodies: [],
        shareCapital: null,
        actingClause: null,
        vrEnrichmentStatus: "unavailable",
      },
      { vrLoaded: true },
    );

    expect(entity.registryRecord).toEqual({ availability: "not-loaded" });
    expect(entity.keyPeople).toEqual({ availability: "not-loaded" });
    expect(entity.shareCapital).toEqual({ availability: "not-loaded" });
    expect(entity.actingClause).toEqual({ availability: "not-loaded" });
  });

  test("treats a completed not-found VR lookup as known-empty", () => {
    const entity = toNormalizedEntity(
      {
        ...company,
        courtFile: null,
        statutoryBodies: [],
        shareCapital: null,
        actingClause: null,
        vrEnrichmentStatus: "not_found",
      },
      { vrLoaded: true },
    );

    expect(entity.registryRecord).toEqual({
      availability: "available",
      value: null,
    });
    expect(entity.keyPeople).toEqual({
      availability: "available",
      value: [],
    });
    expect(entity.shareCapital).toEqual({
      availability: "available",
      value: null,
    });
    expect(entity.actingClause).toEqual({
      availability: "available",
      value: null,
    });
  });

  test("makes sparse search-result coverage explicit", () => {
    const result = toNormalizedSearchResult({
      ico: company.ico,
      name: company.name,
      address: company.address?.textAddress ?? null,
    });
    expect(result).toMatchObject({
      address: {
        availability: "available",
        value: company.address?.textAddress,
      },
      legalForm: { availability: "not-supported" },
      registryUrl: { availability: "not-supported" },
      status: { availability: "not-supported" },
    });
  });
});
