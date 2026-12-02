import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as v from "valibot";

import { parseEntity } from "@stll/business-registries/rpo";
import { ZipArchive } from "@stll/docx-core/zip";
import { Temporal } from "@stll/time";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  createSkTaxSnapshotCache,
  runSkTaxCheck,
} from "@/api/lib/business-registries/sk-tax-check";
import {
  parseSkTaxSnapshot,
  SK_TAX_EXPORTS,
  skTaxArrearsKey,
  type SkTaxExport,
  type SkTaxFact,
  skTaxVatKey,
} from "@/api/lib/business-registries/sk-tax-snapshot";
import { CHECK_COUNTERPARTY_PROJECTION } from "@/api/lib/chat/projections";

const ICO = "00686930";
const asOf = Temporal.Now.plainDateISO("Europe/Bratislava").toString();
const VAT_NUMBER = "SK0000000000";
const vatId = skTaxVatKey(VAT_NUMBER) ?? "";
const company = parseEntity({
  id: 1,
  identifiers: [{ value: ICO }],
  fullNames: [{ value: "Tatra banka, a.s." }],
  legalForms: [{ value: { code: "121", value: "Akciová spoločnosť" } }],
  addresses: [
    { street: "Hodžovo námestie", buildingNumber: "3", postalCodes: ["81106"] },
  ],
});
const args = {
  lookup: () => Promise.resolve(Result.ok(company)),
  observer: "unobserved",
  observeSnapshotRequest: () => {},
  permit: grantThirdPartyOutboundPermit(),
  subject: { type: "company-id", country: "SK", value: ICO },
  signal: undefined,
} as const;

const registered = {
  type: "vat",
  registrationType: "§4",
  registeredOn: "1993-01-01",
  payerSince: "1993-01-01",
} as const;

const checkVat = async (
  rows: ReadonlyMap<SkTaxExport, SkTaxFact>,
  missing?: SkTaxExport,
) =>
  await runSkTaxCheck({
    ...args,
    check: "sk-vat-status",
    snapshots: createSkTaxSnapshotCache((source) => {
      if (source === missing) {
        return Promise.resolve(Result.err("malformed-response"));
      }
      const fact = rows.get(source);
      return Promise.resolve(
        Result.ok({
          asOf,
          rows: new Map(fact ? [[ICO, fact]] : []),
          vatRegistrationKeys: new Map([[ICO, vatId]]),
        }),
      );
    }),
  });

test("SK VAT outcome preserves the registration type and projects a cancellation separately", async () => {
  const notice = {
    type: "vat-cancellation",
    publishedOn: "2026-07-07",
    groundsYear: "2026",
  } as const;
  const [year, month, day] = asOf.split("-");
  const zip = new ZipArchive();
  zip.set(
    SK_TAX_EXPORTS.vatCancellation.path,
    `<ZoznamPlatitelovDPHsDovodomNaZrusenieRegistracie>
    <DatumAktualizacieZoznamu>${day}${month}${year}</DatumAktualizacieZoznamu>
    <DS_DPHZ><ITEM><IC_DPH>${VAT_NUMBER}</IC_DPH><ROK_PORUSENIA>2026</ROK_PORUSENIA>
      <DAT_ZVEREJNENIA>07.07.2026</DAT_ZVEREJNENIA>
    </ITEM></DS_DPHZ>
    </ZoznamPlatitelovDPHsDovodomNaZrusenieRegistracie>`,
  );
  const cancellation = await parseSkTaxSnapshot(
    "vatCancellation",
    await zip.generate(),
    new AbortController().signal,
  );
  const result = await runSkTaxCheck({
    ...args,
    check: "sk-vat-status",
    snapshots: createSkTaxSnapshotCache((source) =>
      Promise.resolve(
        Result.ok(
          source === "vat"
            ? {
                asOf,
                rows: new Map([[ICO, registered]]),
                vatRegistrationKeys: new Map([[ICO, vatId]]),
              }
            : cancellation.unwrap(),
        ),
      ),
    ),
  });
  const value = result.unwrap();
  expect(value).toMatchObject({
    kind: "sk-vat-status",
    status: "found",
    record: null,
    skTaxRecord: registered,
    findings: [notice],
    sourceDataAsOf: asOf,
  });
  expect(v.parse(CHECK_COUNTERPARTY_PROJECTION, value)).toEqual(value);
});

