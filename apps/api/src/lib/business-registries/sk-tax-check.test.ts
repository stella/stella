import { Result } from "better-result";
import { expect, test } from "bun:test";
import * as v from "valibot";

import { parseEntity } from "@stll/business-registries/rpo";
import { ZipArchive } from "@stll/docx-core/zip";
import { Temporal } from "@stll/time";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  createSkCompanyIdentities,
  createSkTaxSnapshotCache,
  RPO_SLOT_ATTEMPTS,
  runSkTaxCheck,
  SK_TAX_CHECK_KINDS,
  waitForRpoSlot,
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

const ICO = "00374954";
const asOf = Temporal.Now.plainDateISO("Europe/Bratislava").toString();
const VAT_NUMBER = "SK0000000000";
const vatId = skTaxVatKey(VAT_NUMBER) ?? "";
const company = parseEntity({
  id: 1,
  identifiers: [{ value: ICO }],
  fullNames: [{ value: "Hronská úverová banka, a.s." }],
  legalForms: [{ value: { code: "121", value: "Akciová spoločnosť" } }],
  addresses: [
    { street: "Hlavná", buildingNumber: "41", postalCodes: ["04001"] },
  ],
});
const args = {
  lookup: async () => Result.ok(company),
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
    snapshots: createSkTaxSnapshotCache(async (source) => {
      if (source === missing) {
        return Result.err("malformed-response");
      }
      const fact = rows.get(source);
      return Result.ok({
        asOf,
        rows: new Map(fact ? [[ICO, fact]] : []),
        vatRegistrationKeys: new Map([[ICO, vatId]]),
      });
    }),
  });

