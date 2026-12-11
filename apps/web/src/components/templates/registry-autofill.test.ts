import { describe, expect, test } from "bun:test";

import { parseEntity } from "@stll/business-registries/rpo";

import {
  buildAutofillUpdates,
  extractRegistryFields,
  groupSupportsRegistryAutofill,
  type RegistryHit,
} from "@/components/templates/registry-autofill";

// Shaped after a KRS OdpisAktualny lookup.
const krsHit = {
  registry: "krs",
  id: "0001946283",
  name: "BAŁTYCKA GRUPA MEBLOWA SPÓŁKA AKCYJNA",
  legalForm: "SPÓŁKA AKCYJNA",
  address: {
    line1: "KAWĘCZYŃSKA 36",
    line2: null,
    postalCode: "03-772",
    city: "WARSZAWA",
    region: null,
    country: "POLSKA",
    textAddress: "KAWĘCZYŃSKA 36, 03-772 WARSZAWA, POLSKA",
  },
  registryUrl:
    "https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/0001946283?rejestr=P&format=json",
  details: {
    registry: "krs",
    entity: {
      krsNumber: "0001946283",
      register: "RejP",
      name: "BAŁTYCKA GRUPA MEBLOWA SPÓŁKA AKCYJNA",
      legalForm: "SPÓŁKA AKCYJNA",
      identifiers: { nip: "7824165930", regon: "30251847600000" },
      shareCapital: { amount: "12400000,00", currency: "PLN" },
      address: {
        street: "KAWĘCZYŃSKA 36",
        postalCode: "03-772",
        city: "WARSZAWA",
        country: "POLSKA",
        textAddress: "KAWĘCZYŃSKA 36, 03-772 WARSZAWA, POLSKA",
      },
      registeredSeat: {
        country: "POLSKA",
        voivodeship: "MAZOWIECKIE",
        county: null,
        commune: null,
        locality: "WARSZAWA",
      },
      email: null,
      website: null,
      status: { type: "active" },
      registeredAt: "14.09.2011",
      lastEntryAt: null,
      registryUrl:
        "https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/0001946283?rejestr=P&format=json",
    },
  },
} satisfies RegistryHit;

describe("extractRegistryFields", () => {
  test("maps a KRS hit onto canonical attributes incl. share capital", () => {
    expect(extractRegistryFields(krsHit)).toEqual({
      name: "BAŁTYCKA GRUPA MEBLOWA SPÓŁKA AKCYJNA",
      legalForm: "SPÓŁKA AKCYJNA",
      registrationId: "0001946283",
      address: "KAWĘCZYŃSKA 36, 03-772 WARSZAWA, POLSKA",
      taxId: "7824165930",
      statId: "30251847600000",
      shareCapital: "12400000,00 PLN",
    });
  });

  test("fills Slovak share capital from RPO", () => {
    const entity = parseEntity({
      id: 4_218_906,
      identifiers: [{ value: "98004310" }],
      fullNames: [{ value: "Dunajská logistika, s.r.o." }],
      equities: [{ value: 25_000, currency: { code: "EUR" } }],
    });
    if (entity === null) {
      throw new Error("Expected the RPO company fixture to parse");
    }
    const hit = {
      registry: "rpo",
      id: entity.ico,
      name: entity.name,
      legalForm: null,
      address: null,
      registryUrl: entity.registryUrl,
      details: { registry: "rpo", entity },
    } satisfies RegistryHit;
    expect(buildAutofillUpdates([{ path: "company.capital" }], hit)).toEqual([
      { path: "company.capital", value: "25000 EUR" },
    ]);
  });

  test("omits share capital when the register filed none", () => {
    const noCapital = {
      ...krsHit,
      details: {
        registry: "krs",
        entity: { ...krsHit.details.entity, shareCapital: null },
      },
    } satisfies RegistryHit;
    expect(extractRegistryFields(noCapital).shareCapital).toBeUndefined();
  });
});

describe("buildAutofillUpdates", () => {
  test("fills only the fields whose path suffix maps to a known attribute", () => {
    const groupFields = [
      { path: "tenant.name" },
      { path: "tenant.legal_form" },
      { path: "tenant.krs" },
      { path: "tenant.nip" },
      { path: "tenant.regon" },
      { path: "tenant.address" },
      { path: "tenant.share_capital" },
      { path: "tenant.signing_date" }, // unmapped — left untouched
    ];

    expect(buildAutofillUpdates(groupFields, krsHit)).toEqual([
      { path: "tenant.name", value: "BAŁTYCKA GRUPA MEBLOWA SPÓŁKA AKCYJNA" },
      { path: "tenant.legal_form", value: "SPÓŁKA AKCYJNA" },
      { path: "tenant.krs", value: "0001946283" },
      { path: "tenant.nip", value: "7824165930" },
      { path: "tenant.regon", value: "30251847600000" },
      {
        path: "tenant.address",
        value: "KAWĘCZYŃSKA 36, 03-772 WARSZAWA, POLSKA",
      },
      { path: "tenant.share_capital", value: "12400000,00 PLN" },
    ]);
  });
});

describe("groupSupportsRegistryAutofill", () => {
  test("true when any field is registry-mappable", () => {
    expect(
      groupSupportsRegistryAutofill([
        { path: "tenant.nip" },
        { path: "tenant.signing_date" },
      ]),
    ).toBe(true);
  });

  test("false when no field maps", () => {
    expect(
      groupSupportsRegistryAutofill([
        { path: "lease.start_date" },
        { path: "lease.rent_amount" },
      ]),
    ).toBe(false);
  });
});