test("SK VAT empty and failed cancellation datasets produce different statuses", async () => {
  const rows = new Map<SkTaxExport, SkTaxFact>([["vat", registered]]);
  expect((await checkVat(rows)).unwrap().status).toBe("clear");
  expect((await checkVat(rows, "vatCancellation")).unwrap()).toMatchObject({
    status: "unavailable",
    reason: "malformed-response",
  });
  expect((await checkVat(new Map())).unwrap().status).toBe("not-registered");
});

test("SK reliability preserves a published grade and rejects ambiguous rows", async () => {
  const grade = { type: "reliability", grade: "menej spoľahlivý" } as const;
  const read = async (fact: SkTaxFact | null) =>
    await runSkTaxCheck({
      ...args,
      check: "sk-tax-reliability",
      snapshots: createSkTaxSnapshotCache(() =>
        Promise.resolve(
          Result.ok({
            asOf,
            rows: new Map([[ICO, fact]]),
            vatRegistrationKeys: new Map(),
          }),
        ),
      ),
    });
  const result = (await read(grade)).unwrap();
  expect(result).toMatchObject({ status: "found", findings: [grade] });
  expect(v.parse(CHECK_COUNTERPARTY_PROJECTION, result)).toEqual(result);
  expect(
    (await read({ type: "reliability", grade: "nehodnotený" })).unwrap(),
  ).toMatchObject({
    status: "found",
    record: null,
    skTaxRecord: { grade: "nehodnotený" },
  });
  expect((await read(null)).unwrap()).toMatchObject({ status: "unavailable" });
});

test("SK tax checks reject a foreign company identifier before any source read", async () => {
  let queried = false;
  const result = await runSkTaxCheck({
    ...args,
    check: "sk-tax-arrears",
    subject: { ...args.subject, country: "CZ" },
    snapshots: createSkTaxSnapshotCache(() => {
      queried = true;
      return Promise.resolve(Result.err("source-error"));
    }),
  });
  expect(result.isErr()).toBe(true);
  expect(queried).toBe(false);
});

test("SK arrears requires the RPO company seat and projects only the published amount", async () => {
  const name = "Javorová energetika, a.s.";
  const street = "Topoľová 15";
  const postcode = "94901";
  const exactCompany = parseEntity({
    id: 2,
    identifiers: [{ value: "00000000" }],
    fullNames: [{ value: name }],
    legalForms: [{ value: { code: "121", value: "Akciová spoločnosť" } }],
    addresses: [
      { street: "Topoľová", buildingNumber: "15", postalCodes: [postcode] },
    ],
  });
  const match = skTaxArrearsKey({ name, street, postalCode: postcode }) ?? "";
  const result = await runSkTaxCheck({
    ...args,
    check: "sk-tax-arrears",
    subject: { ...args.subject, value: "00000000" },
    lookup: () => Promise.resolve(Result.ok(exactCompany)),
    snapshots: createSkTaxSnapshotCache(() =>
      Promise.resolve(
        Result.ok({
          asOf,
          rows: new Map([[match, { type: "arrears", amountEur: "925.20" }]]),
          vatRegistrationKeys: new Map(),
        }),
      ),
    ),
  });
  const value = result.unwrap();
  expect(value).toMatchObject({
    status: "found",
    findings: [{ type: "arrears", amountEur: "925.20" }],
  });
  expect(v.parse(CHECK_COUNTERPARTY_PROJECTION, value)).toEqual(value);
  expect(JSON.stringify(value)).not.toContain(street);
});