test("SK VAT outcome preserves the registration type and projects a cancellation separately", async () => {
  const notice = {
    type: "vat-cancellation",
    publishedOn: "2026-07-07",
    groundsYear: "2026",
  } as const;
  const publicationDate =
    asOf.slice(8, 10) + asOf.slice(5, 7) + asOf.slice(0, 4);
  const zip = new ZipArchive();
  zip.set(
    SK_TAX_EXPORTS.vatCancellation.path,
    `<ZoznamPlatitelovDPHsDovodomNaZrusenieRegistracie>
    <DatumAktualizacieZoznamu>${publicationDate}</DatumAktualizacieZoznamu>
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
    snapshots: createSkTaxSnapshotCache(async (source) =>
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
      snapshots: createSkTaxSnapshotCache(async () =>
        Result.ok({
          asOf,
          rows: new Map([[ICO, fact]]),
          vatRegistrationKeys: new Map(),
        }),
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
    snapshots: createSkTaxSnapshotCache(async () => {
      queried = true;
      return Result.err("source-error");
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
    lookup: async () => Result.ok(exactCompany),
    snapshots: createSkTaxSnapshotCache(async () =>
      Result.ok({
        asOf,
        rows: new Map([[match, { type: "arrears", amountEur: "925.20" }]]),
        vatRegistrationKeys: new Map(),
      }),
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
    lookup: async () => Result.ok(soleTrader),
    snapshots: createSkTaxSnapshotCache(async () => {
      queried = true;
      return Result.err("source-error");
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
    lookup: async () => Result.ok(legalEntity),
    snapshots: createSkTaxSnapshotCache(async () =>
      Result.ok({
        asOf,
        rows: new Map(),
        vatRegistrationKeys: new Map(),
      }),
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
      async (source) => {
        loads.push(source);
        const edition =
          source === older && !publisherAligned ? yesterday : asOf;
        return Result.ok(vatSnapshot(source, edition));
      },
      () => now,
    );
    const check = async () =>
      await runSkTaxCheck({ ...args, check: "sk-vat-status", snapshots });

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
    async (source) => {
      loads += 1;
      return Result.ok(vatSnapshot(source, asOf));
    },
    () => now,
  );
  const read = async () =>
    await snapshots.read("vat", args.permit, args.observeSnapshotRequest);
  const previous = (await read()).unwrap();
  snapshots.expire("vat", previous);
  now = 60_001;
  const replacement = (await read()).unwrap();
  expect(replacement).not.toBe(previous);
  snapshots.expire("vat", previous);
  expect((await read()).unwrap()).toBe(replacement);
  expect(loads).toBe(2);
});

const everyExport = () =>
  createSkTaxSnapshotCache(async (source) =>
    Result.ok({
      asOf,
      rows: new Map<string, SkTaxFact>(
        source === "vat" ? [[ICO, registered]] : [],
      ),
      vatRegistrationKeys: new Map([[ICO, vatId]]),
    }),
  );

const openGate = () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { gate, release };
};

const identityOptions = {
  observer: "unobserved",
  signal: new AbortController().signal,
} as const;

test("SK checks for one company share one identity read", async () => {
  let reads = 0;
  let asked = 0;
  const { gate, release } = openGate();
  const loading = Promise.withResolvers<"started">();
  const allAsked = Promise.withResolvers<"asked">();
  const identities = createSkCompanyIdentities(async () => {
    reads += 1;
    loading.resolve("started");
    await gate;
    return Result.ok(company);
  });
  const lookup: typeof identities = async (ico, options) => {
    asked += 1;
    if (asked === SK_TAX_CHECK_KINDS.length) {
      allAsked.resolve("asked");
    }
    return await identities(ico, options);
  };
  const snapshots = everyExport();
  const checks = SK_TAX_CHECK_KINDS.map(
    async (check) => await runSkTaxCheck({ ...args, check, lookup, snapshots }),
  );
  await Promise.all([loading.promise, allAsked.promise]);
  expect(asked).toBe(SK_TAX_CHECK_KINDS.length);
  expect(reads).toBe(1);
  release();
  const results = (await Promise.all(checks)).map((result) => result.unwrap());

  expect(reads).toBe(1);
  expect(results.map((result) => [result.kind, result.status])).toEqual([
    ["sk-vat-status", "clear"],
    ["sk-tax-reliability", "not-registered"],
    ["sk-tax-arrears", "not-registered"],
  ]);

  // A later check for the same company in the window reuses the identity.
  await runSkTaxCheck({ ...args, check: "sk-tax-arrears", lookup, snapshots });
  expect(reads).toBe(1);
});

test("a cancelled SK check leaves the shared identity read to the others", async () => {
  let reads = 0;
  const { gate, release } = openGate();
  const loading = Promise.withResolvers<"started">();
  const identities = createSkCompanyIdentities(async () => {
    reads += 1;
    loading.resolve("started");
    await gate;
    return Result.ok(company);
  });
  const snapshots = everyExport();
  const cancelled = new AbortController();
  const first = runSkTaxCheck({
    ...args,
    check: "sk-tax-reliability",
    lookup: identities,
    snapshots,
    signal: cancelled.signal,
  });
  const second = runSkTaxCheck({
    ...args,
    check: "sk-vat-status",
    lookup: identities,
    snapshots,
  });
  await loading.promise;
  cancelled.abort();
  release();

  expect((await first).isErr()).toBe(true);
  expect((await second).unwrap()).toMatchObject({ status: "clear" });
  expect(reads).toBe(1);
});

test("an SK identity read past its deadline reports a timeout and is read again", async () => {
  const deadline = Promise.withResolvers<() => void>();
  let reads = 0;
  const identities = createSkCompanyIdentities(
    async (_ico, { signal }) => {
      reads += 1;
      if (reads === 1) {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return Result.ok(company);
    },
    {
      scheduleTimeout: (callback) => {
        deadline.resolve(callback);
        return () => {};
      },
    },
  );
  const first = identities(ICO, identityOptions);
  (await deadline.promise)();
  const timedOut = await first;
  expect(timedOut.isErr() && timedOut.error).toBe("timeout");

  const second = await identities(ICO, identityOptions);
  expect(second.isOk()).toBe(true);
  expect(reads).toBe(2);
});

test("a failed SK identity read is reported once and read again by the next check", async () => {
  const answers = [Result.err("source-error" as const), Result.ok(company)];
  let reads = 0;
  const identities = createSkCompanyIdentities(async () => {
    reads += 1;
    return answers.shift() ?? Result.err("source-error" as const);
  });
  const snapshots = everyExport();
  const first = await runSkTaxCheck({
    ...args,
    check: "sk-tax-reliability",
    lookup: identities,
    snapshots,
  });
  expect(first.unwrap()).toMatchObject({
    status: "unavailable",
    reason: "source-error",
    detail: "company-identity-unavailable",
  });
  const second = await runSkTaxCheck({
    ...args,
    check: "sk-tax-reliability",
    lookup: identities,
    snapshots,
  });
  expect(second.unwrap()).toMatchObject({ status: "not-registered" });
  expect(reads).toBe(2);
});

test("an SK identity expires after its window", async () => {
  let clock = 0;
  let reads = 0;
  const identities = createSkCompanyIdentities(
    async () => {
      reads += 1;
      return Result.ok(company);
    },
    { now: () => clock },
  );
  await identities(ICO, identityOptions);
  clock += 9 * 60 * 1000;
  await identities(ICO, identityOptions);
  expect(reads).toBe(1);
  clock += 2 * 60 * 1000;
  await identities(ICO, identityOptions);
  expect(reads).toBe(2);
});

test("the RPO slot is retried with jitter for a bounded number of attempts", async () => {
  const replies = [Result.ok(false), Result.ok(false), Result.ok(true)];
  const waits: number[] = [];
  const acquired = await waitForRpoSlot(
    async () => replies.shift() ?? Result.ok(false),
    new AbortController().signal,
    async (milliseconds) => {
      waits.push(milliseconds);
    },
    () => 125,
  );
  expect(acquired.isOk()).toBe(true);
  expect(waits).toEqual([1125, 1125]);

  // A slot that stays busy is tried exactly RPO_SLOT_ATTEMPTS times, with no
  // wait after the last attempt.
  let attempts = 0;
  const busyWaits: number[] = [];
  const refused = await waitForRpoSlot(
    async () => {
      attempts += 1;
      return Result.ok(false);
    },
    new AbortController().signal,
    async (milliseconds) => {
      busyWaits.push(milliseconds);
    },
    () => 0,
  );
  expect(refused.isErr() && refused.error).toBe("source-error");
  expect(attempts).toBe(RPO_SLOT_ATTEMPTS);
  expect(busyWaits).toHaveLength(RPO_SLOT_ATTEMPTS - 1);

  // A store failure is not retried.
  let storeAttempts = 0;
  const failed = await waitForRpoSlot(
    async () => {
      storeAttempts += 1;
      return Result.err("source-error" as const);
    },
    new AbortController().signal,
    async () => {},
  );
  expect(failed.isErr() && failed.error).toBe("source-error");
  expect(storeAttempts).toBe(1);
});

test("SK exports read together are refreshed one at a time", async () => {
  let active = 0;
  let peak = 0;
  const snapshots = createSkTaxSnapshotCache(async () => {
    active += 1;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active -= 1;
    return Result.ok({
      asOf,
      rows: new Map(),
      vatRegistrationKeys: new Map(),
    });
  });
  const reads = await Promise.all(
    (["vat", "reliability", "arrears"] as const).map(
      async (source) => await snapshots.read(source, args.permit, () => {}),
    ),
  );
  expect(reads.map((read) => read.isOk())).toEqual([true, true, true]);
  expect(peak).toBe(1);
});
