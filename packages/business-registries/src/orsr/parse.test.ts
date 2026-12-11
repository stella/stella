import { describe, expect, test } from "bun:test";

import {
  parseAddress,
  parseDocument,
  parseExtract,
  parseHistory,
  parseRelatedHit,
  parseSearchHit,
} from "./parse.js";
import type {
  OrsrRawAddress,
  OrsrRawDocument,
  OrsrRawExtractResponse,
  OrsrRawSearchHit,
  OrsrRawSearchResponse,
} from "./types.js";

const readFixture = async <T>(name: string): Promise<T> => {
  const url = new URL(`__fixtures__/${name}`, import.meta.url);
  // SAFETY: fixtures are recorded API responses with invented particulars.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return (await Bun.file(url).json()) as T;
};

describe("parseAddress", () => {
  test("composes a Slovak address with DDD DD postal-code formatting", () => {
    const raw: OrsrRawAddress = {
      streetName: "Tematínska",
      buildingNumber: "9",
      country: { item: { codelistItem: { itemName: "Slovenská republika" } } },
      municipality: { item: { codelistItem: { itemName: "Bratislava" } } },
      deliveryAddress: { postalCode: "85105" },
    };
    const parsed = parseAddress(raw);
    expect(parsed.street).toBe("Tematínska 9");
    expect(parsed.postalCode).toBe("851 05");
    expect(parsed.city).toBe("Bratislava");
    expect(parsed.country).toBe("Slovenská republika");
    expect(parsed.textAddress).toBe(
      "Tematínska 9, 851 05 Bratislava, Slovenská republika",
    );
  });

  test("keeps foreign postal codes untouched", () => {
    const raw: OrsrRawAddress = {
      streetName: "Wenceslas Square",
      buildingNumber: "1",
      country: { item: { codelistItem: { itemName: "Česká republika" } } },
      municipality: { item: { codelistItem: { itemName: "Praha" } } },
      deliveryAddress: { postalCode: "11000" },
    };
    expect(parseAddress(raw).postalCode).toBe("11000");
  });

  test("emits null fields when address atoms are absent", () => {
    expect(parseAddress({})).toEqual({
      street: null,
      postalCode: null,
      city: null,
      country: null,
      textAddress: null,
    });
  });

  test("joins property and building numbers with a slash", () => {
    // Slovak addresses sometimes carry both súpisné and orientačné
    // numbers; render them in the canonical `súpisné/orientačné` order.
    const parsed = parseAddress({
      streetName: "Trnavská cesta",
      buildingNumber: "72/B",
      propertyRegistrationNumber: "9999",
      deliveryAddress: { postalCode: "83104" },
      country: { item: { codelistItem: { itemName: "Slovenská republika" } } },
    });
    expect(parsed.street).toBe("Trnavská cesta 9999/72/B");
  });
});

