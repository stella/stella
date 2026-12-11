import { describe, expect, test } from "bun:test";

import { parseAddress, parseEntity, parseStatus } from "./parse.js";
import type { KrsLookupResponse, KrsRawAdres } from "./types.js";

const readFixture = async (name: string): Promise<KrsLookupResponse> => {
  const value: unknown = await Bun.file(
    new URL(`__fixtures__/${name}`, import.meta.url),
  ).json();
  // SAFETY: fixtures are recorded KRS API responses, with each entity
  // rewritten to invented particulars, committed alongside the tests;
  // runtime validation here would only catch drift between an upstream
  // payload and the committed JSON, which is precisely what the
  // assertions below check anyway.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return value as KrsLookupResponse;
};

describe("parseAddress", () => {
  test("composes a Polish street address from atoms", () => {
    const address = parseAddress({
      ulica: "GROCHOWSKA",
      nrDomu: "207",
      miejscowosc: "WARSZAWA",
      kodPocztowy: "04-357",
      poczta: "WARSZAWA",
      kraj: "POLSKA",
    });
    expect(address.street).toBe("GROCHOWSKA 207");
    expect(address.postalCode).toBe("04-357");
    expect(address.city).toBe("WARSZAWA");
    expect(address.country).toBe("POLSKA");
    expect(address.textAddress).toBe("GROCHOWSKA 207, 04-357 WARSZAWA, POLSKA");
  });

  test("renders nrDomu / nrLokalu with a slash separator", () => {
    // Polish addresses commonly carry both a building number and an
    // apartment / suite number; the registry stores them separately
    // and we render `12 / 5` so the formatted output matches the
    // citizen-facing convention.
    const address = parseAddress({
      ulica: "MARSZAŁKOWSKA",
      nrDomu: "12",
      nrLokalu: "5",
      miejscowosc: "WARSZAWA",
      kodPocztowy: "00-001",
      kraj: "POLSKA",
    });
    expect(address.street).toBe("MARSZAŁKOWSKA 12 / 5");
  });

  test("falls back to the house segment when no street is set", () => {
    // Small municipalities sometimes file an address without
    // `ulica`; the parser must surface what it has rather than
    // emitting a null street line for an otherwise-complete record.
    const address = parseAddress({
      nrDomu: "10",
      miejscowosc: "MAŁA WIEŚ",
      kodPocztowy: "12-345",
      kraj: "POLSKA",
    });
    expect(address.street).toBe("10");
    expect(address.textAddress).toBe("10, 12-345 MAŁA WIEŚ, POLSKA");
  });

  test("returns nulls when no address fields are populated", () => {
    const empty: KrsRawAdres = {};
    expect(parseAddress(empty)).toEqual({
      street: null,
      postalCode: null,
      city: null,
      country: null,
      textAddress: null,
    });
  });
});

