import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  lookupByIco,
  RZP_REQUEST_RESERVATION,
  searchByName,
} from "./client.js";
import { AresAPIError } from "./errors.js";
import { getAresLegalFormName } from "./legal-forms.js";
import { toNormalizedEntity } from "./normalized.js";
import {
  ARES_SOURCES,
  type AresSource,
  aresSourceStateKey,
  getAresSourceName,
} from "./sources.js";
import { validateIco } from "./validation.js";

// Synthetic, checksum-valid IČOs from an unassigned range.
const SYNTHETIC_ICOS = Array.from({ length: 400 }, (_, index) =>
  String(99_000_000 + index),
)
  .filter(validateIco)
  .slice(0, ARES_SOURCES.length + 8);

type FakeSubject = {
  ico: string;
  name: string;
  /** Registers that hold the subject; `primary` is the one ARES names. */
  sources: readonly AresSource[];
  primary: string;
  legalFormRos: string;
};

const BASE = "https://ares.gov.cz/ekonomicke-subjekty-v-be/rest";

const requestUrl = (input: URL | RequestInfo): string => {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
};

const notFound = (): Response =>
  Response.json(
    {
      kod: "NENALEZENO",
      subKod: "VYSTUP_SUBJEKT_NENALEZEN",
      popis: "Záznam nenalezen",
    },
    { status: 404 },
  );

const subjectRecord = (subject: FakeSubject) => ({
  ico: subject.ico,
  icoId: subject.ico,
  obchodniJmeno: subject.name,
  sidlo: { textovaAdresa: "Bez sídla", standardizaceAdresy: false },
  datumVzniku: "2019-05-01",
  datumAktualizace: "2026-01-15",
  czNace2008: [],
  czNace: [],
  seznamRegistraci: Object.fromEntries(
    ARES_SOURCES.map((source) => [
      aresSourceStateKey(source),
      subject.sources.includes(source) ? "AKTIVNI" : "NEEXISTUJICI",
    ]),
  ),
  primarniZdroj: subject.primary,
  dalsiUdaje: [
    {
      obchodniJmeno: [{ obchodniJmeno: subject.name, primarniZaznam: true }],
      pravniFormaRos: subject.legalFormRos,
      datovyZdroj: subject.primary,
    },
  ],
});

/**
 * An ARES double with one consistent view of its subjects: the name search
 * and the basic subject record list every subject, while the RES and VR
 * endpoints only answer for subjects those registers hold. `subjectRecordFor`
 * replaces the basic subject record answer, for faults and odd shapes.
 */
const serveAres = (
  subjects: readonly FakeSubject[],
  subjectRecordFor?: (subject: FakeSubject) => Response,
) => {
  const requested: string[] = [];
  const originalFetch = globalThis.fetch;
  const stub = async (
    input: URL | RequestInfo,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = requestUrl(input);
    requested.push(url);
    if (url === `${BASE}/ekonomicke-subjekty/vyhledat`) {
      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : null;
      const name =
        typeof body === "object" &&
        body !== null &&
        "obchodniJmeno" in body &&
        typeof body.obchodniJmeno === "string"
          ? body.obchodniJmeno
          : "";
      const matches = subjects.filter((subject) => subject.name.includes(name));
      return await Promise.resolve(
        Response.json({
          pocetCelkem: matches.length,
          ekonomickeSubjekty: matches.map(subjectRecord),
        }),
      );
    }
    const match = /\/(ekonomicke-subjekty(?:-res|-vr)?)\/(\d{8})$/u.exec(url);
    const subject = subjects.find((entry) => entry.ico === match?.[2]);
    const endpoint = match?.[1];
    if (endpoint === undefined || !subject) {
      return notFound();
    }
    switch (endpoint) {
      case "ekonomicke-subjekty":
        return (
          subjectRecordFor?.(subject) ?? Response.json(subjectRecord(subject))
        );
      case "ekonomicke-subjekty-res":
        return subject.sources.includes("res")
          ? Response.json({
              icoId: subject.ico,
              zaznamy: [
                {
                  ico: subject.ico,
                  obchodniJmeno: subject.name,
                  pravniForma: "112",
                  primarniZaznam: true,
                },
              ],
            })
          : notFound();
      case "ekonomicke-subjekty-vr":
        return subject.sources.includes("vr")
          ? Response.json({
              icoId: subject.ico,
              stavSubjektu: "AKTIVNI",
              zaznamy: [
                {
                  primarniZaznam: true,
                  obchodniJmeno: [{ hodnota: subject.name }],
                },
              ],
            })
          : notFound();
      default:
        return notFound();
    }
  };
  globalThis.fetch = Object.assign(stub, {
    preconnect: originalFetch.preconnect,
  });
  return {
    requested,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
  };
};

