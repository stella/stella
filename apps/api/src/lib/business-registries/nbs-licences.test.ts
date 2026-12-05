import { Result } from "better-result";
import { expect, test } from "bun:test";

import type { RpoEntity } from "@stll/business-registries/rpo";
import { ZipArchive } from "@stll/docx-core/zip";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  BUSINESS_REGISTRY_DISPATCH,
  createRpoLookup,
  executeRegistryLookup,
  NO_REGISTRY_WEB_SEARCH,
} from "@/api/lib/business-registries/dispatch";
import {
  createNbsLicenceLookup,
  createNbsSnapshotDownloader,
  readNbsSnapshot,
} from "@/api/lib/business-registries/nbs-licences";

const TEST_ORGANIZATION_ID = toSafeId<"organization">("org_1");

const options = {
  permit: grantThirdPartyOutboundPermit(),
  observeRequest: () => undefined,
} as const;
const today = Date.parse("2026-12-02T09:00:00Z");
const ICO = "00686930";
// Invented eight-digit identifiers without valid check digits.
const SYNTHETIC_ICO = "87342019";
const UNLISTED_ICO = "87342018";

// Factual selection of the Tatra banka entry from the NBS 2026-12-01 edition.
const tatra = {
  id: ICO,
  country: "SK",
  licenses: [
    {
      scope: "banka, úverová inštitúcia",
      valid_from: "1990-10-01",
      licenses: [
        {
          scope: "poskytovanie investičných služieb",
          valid_from: "1990-10-01",
        },
        {
          scope: "voľné cezhraničné pôsobenie",
          country: "HR",
          valid_from: "2019-09-01",
        },
      ],
    },
    {
      scope: "navrhovateľ viazaných finančných agentov",
      licenses: [{ scope: "sektor prijímania vkladov" }],
    },
  ],
};

const syntheticInstitution = {
  id: SYNTHETIC_ICO,
  country: "SK",
  licenses: [
    {
      scope: "banka, úverová inštitúcia",
      valid_from: "2016-09-01",
      licenses: [],
    },
  ],
};

const archiveBytes = async (
  institutions: unknown[],
  updated = "2026-12-01",
) => {
  const zip = new ZipArchive();
  zip.set("subjekty-nbs-sk.json", JSON.stringify({ updated, institutions }));
  return new Uint8Array(await zip.generate()).buffer;
};

test("projects the NBS factual fields and coalesces one publisher download", async () => {
  const bytes = await archiveBytes([
    {
      ...tatra,
      name: "Tatra banka, a.s.",
      address: "Hodžovo námestie 3",
    },
    { ...syntheticInstitution, id: "" },
    { ...syntheticInstitution, id: null },
    { ...syntheticInstitution, id: "506700GE1G29325QX363" },
  ]);
  let downloads = 0;
  const lookup = createNbsLicenceLookup({
    now: () => today,
    download: async () => {
      downloads += 1;
      return await readNbsSnapshot(bytes);
    },
  });
  const [licensed, absent, notCovered] = await Promise.all([
    lookup(ICO, options),
    lookup(UNLISTED_ICO, options),
    lookup("Tatra banka", options),
  ]);
  expect(downloads).toBe(1);
  expect(licensed).toEqual({
    status: "ok",
    source: {
      name: "Národná banka Slovenska",
      attribution: "Zdroj: Národná banka Slovenska",
      originalFileUrl: "https://subjekty.nbs.sk/sk/api/json",
    },
    asOf: "2026-12-01",
    licences: [
      {
        type: "banka, úverová inštitúcia",
        validFrom: "1990-10-01",
        validTo: null,
        status: "active",
        activities: [
          {
            name: "poskytovanie investičných služieb",
            jurisdiction: null,
            validFrom: "1990-10-01",
            validTo: null,
            status: "active",
          },
          {
            name: "voľné cezhraničné pôsobenie",
            jurisdiction: "HR",
            validFrom: "2019-09-01",
            validTo: null,
            status: "active",
          },
        ],
      },
      {
        type: "navrhovateľ viazaných finančných agentov",
        validFrom: null,
        validTo: null,
        status: "not-stated",
        activities: [
          {
            name: "sektor prijímania vkladov",
            jurisdiction: null,
            validFrom: null,
            validTo: null,
            status: "not-stated",
          },
        ],
      },
    ],
  });
  expect(absent).toMatchObject({
    status: "not-registered",
    asOf: "2026-12-01",
  });
  expect(notCovered).toMatchObject({ status: "not-covered" });
  expect(await lookup(ICO, options)).toEqual(licensed);
  expect(downloads).toBe(1);
});

test("rejects ambiguous records, malformed archives, and stale snapshots", async () => {
  const duplicate = await archiveBytes([
    syntheticInstitution,
    syntheticInstitution,
  ]);
  const malformed = new TextEncoder().encode('{"kind":"not-a-zip"}').buffer;
  const stale = await archiveBytes([syntheticInstitution], "2026-11-24");

  for (const [bytes, reason] of [
    [duplicate, "invalid-snapshot"],
    [malformed, "invalid-snapshot"],
    [stale, "stale-snapshot"],
  ] as const) {
    const lookup = createNbsLicenceLookup({
      now: () => today,
      download: async () => await readNbsSnapshot(bytes),
    });
    expect(await lookup(SYNTHETIC_ICO, options)).toMatchObject({
      status: "unavailable",
      reason,
    });
  }
});