describe("parseStatus", () => {
  test("maps an entity with no lifecycle entries to `active`", () => {
    expect(
      parseStatus(undefined, "BAŁTYCKA GRUPA MEBLOWA SPÓŁKA AKCYJNA"),
    ).toEqual({
      type: "active",
    });
    expect(parseStatus({}, "BAŁTYCKA GRUPA MEBLOWA SPÓŁKA AKCYJNA")).toEqual({
      type: "active",
    });
  });

  test("maps `postepowanieUpadlosciowe` entries to `bankruptcy`", () => {
    expect(
      parseStatus(
        { postepowanieUpadlosciowe: [{ data: "01.01.2026" }] },
        "POMORSKA ŻEGLUGA SPÓŁKA AKCYJNA W UPADŁOŚCI",
      ),
    ).toEqual({ type: "bankruptcy" });
  });

  test("maps an explicit liquidation proceeding to `liquidating`", () => {
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [
              {
                otwarciePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  { rodzajPostepowania: "POSTĘPOWANIE LIKWIDACYJNE" },
              },
            ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "liquidating" });
  });

  test("maps an orderly-liquidation proceeding to `liquidating`", () => {
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [
              {
                otwarciePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  { rodzajPostepowania: "UPORZĄDKOWANA LIKWIDACJA" },
              },
            ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "liquidating" });
  });

  test("maps a restructuring proceeding to `restructuring`, NOT `liquidating`", () => {
    // The combined dzial6 array conflates restructuring with
    // liquidation. Collapsing every entry to `liquidating` would
    // misstate live restructurings as dissolutions — the bot caught
    // this against the committed bank-in-bankruptcy fixture, which carries
    // `rodzajPostepowania: "PRZYMUSOWA RESTRUKTURYZACJA"`.
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [
              {
                otwarciePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  { rodzajPostepowania: "PRZYMUSOWA RESTRUKTURYZACJA" },
              },
            ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "restructuring" });
  });

  test("maps a repair (naprawcze) proceeding to `restructuring`", () => {
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [
              {
                otwarciePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  { rodzajPostepowania: "POSTĘPOWANIE NAPRAWCZE" },
              },
            ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "restructuring" });
  });

  test("ANY liquidation entry wins when proceedings are mixed", () => {
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [
              {
                otwarciePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  { rodzajPostepowania: "PRZYMUSOWA RESTRUKTURYZACJA" },
              },
              {
                otwarciePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  { rodzajPostepowania: "POSTĘPOWANIE LIKWIDACYJNE" },
              },
            ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "liquidating" });
  });

  test("ignores closed combined proceedings before setting status", () => {
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [
              {
                zakonczeniePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  { rodzajPostepowania: "POSTĘPOWANIE LIKWIDACYJNE" },
              },
            ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "active" });
  });

  test("treats empty combined close placeholders as still open", () => {
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [
              {
                otwarciePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  { rodzajPostepowania: "PRZYMUSOWA RESTRUKTURYZACJA" },
                zakonczeniePostepowaniaRestrukturyzacyjnegoNaprawczegoPrzymusowejRestrukturyzacjiUporzadkowanejLikwidacji:
                  {},
              },
            ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "restructuring" });
  });

  test("ignores closed bankruptcy proceedings before setting status", () => {
    expect(
      parseStatus(
        {
          postepowanieUpadlosciowe: [
            { opisZakonczeniaProcesuUpadlosci: { data: "01.02.2024" } },
          ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "active" });
  });

  test("treats empty bankruptcy close placeholders as still open", () => {
    expect(
      parseStatus(
        {
          postepowanieUpadlosciowe: [{ opisZakonczeniaProcesuUpadlosci: {} }],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "bankruptcy" });
  });

  test("an unlabelled proceeding defaults to `restructuring`", () => {
    // Safer default than `liquidating` — KRS omits the kind on older
    // records but we should not assert dissolution without evidence.
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [{}],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "restructuring" });
  });

  test("name suffix wins when proceedings are unlabelled", () => {
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [{}],
        },
        "POMORSKA ŻEGLUGA SPÓŁKA AKCYJNA W LIKWIDACJI",
      ),
    ).toEqual({ type: "liquidating" });
    expect(
      parseStatus(
        {
          postepowanieRestrukturyzacyjneNaprawczePrzymusowaRestrukturyzacjaUporzadkowanaLikwidacja:
            [{}],
        },
        "POMORSKA ŻEGLUGA SPÓŁKA AKCYJNA W UPADŁOŚCI",
      ),
    ).toEqual({ type: "bankruptcy" });
  });

  test("ignores malformed bankruptcy entries rather than flagging bankruptcy", () => {
    // Null / non-record elements in `postepowanieUpadlosciowe` are
    // structural garbage and must NOT be read as open proceedings.
    expect(
      parseStatus(
        { postepowanieUpadlosciowe: [null, "not-a-record", 42] },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "active" });
  });

  test("a well-formed open proceeding still flags despite malformed siblings", () => {
    // Malformed neighbours are skipped, but a genuine open bankruptcy
    // entry alongside them still surfaces as `bankruptcy`.
    expect(
      parseStatus(
        { postepowanieUpadlosciowe: [null, { data: "01.01.2026" }] },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "bankruptcy" });
  });

  test("a malformed entry beside a closed proceeding stays `active`", () => {
    // The only well-formed entry is a closed proceeding; the malformed
    // sibling must not tip the result to bankruptcy.
    expect(
      parseStatus(
        {
          postepowanieUpadlosciowe: [
            null,
            { opisZakonczeniaProcesuUpadlosci: { data: "01.02.2024" } },
          ],
        },
        "POMORSKA ŻEGLUGA SP. Z O.O.",
      ),
    ).toEqual({ type: "active" });
  });

  test("maps `wykreslenia` to `dissolved` even when other arrays are present", () => {
    expect(
      parseStatus(
        {
          wykreslenia: [{ data: "01.01.2026" }],
          postepowanieUpadlosciowe: [{ data: "01.01.2025" }],
        },
        "POMORSKA ŻEGLUGA",
      ),
    ).toEqual({ type: "dissolved" });
  });

  test("falls back to the name suffix when dzial6 is empty", () => {
    // KRS appends `W UPADŁOŚCI` / `W LIKWIDACJI` to the registered
    // name during proceedings. The suffix is part of the official
    // name, not a derived field, so it remains a valid secondary
    // signal when dzial6 has not caught up.
    expect(
      parseStatus(
        undefined,
        "NADWIŚLAŃSKI BANK KREDYTOWY SPÓŁKA AKCYJNA W UPADŁOŚCI",
      ),
    ).toEqual({ type: "bankruptcy" });
    expect(
      parseStatus(undefined, "POMORSKA ŻEGLUGA SPÓŁKA AKCYJNA W LIKWIDACJI"),
    ).toEqual({
      type: "liquidating",
    });
  });

  test("name suffix matches case-insensitively", () => {
    expect(
      parseStatus(undefined, "Pomorska Żegluga Spółka Akcyjna w upadłości"),
    ).toEqual({
      type: "bankruptcy",
    });
  });
});