test("SK reliability does not retrieve grades for sole traders", async () => {
  let queried = false;
  const soleTrader =
    company === null
      ? null
      : {
          ...company,
          legalForm: { code: "101", label: "Živnostník" },
        };
  const result = await runSkTaxCheck({
    ...args,
    check: "sk-tax-reliability",
    lookup: () => Promise.resolve(Result.ok(soleTrader)),
    snapshots: createSkTaxSnapshotCache(() => {
      queried = true;
      return Promise.resolve(Result.err("source-error"));
    }),
  });
  const value = result.unwrap();
  expect(value).toMatchObject({ status: "not-covered" });
  expect(v.parse(CHECK_COUNTERPARTY_PROJECTION, value)).toEqual(value);
  expect(queried).toBe(false);
});

test.each([
  ["123", "Európska spoločnosť"],
  ["124", "Európske družstvo"],
  ["125", "Jednoduchá spoločnosť na akcie"],
  ["301", "Štátny podnik"],
])("SK reliability covers commercial legal form %s", async (code, value) => {
  const legalEntity = parseEntity({
    id: 1,
    identifiers: [{ value: ICO }],
    fullNames: [{ value: "Fiktívna spoločnosť" }],
    legalForms: [{ value: { code, value } }],
  });
  const result = await runSkTaxCheck({
    ...args,
    check: "sk-tax-reliability",
    lookup: () => Promise.resolve(Result.ok(legalEntity)),
    snapshots: createSkTaxSnapshotCache(() =>
      Promise.resolve(
        Result.ok({
          asOf,
          rows: new Map(),
          vatRegistrationKeys: new Map(),
        }),
      ),
    ),
  });
  expect(result.unwrap()).toMatchObject({
    status: "not-registered",
    sourceDataAsOf: asOf,
  });
});

const vatSnapshot = (source: SkTaxExport, edition: string) => ({
  asOf: edition,
  rows: new Map(source === "vat" ? [[ICO, registered]] : []),
  vatRegistrationKeys: new Map([[ICO, vatId]]),
});

test.each(["vat", "vatCancellation"] as const)(
  "a completed VAT edition pair refreshes only the older %s export",
  async (older) => {
    const yesterday = Temporal.PlainDate.from(asOf)
      .subtract({ days: 1 })
      .toString();
    let now = 0;
    let publisherAligned = false;
    const loads: SkTaxExport[] = [];
    const snapshots = createSkTaxSnapshotCache(
      (source) => {
        loads.push(source);
        const edition =
          source === older && !publisherAligned ? yesterday : asOf;
        return Promise.resolve(Result.ok(vatSnapshot(source, edition)));
      },
      () => now,
    );
    const check = () =>
      runSkTaxCheck({ ...args, check: "sk-vat-status", snapshots });

    expect((await check()).unwrap()).toMatchObject({
      status: "unavailable",
      detail: "vat-editions-differ",
    });
    publisherAligned = true;
    expect((await check()).unwrap().status).toBe("unavailable");
    expect(loads).toEqual(["vat", "vatCancellation"]);
    now = 60_001;
    expect((await check()).unwrap()).toMatchObject({
      status: "clear",
      sourceDataAsOf: asOf,
    });
    expect(loads).toEqual(["vat", "vatCancellation", older]);
  },
);

test("a late VAT invalidation preserves the replacement", async () => {
  let now = 0;
  let loads = 0;
  const snapshots = createSkTaxSnapshotCache(
    (source) => {
      loads += 1;
      return Promise.resolve(Result.ok(vatSnapshot(source, asOf)));
    },
    () => now,
  );
  const read = () =>
    snapshots.read("vat", args.permit, args.observeSnapshotRequest);
  const previous = (await read()).unwrap();
  snapshots.expire("vat", previous);
  now = 60_001;
  const replacement = (await read()).unwrap();
  expect(replacement).not.toBe(previous);
  snapshots.expire("vat", previous);
  expect((await read()).unwrap()).toBe(replacement);
  expect(loads).toBe(2);
});