test("keeps a confirmed match and suppresses absence when a domestic identifier is malformed", async () => {
  const bytes = await archiveBytes([
    syntheticInstitution,
    { ...syntheticInstitution, id: "8734201" },
  ]);
  const lookup = createNbsLicenceLookup({
    now: () => today,
    download: async () => await readNbsSnapshot(bytes),
  });
  expect(await lookup(SYNTHETIC_ICO, options)).toMatchObject({ status: "ok" });
  expect(await lookup(UNLISTED_ICO, options)).toMatchObject({
    status: "unavailable",
    reason: "invalid-snapshot",
  });
});

test("backs off a failed source without turning it into absence", async () => {
  let now = today;
  let downloads = 0;
  const lookup = createNbsLicenceLookup({
    now: () => now,
    download: async () => {
      downloads += 1;
      return await Promise.resolve(Result.err("upstream-unavailable"));
    },
  });
  expect(await lookup(ICO, options)).toMatchObject({
    status: "unavailable",
    reason: "upstream-unavailable",
  });
  expect(await lookup(ICO, options)).toMatchObject({
    status: "unavailable",
    reason: "rate-limited",
  });
  expect(downloads).toBe(1);
  now += 60_000;
  expect(await lookup(ICO, options)).toMatchObject({
    status: "unavailable",
    reason: "upstream-unavailable",
  });
  expect(downloads).toBe(2);
});

test("only full RPO IČO results fetch NBS and preserve the company on a publisher refusal", async () => {
  const ico = SYNTHETIC_ICO;
  const bytes = await archiveBytes([syntheticInstitution]);
  const company: RpoEntity = {
    ico,
    name: "Lúčnovská úverová, a.s.",
    formerNames: [],
    legalForm: null,
    address: null,
    formerAddresses: [],
    establishedAt: null,
    terminatedAt: null,
    status: { type: "active" },
    legalStatuses: [],
    sourceRegister: null,
    statutoryBodies: [],
    stakeholders: [],
    authorizations: [],
    shareCapital: null,
    shareCapitalPaid: null,
    activities: [],
    mainActivity: null,
    predecessors: [],
    successors: [],
    registryUrl: "https://api.statistics.sk/rpo/v1/search",
  };
  let observed = 0;
  const observationFailure = new Error("Observation refused");
  const observationErrors: unknown[] = [];
  const observer = {
    onRequest: () => {
      observed += 1;
      if (observed === 2) {
        throw observationFailure;
      }
    },
    onError: (cause: unknown) => {
      observationErrors.push(cause);
    },
  };
  const lookup = (status: 200 | 403, allowed = true) => {
    const fetches: string[] = [];
    const download = createNbsSnapshotDownloader({
      reserve: async () => await Promise.resolve(Result.ok(allowed)),
      fetchStream: async ({ url, permit, redirect, signal, timeout }) => {
        expect(permit).toBe(options.permit);
        expect(redirect).toBe("error");
        expect(timeout).toEqual({ type: "headers", ms: 9000 });
        expect(signal).toBeInstanceOf(AbortSignal);
        fetches.push(String(url));
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(bytes));
            controller.close();
          },
        });
        return await Promise.resolve(
          Result.ok({
            ok: status === 200,
            status,
            body,
            headers: new Headers(),
          }),
        );
      },
    });
    const handler = {
      ...BUSINESS_REGISTRY_DISPATCH.rpo,
      lookup: createRpoLookup({
        lookupEntity: async () => await Promise.resolve(Result.ok(company)),
        lookupLicences: createNbsLicenceLookup({ download, now: () => today }),
      }),
    };
    const run = async (detail: "standard" | "full") =>
      await executeRegistryLookup({
        handler,
        query: ico,
        detail,
        organizationId: TEST_ORGANIZATION_ID,
        observer,
        permit: options.permit,
        loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      });
    return { run, fetches };
  };

  const available = lookup(200);
  const standard = await available.run("standard");
  expect(standard).toMatchObject({
    type: "lookup",
    hit: { id: ico, details: { entity: company } },
  });
  expect(standard).not.toHaveProperty("hit.details.nbsLicences");
  expect(available.fetches).toEqual([]);
  expect(observed).toBe(0);

  expect(await available.run("full")).toMatchObject({
    type: "lookup",
    hit: {
      id: ico,
      details: { entity: company, nbsLicences: { status: "ok" } },
    },
  });
  expect(available.fetches).toEqual(["https://subjekty.nbs.sk/sk/api/json"]);
  expect(observed).toBe(1);

  expect(await lookup(403).run("full")).toMatchObject({
    type: "lookup",
    hit: {
      id: ico,
      details: {
        entity: company,
        nbsLicences: { status: "unavailable", reason: "upstream-unavailable" },
      },
    },
  });
  expect(observed).toBe(2);

  const denied = lookup(200, false);
  expect(await denied.run("full")).toMatchObject({
    type: "lookup",
    hit: {
      id: ico,
      details: {
        entity: company,
        nbsLicences: { status: "unavailable", reason: "rate-limited" },
      },
    },
  });
  expect(denied.fetches).toEqual([]);
  expect(observed).toBe(2);
  expect(observationErrors).toEqual([observationFailure]);
});