describe("parseExtract (recorded s.r.o.)", () => {
  test("maps the recorded s.r.o. payload to the domain shape", async () => {
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    const company = parseExtract(raw);
    expect(company).not.toBeNull();
    if (!company) {
      return;
    }
    expect(company.ico).toBe("98327381");
    expect(company.name).toBe("Tavira Systems, spol. s r.o.");
    expect(company.legalForm).toBe("Spoločnosť s ručením obmedzeným");
    expect(company.address?.street).toBe("Kopčianska 92");
    expect(company.address?.postalCode).toBe("851 01");
    expect(company.address?.city).toBe("Bratislava");
    expect(company.courtFile).toEqual({
      court: "B",
      courtName: "Mestský súd Bratislava III",
      section: "Sro",
      insertNumber: "29841",
    });
    expect(company.status).toEqual({ type: "active" });
    expect(company.terminatedAt).toBeNull();
    expect(company.establishedAt).toBe("1991-09-17T00:00:00");
    // Slovak number formatting uses U+00A0 (non-breaking space) as
    // the thousands separator — match it exactly so the test catches
    // regressions to a regular space.
    expect(company.shareCapital).toBe("116 000 EUR");
    expect(company.shareCapitalPaid).toBe("116 000 EUR");
    expect(company.actingClause).toContain("V mene spoločnosti");
    expect(company.registryUrl).toBe(
      "https://sluzby.orsr.sk/Subjekt?oddiel=Sro&vlozka=29841&sud=B",
    );
  });

  test("preserves an omitted court name as null", async () => {
    const { courtName: _courtName, ...raw } =
      await readFixture<OrsrRawExtractResponse>("extract-sro.json");

    expect(parseExtract(raw)?.courtFile?.courtName).toBeNull();
  });

  test("collects statutory body members with mapped position", async () => {
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    const company = parseExtract(raw);
    expect(company?.statutoryBodies.length).toBe(1);
    const board = company?.statutoryBodies.at(0);
    expect(board?.organName).toBe("Štatutárny orgán");
    const names = board?.members.map((member) => member.name) ?? [];
    expect(names).toContain("Ing. Pavol Vrabec");
    expect(names).toContain("Ing. Michal Turček");
    expect(names).toContain("Ing. Radovan Kollár");
    const richard = board?.members.find(
      (member) => member.name === "Ing. Radovan Kollár",
    );
    expect(richard?.position).toBe("Konatelia");
  });

  test("maps Spoločník and Predchodca stakeholders with shares", async () => {
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    const company = parseExtract(raw);
    const partners = company?.stakeholders.filter(
      (item) => item.organName === "Spoločníci",
    );
    expect(partners?.length).toBeGreaterThan(0);
    const peter = partners?.find((item) => item.name === "Ing. Pavol Vrabec");
    expect(peter?.position).toBe("Spoločník");
    expect(peter?.share).toContain("Výška vkladu");
    expect(peter?.share).toContain("EUR");

    const predecessors = company?.stakeholders.filter(
      (item) => item.organName === "Právny predchodca",
    );
    expect(predecessors?.length).toBeGreaterThan(0);
    expect(predecessors?.[0]?.identifier).toMatch(/^\d+$/u);
  });

  test("matches shareholder deposits against normalized stakeholder names", async () => {
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    const peterDeposit = raw.legalPerson?.corporateBody?.deposits?.find(
      (deposit) =>
        deposit.stakeholder?.some(
          (stakeholder) => stakeholder.value === "Ing. Pavol Vrabec",
        ) ?? false,
    );
    const stakeholder = peterDeposit?.stakeholder?.at(0);
    if (!stakeholder) {
      throw new Error("Expected Pavol Vrabec deposit in ORSR fixture");
    }
    stakeholder.value = ' "Ing. Pavol   Vrabec" ';

    const company = parseExtract(raw);
    const peter = company?.stakeholders.find(
      (item) => item.name === "Ing. Pavol Vrabec",
    );
    expect(peter?.share).toContain("Výška vkladu");
    expect(peter?.share).toContain("25 520 EUR");
  });

  test("filters out non-current stakeholders", async () => {
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    // Flip every stakeholder's `current` flag off and confirm none surface.
    for (const member of raw.legalPerson?.corporateBody?.stakeholder ?? []) {
      member.current = false;
    }
    const company = parseExtract(raw);
    expect(company?.stakeholders).toEqual([]);
  });
});

describe("parseExtract live-entity temporal fallback", () => {
  // A live entity whose temporal rows carry no `current: true` flag must
  // resolve name, legal form / address / equity, and acting clause from
  // the SAME array end. The upstream orders each array newest-first, so
  // every picker must fall back to index 0. Appending an older (stale)
  // row at the end and clearing every `current` flag proves all pickers
  // read the newest (index-0) record rather than the trailing one.
  test("all pickers fall back to the newest (index 0) record", async () => {
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    const body = raw.legalPerson?.corporateBody;
    if (!body) {
      throw new Error("Expected corporate body in ORSR fixture");
    }

    const currentName = body.corporateBodyFullName?.at(0)?.value;
    const currentClause = body.authorizationToExecute?.at(0)?.value;
    const currentLegalFormName =
      body.legalForm?.at(0)?.item?.codelistItem?.itemName;
    expect(currentName).toBeTruthy();
    expect(currentClause).toBeTruthy();
    expect(currentLegalFormName).toBeTruthy();

    // Keep the newest record at index 0, drop every `current` flag in
    // place, then append an older row at the end so only the array-end
    // convention decides which row each picker returns.
    for (const row of body.corporateBodyFullName ?? []) {
      row.current = false;
    }
    for (const row of body.authorizationToExecute ?? []) {
      row.current = false;
    }
    for (const row of body.legalForm ?? []) {
      row.current = false;
    }
    body.corporateBodyFullName?.push({
      value: "STALE NAME s.r.o.",
      current: false,
    });
    body.authorizationToExecute?.push({
      value: "Stale acting clause",
      current: false,
    });
    body.legalForm?.push({
      item: { codelistItem: { itemName: "Stale legal form" } },
      current: false,
    });

    const company = parseExtract(raw);
    expect(company).not.toBeNull();
    // Name (pickPrimaryName), legal form (pickActiveRecord), and acting
    // clause (pickActingClause) all read index 0, not the trailing row.
    expect(company?.name).toBe(currentName);
    expect(company?.legalForm).toBe(currentLegalFormName);
    expect(company?.actingClause).toBe(currentClause);
  });
});