describe("parseEntity (fixture-driven)", () => {
  test("parses the joint-stock company fixture", async () => {
    const body = await readFixture("lookup-joint-stock-company.json");
    const entity = parseEntity(body, "0001947279");

    expect(entity.krsNumber).toBe("0001947279");
    expect(entity.register).toBe("RejP");
    expect(entity.name).toBe("WIŚLAŃSKIE STUDIO GIER SPÓŁKA AKCYJNA");
    expect(entity.legalForm).toBe("SPÓŁKA AKCYJNA");
    expect(entity.identifiers.nip).toBe("4000725283");
    expect(entity.identifiers.regon).toBe("309860249");
    // Share capital surfaced verbatim from
    // dzial1.kapital.wysokoscKapitaluZakladowego (Polish comma decimal).
    expect(entity.shareCapital).toEqual({
      amount: "48250000,00",
      currency: "PLN",
    });
    expect(entity.address?.street).toBe("GROCHOWSKA 207");
    expect(entity.address?.postalCode).toBe("04-357");
    expect(entity.address?.city).toBe("WARSZAWA");
    expect(entity.address?.country).toBe("POLSKA");
    expect(entity.registeredSeat?.voivodeship).toBe("MAZOWIECKIE");
    expect(entity.registeredSeat?.locality).toBe("WARSZAWA");
    expect(entity.email).toBe("RELACJE.INWESTORSKIE@WISLANSKIESTUDIOGIER.PL");
    expect(entity.website).toBe("WWW.WISLANSKIESTUDIOGIER.PL");
    expect(entity.status).toEqual({ type: "active" });
    expect(entity.registeredAt).toBe("17.04.2001");
    expect(entity.registryUrl).toContain("rejestr=P");
    expect(entity.registryUrl).toContain("/OdpisAktualny/0001947279");
  });

  test("parses the church charity (RejS) fixture", async () => {
    const body = await readFixture("lookup-church-charity.json");
    const entity = parseEntity(body, "0001946313");

    expect(entity.register).toBe("RejS");
    expect(entity.name).toContain("DZIEŁO POMOCY");
    expect(entity.registryUrl).toContain("rejestr=S");
    expect(entity.status).toEqual({ type: "active" });
  });

  test("parses the bank-in-bankruptcy fixture", async () => {
    const body = await readFixture("lookup-bank-in-bankruptcy.json");
    const entity = parseEntity(body, "0001946291");
    expect(entity.name).toContain("W UPADŁOŚCI");
    expect(entity.status).toEqual({ type: "bankruptcy" });
  });

  test("tolerates a missing dzial1 entirely", () => {
    // Defensive: every nested field is optional in the typings. A
    // malformed-but-200 response must not produce a 500.
    const minimal: KrsLookupResponse = { odpis: { naglowekA: {} } };
    const entity = parseEntity(minimal, "0001946283");
    expect(entity.krsNumber).toBe("0001946283");
    expect(entity.name).toBe("0001946283");
    expect(entity.legalForm).toBeNull();
    expect(entity.identifiers).toEqual({ nip: null, regon: null });
    expect(entity.shareCapital).toBeNull();
    expect(entity.address).toBeNull();
    expect(entity.registeredSeat).toBeNull();
    // Defaults to RejP because the discriminator is absent.
    expect(entity.register).toBe("RejP");
  });

  test("builds the registry URL with the short rejestr code", () => {
    const minimal: KrsLookupResponse = {
      odpis: { naglowekA: { rejestr: "RejS" } },
    };
    const entity = parseEntity(minimal, "0001946313");
    expect(entity.registryUrl).toBe(
      "https://api-krs.ms.gov.pl/api/krs/OdpisAktualny/0001946313?rejestr=S&format=json",
    );
  });
});