const icoAt = (index: number): string => {
  const ico = SYNTHETIC_ICOS[index];
  if (ico === undefined) {
    throw new Error(`No synthetic IČO at ${String(index)}`);
  }
  return ico;
};

describe("every subject the ARES search lists resolves on lookup", () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  test.each(ARES_SOURCES.map((source, index) => [source, index] as const))(
    "a subject held only in %s",
    async (source, index) => {
      const subject: FakeSubject = {
        ico: icoAt(index),
        name: `Zkušební subjekt ${source}`,
        sources: [source],
        primary: source,
        legalFormRos: "961",
      };
      const ares = serveAres([subject]);
      restore = ares.restore;

      const hits = await searchByName(subject.name, { observer: "unobserved" });
      expect(hits.map((hit) => hit.ico)).toEqual([subject.ico]);

      const company = await lookupByIco(subject.ico, {
        observer: "unobserved",
      });
      expect(company).not.toBeNull();
      expect(company?.ico).toBe(subject.ico);
      expect(company?.name).toBe(subject.name);
      expect(company?.source).toBe(source);
      // RES-held subjects keep the RES record and its legal form; every
      // other subject carries the code its own register states.
      expect(company?.legalForm).toBe(source === "res" ? "112" : "961");
      expect(company?.status).toBe(source === "res" ? null : "AKTIVNI");
      expect(company?.vrEnrichmentStatus).toBe(
        source === "vr" ? "complete" : "not_found",
      );
    },
  );

  test("a trust is resolved with its legal form name and source register", async () => {
    const subject: FakeSubject = {
      ico: icoAt(ARES_SOURCES.length),
      name: "Zkušební rodinný svěřenský fond",
      sources: ["ros"],
      primary: "ros",
      legalFormRos: "961",
    };
    const ares = serveAres([subject]);
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, { observer: "unobserved" });

    expect(company).toMatchObject({
      ico: subject.ico,
      name: subject.name,
      legalForm: "961",
      source: "ros",
      status: "AKTIVNI",
      dateEstablished: "2019-05-01",
      dateRegistered: null,
      courtFile: null,
      statutoryBodies: [],
    });
    expect(getAresLegalFormName("961")).toBe("Svěřenský fond");
    expect(getAresSourceName("ros")).toBe("Registr osob");
    expect(ares.requested.filter((url) => url.endsWith(subject.ico))).toEqual(
      expect.arrayContaining([
        `${BASE}/ekonomicke-subjekty-res/${subject.ico}`,
        `${BASE}/ekonomicke-subjekty/${subject.ico}`,
      ]),
    );
  });

  test("a subject outside RES still gets the requested trade register read", async () => {
    const subject: FakeSubject = {
      ico: icoAt(ARES_SOURCES.length + 5),
      name: "Zkušební svěřenský fond s živností",
      sources: ["ros"],
      primary: "ros",
      legalFormRos: "961",
    };
    const ares = serveAres([subject]);
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, {
      observer: "unobserved",
      rzp: {
        reserveRequest: async () =>
          await Promise.resolve(RZP_REQUEST_RESERVATION.RESERVED),
      },
    });

    expect(company?.source).toBe("ros");
    expect(company?.rzp).toEqual({ status: "not_found" });
    expect(ares.requested).toContain(
      `${BASE}/ekonomicke-subjekty-rzp/${subject.ico}`,
    );
  });

  test("a RES-held subject does not read the basic subject record", async () => {
    const subject: FakeSubject = {
      ico: icoAt(ARES_SOURCES.length + 1),
      name: "Zkušební společnost s.r.o.",
      sources: ["ros", "res", "vr"],
      primary: "ros",
      legalFormRos: "112",
    };
    const ares = serveAres([subject]);
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, { observer: "unobserved" });

    expect(company?.source).toBe("res");
    expect(ares.requested).not.toContain(
      `${BASE}/ekonomicke-subjekty/${subject.ico}`,
    );
  });

  test("an unknown primary source is not attributed to a register", async () => {
    const subject: FakeSubject = {
      ico: icoAt(ARES_SOURCES.length + 2),
      name: "Zkušební subjekt neznámého zdroje",
      sources: [],
      primary: "budouci-zdroj",
      legalFormRos: "961",
    };
    const ares = serveAres([subject]);
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, { observer: "unobserved" });

    expect(company).toMatchObject({
      ico: subject.ico,
      source: null,
      status: null,
      legalForm: "961",
    });
  });

  test("an IČO no register holds stays a miss within three requests", async () => {
    const ares = serveAres([]);
    restore = ares.restore;
    const ico = icoAt(ARES_SOURCES.length + 3);

    expect(await lookupByIco(ico, { observer: "unobserved" })).toBeNull();
    // RES and VR are read together; the subject record only after a RES miss.
    expect(ares.requested.toSorted()).toEqual(
      [
        `${BASE}/ekonomicke-subjekty-res/${ico}`,
        `${BASE}/ekonomicke-subjekty-vr/${ico}`,
        `${BASE}/ekonomicke-subjekty/${ico}`,
      ].toSorted(),
    );
    expect(ares.requested.at(-1)).toBe(`${BASE}/ekonomicke-subjekty/${ico}`);
  });

  const outsideRes = (offset: number): FakeSubject => ({
    ico: icoAt(ARES_SOURCES.length + offset),
    name: "Zkušební svěřenský fond",
    sources: ["ros"],
    primary: "ros",
    legalFormRos: "961",
  });

  test("a failing subject record read after a RES miss is a typed error", async () => {
    const subject = outsideRes(6);
    const ares = serveAres([subject], () =>
      Response.json(
        { kod: "CHYBA", popis: "Služba nedostupná" },
        { status: 503 },
      ),
    );
    restore = ares.restore;

    const error = await rejectionOf(
      lookupByIco(subject.ico, { observer: "unobserved" }),
    );

    expect(error).toBeInstanceOf(AresAPIError);
    expect(error).toMatchObject({ httpStatus: 503 });
  });

  test("a malformed subject record after a RES miss is a typed error", async () => {
    const subject = outsideRes(7);
    const ares = serveAres([subject], () =>
      Response.json({ ico: subject.ico, obchodniJmeno: 42 }),
    );
    restore = ares.restore;

    const error = await rejectionOf(
      lookupByIco(subject.ico, { observer: "unobserved" }),
    );

    expect(error).toBeInstanceOf(AresAPIError);
    expect(error).toMatchObject({
      message: "ARES returned an unexpected response shape",
    });
  });

  test("a subject record that names only icoId resolves", async () => {
    const subject = outsideRes(4);
    // JSON drops the undefined `ico`, leaving only `icoId`.
    const ares = serveAres([subject], () =>
      Response.json({ ...subjectRecord(subject), ico: undefined }),
    );
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, { observer: "unobserved" });

    expect(company).toMatchObject({ ico: subject.ico, source: "ros" });
  });

  test("a subject record with a null ico resolves through icoId", async () => {
    const subject = outsideRes(4);
    const ares = serveAres([subject], () =>
      Response.json({ ...subjectRecord(subject), ico: null }),
    );
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, { observer: "unobserved" });

    expect(company).toMatchObject({ ico: subject.ico, source: "ros" });
  });

  test("a dissolved subject outside RES keeps its dissolution date", async () => {
    const subject = outsideRes(3);
    const ares = serveAres([subject], () =>
      Response.json({ ...subjectRecord(subject), datumZaniku: "2025-06-30" }),
    );
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, { observer: "unobserved" });

    expect(company?.dateDissolved).toBe("2025-06-30");
    expect(
      company === null
        ? null
        : toNormalizedEntity(company, { vrLoaded: false }).removalDate,
    ).toEqual({ availability: "available", value: "2025-06-30" });
  });

  test("a RES record leaves the dissolution date unsupported", async () => {
    const subject: FakeSubject = {
      ico: icoAt(ARES_SOURCES.length + 1),
      name: "Zkušební společnost s.r.o.",
      sources: ["ros", "res"],
      primary: "ros",
      legalFormRos: "112",
    };
    const ares = serveAres([subject]);
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, { observer: "unobserved" });

    expect(company?.dateDissolved).toBeNull();
    expect(
      company === null
        ? null
        : toNormalizedEntity(company, { vrLoaded: false }).removalDate,
    ).toEqual({ availability: "not-supported" });
  });

  test("a subject record for a different IČO is not attributed to the request", async () => {
    const subject = outsideRes(5);
    const other = icoAt(ARES_SOURCES.length + 6);
    const ares = serveAres([subject], () =>
      Response.json({ ...subjectRecord(subject), ico: other, icoId: other }),
    );
    restore = ares.restore;

    expect(
      await lookupByIco(subject.ico, { observer: "unobserved" }),
    ).toBeNull();
  });

  test("ARES legal-form codes outside the ČSÚ list keep their names", () => {
    expect(getAresLegalFormName("0")).toBe("Zatím neurčeno");
    expect(getAresLegalFormName("962")).toBe("Zahraniční svěřenský fond");
  });

  test("an empty legal form does not hide the ROS code", async () => {
    const subject = outsideRes(7);
    const ares = serveAres([subject], () =>
      Response.json({
        ...subjectRecord(subject),
        dalsiUdaje: [
          { pravniForma: "", pravniFormaRos: "962", datovyZdroj: "ros" },
        ],
      }),
    );
    restore = ares.restore;

    const company = await lookupByIco(subject.ico, { observer: "unobserved" });

    expect(company?.legalForm).toBe("962");
  });

  test(
    "search hit implies lookup hit for any combination of source registers",
    async () => {
      await assertProperty(
        "search hit implies lookup hit for any combination of source registers",
        fc.asyncProperty(
          fc.uniqueArray(fc.constantFrom(...ARES_SOURCES), { maxLength: 6 }),
          fc.constantFrom(...ARES_SOURCES),
          async (sources, primary) => {
            const subject: FakeSubject = {
              ico: icoAt(ARES_SOURCES.length + 4),
              name: "Zkušební subjekt kombinace",
              sources,
              primary,
              legalFormRos: "961",
            };
            const ares = serveAres([subject]);
            try {
              const hits = await searchByName(subject.name, {
                observer: "unobserved",
              });
              for (const hit of hits) {
                const company = await lookupByIco(hit.ico, {
                  observer: "unobserved",
                });
                expect(company?.ico).toBe(hit.ico);
                expect(company?.source).toBe(
                  sources.includes("res") ? "res" : primary,
                );
              }
              expect(hits).toHaveLength(1);
            } finally {
              ares.restore();
            }
          },
        ),
        { numRuns: 40, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );
});