describe("parseExtract status branches", () => {
  test("surfaces termination as terminated status", async () => {
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    if (raw.legalPerson?.corporateBody) {
      raw.legalPerson.corporateBody.termination = "2020-01-15T00:00:00";
    }
    const company = parseExtract(raw);
    expect(company?.status).toEqual({
      type: "terminated",
      terminatedAt: "2020-01-15T00:00:00",
    });
    expect(company?.terminatedAt).toBe("2020-01-15T00:00:00");
  });

  test("ignores the 0001 sentinel termination date", async () => {
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    if (raw.legalPerson?.corporateBody) {
      raw.legalPerson.corporateBody.termination = "0001-01-01T00:00:00";
    }
    expect(parseExtract(raw)?.status).toEqual({ type: "active" });
  });

  test("preserves the last filed roster for terminated entities", async () => {
    // When a company is dissolved, the upstream stops marking
    // statutory-body / stakeholder rows as `current`. The parser
    // should still surface the last filed roster — i.e. members who
    // were in office at the point of dissolution (no
    // `functionTerminationDate` or a 0001 sentinel) — and NOT every
    // historical row ever recorded.
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    if (raw.legalPerson?.corporateBody) {
      raw.legalPerson.corporateBody.termination = "2020-01-15T00:00:00";
      for (const member of raw.legalPerson.corporateBody.statutoryBody ?? []) {
        member.current = false;
      }
      for (const member of raw.legalPerson.corporateBody.stakeholder ?? []) {
        member.current = false;
      }
    }
    const company = parseExtract(raw);
    expect(company?.statutoryBodies.length).toBeGreaterThan(0);
    expect(company?.statutoryBodies[0]?.members.length).toBeGreaterThan(0);
    expect(company?.stakeholders.length).toBeGreaterThan(0);
  });

  test("preserves the statutory body type on terminated entities", async () => {
    // The `statutoryBodyType` is a temporal record too. When the
    // company terminates, every `current` flag flips false; reading
    // the type via `pickCurrent` alone produces null, and downstream
    // emits `position: null` on every preserved officer instead of
    // the last filed body type (e.g. "konatelia").
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    if (raw.legalPerson?.corporateBody) {
      raw.legalPerson.corporateBody.termination = "2020-01-15T00:00:00";
      for (const member of raw.legalPerson.corporateBody.statutoryBody ?? []) {
        member.current = false;
      }
      for (const entry of raw.legalPerson.corporateBody.statutoryBodyType ??
        []) {
        entry.current = false;
      }
    }
    const company = parseExtract(raw);
    const positions =
      company?.statutoryBodies[0]?.members.map((member) => member.position) ??
      [];
    expect(positions.length).toBeGreaterThan(0);
    expect(positions.every((position) => position !== null)).toBe(true);
  });

  test("excludes terminated-roster rows whose temporal effectiveTo has elapsed", async () => {
    // ORSR roster rows carry their validity window in `effectiveTo`
    // independently of `functionTerminationDate`. A shareholder /
    // supervisory-board member whose row was superseded leaves
    // `functionTerminationDate` empty but populates `effectiveTo`.
    // Without checking it, the terminated fallback surfaces every
    // historical row as part of the final roster.
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    if (raw.legalPerson?.corporateBody) {
      raw.legalPerson.corporateBody.termination = "2020-01-15T00:00:00";
      for (const member of raw.legalPerson.corporateBody.stakeholder ?? []) {
        member.current = false;
        member.functionTerminationDate = null;
        member.effectiveTo = "2018-06-01T00:00:00";
      }
    }
    const company = parseExtract(raw);
    // Every stakeholder row has a real effectiveTo → all excluded.
    expect(company?.stakeholders).toEqual([]);
  });

  test("excludes former officers/shareholders who left before dissolution", async () => {
    // A row with an explicit `functionTerminationDate` represents
    // someone who resigned / divested while the company was still
    // live. They must NOT appear in the final roster.
    const raw = await readFixture<OrsrRawExtractResponse>("extract-sro.json");
    if (raw.legalPerson?.corporateBody) {
      raw.legalPerson.corporateBody.termination = "2020-01-15T00:00:00";
      const body = raw.legalPerson.corporateBody;
      for (const [index, member] of (body.statutoryBody ?? []).entries()) {
        member.current = false;
        // Mark every OTHER statutory-body row as having departed
        // before the company terminated.
        if (index % 2 === 0) {
          member.functionTerminationDate = "2018-06-01T00:00:00";
        }
      }
      for (const member of body.stakeholder ?? []) {
        member.current = false;
        member.functionTerminationDate = "2018-06-01T00:00:00";
      }
    }
    const company = parseExtract(raw);
    // Half the statutory-body rows had explicit termination dates;
    // expect the roster to be roughly half size — but always at least
    // one row, since at least one fixture entry has no termination
    // date.
    expect(company?.statutoryBodies[0]?.members.length ?? 0).toBeGreaterThan(0);
    // Every stakeholder had a termination date → excluded.
    expect(company?.stakeholders).toEqual([]);
  });
});

describe("parseSearchHit", () => {
  test("composes a search hit from the registry's two address lines", () => {
    const hit: OrsrRawSearchHit = {
      id: 5994,
      registrationNumber: "98004310",
      corporateBodyFullName: "Dunajská logistika, s.r.o.",
      physicalAddressLine1: "Tematínska 9",
      physicalAddressLine2: "851 05 Bratislava",
    };
    expect(parseSearchHit(hit)).toEqual({
      ico: "98004310",
      name: "Dunajská logistika, s.r.o.",
      address: "Tematínska 9, 851 05 Bratislava",
    });
  });

  test("returns null address when both lines are empty", () => {
    const hit: OrsrRawSearchHit = {
      id: 1,
      registrationNumber: "12345678",
      corporateBodyFullName: "X",
      physicalAddressLine1: "",
      physicalAddressLine2: "",
    };
    expect(parseSearchHit(hit).address).toBeNull();
  });
});

describe("parseHistory", () => {
  test("keeps only records the register closed, newest first", async () => {
    const full = await readFixture<OrsrRawExtractResponse>(
      "extract-full-sro.json",
    );
    const history = parseHistory(full);

    expect(history.length).toBeGreaterThan(0);
    for (const entry of history) {
      expect(entry.validTo).not.toBeNull();
      expect(entry.validTo?.startsWith("0001-")).toBe(false);
    }
    const ends = history.map(({ validTo }) => validTo ?? "");
    expect(ends).toEqual(ends.toSorted().toReversed());
  });

  test("reads former seats, capital, officers, and legal-status events", async () => {
    const history = parseHistory(
      await readFixture<OrsrRawExtractResponse>("extract-full-sro.json"),
    );

    expect(history).toContainEqual({
      kind: "address",
      value: "Svätoplukova 11, 821 08 Bratislava",
      validFrom: "1991-09-17T00:00:00",
      validTo: "1999-02-06T00:00:00",
    });
    // Pre-euro capital keeps the register's currency; the Slovak thousands
    // separator is a no-break space.
    expect(history).toContainEqual(
      expect.objectContaining({
        kind: "share-capital",
        value: "125 000 Sk",
      }),
    );
    expect(history).toContainEqual(
      expect.objectContaining({
        kind: "legal-status",
        value: "Spoločnosť vznikla v dôsledku zlúčenia",
      }),
    );
    expect(history).toContainEqual(
      expect.objectContaining({
        kind: "statutory-body-member",
        name: "Rastislav Hudák",
        role: "konatelia",
      }),
    );
  });

  test("history and the current extract never report the same record", async () => {
    const full = await readFixture<OrsrRawExtractResponse>(
      "extract-full-sro.json",
    );
    const current = parseExtract(full);
    const formerNames = parseHistory(full)
      .filter((entry) => entry.kind === "name")
      .map((entry) => ("value" in entry ? entry.value : ""));

    expect(current?.name).toBe("Tavira Systems, spol. s r.o.");
    expect(formerNames).not.toContain(current?.name);
  });
});

describe("parseDocument", () => {
  test("parses every filed document of the collection of deeds", async () => {
    const raw = await readFixture<OrsrRawDocument[]>("documents-sro.json");
    const documents = raw.map(parseDocument);

    expect(documents.length).toBe(raw.length);
    expect(documents).not.toContain(null);
    expect(documents.at(0)).toEqual({
      serialNumber: 185,
      name: "Konsolidovaná výročná správa za rok 2024",
      typeCode: 5,
      deliveredOn: "2025-06-20T00:00:00",
      pageCount: 0,
      medium: "electronic",
    });
  });

  test("a document the register does not flag as electronic is on paper", () => {
    expect(
      parseDocument({ serialNumber: 1, name: "Zakladateľská listina" }),
    ).toMatchObject({ medium: "paper", typeCode: null, deliveredOn: null });
    expect(parseDocument({ name: "no serial number" })).toBeNull();
  });
});

describe("parseRelatedHit", () => {
  test("reads a row shaped like the register's search rows", async () => {
    const { data } = await readFixture<OrsrRawSearchResponse>(
      "search-by-ico-joint-stock.json",
    );
    const row = data?.at(0);
    if (!row) {
      throw new Error("joint-stock search fixture must hold a row");
    }

    expect(
      parseRelatedHit({ ...row, relatedPersonName: " Libor  Ševčík " }),
    ).toEqual({
      name: "ZÁHORSKÉ MONTÁŽNE ZÁVODY, a.s.",
      ico: "98548247",
      address: expect.any(String),
      connectedThrough: "Libor Ševčík",
      fileReference: { court: "B", section: "Sa", insertNumber: "4127" },
    });
  });
});
