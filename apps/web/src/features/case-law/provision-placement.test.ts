import { expect, test } from "bun:test";

import { resolveProvisionDocument } from "@/features/case-law/provision-placement";
import { citedStatute } from "@/features/case-law/queries/cited-statute.fixture";
import { toSafeId } from "@/lib/safe-id";

const statute = citedStatute({
  asOf: "2014-01-01",
  id: toSafeId<"legislationDocument">("00000000-0000-4000-8000-000000000001"),
  country: "CZE",
  eli: "/eli/cz/89/2012",
  slug: null,
  title: "Act",
  language: "cs",
  versionValidFrom: "2014-01-01",
  versionValidTo: null,
});

test("every unavailable stored target yields a typed outcome while loading stays pending", () => {
  const base = {
    row: { workEli: statute.eli },
    asOf: "2014-01-01",
    statute,
    versions: [],
    statuteState: "settled",
    versionsState: "settled",
  } as const;
  expect(resolveProvisionDocument(base)).toEqual({
    status: "placed",
    document: statute,
  });
  expect(
    resolveProvisionDocument({ ...base, row: { ...base.row, workEli: null } }),
  ).toEqual({
    status: "unplaced",
    reason: "work-unresolved",
  });
  expect(resolveProvisionDocument({ ...base, statute: undefined })).toEqual({
    status: "unplaced",
    reason: "statute-not-loaded",
  });
  expect(
    resolveProvisionDocument({
      ...base,
      statute: undefined,
      statuteState: "loading",
    }),
  ).toEqual({
    status: "pending",
    reason: "statute-not-loaded",
  });
  expect(resolveProvisionDocument({ ...base, asOf: null })).toEqual({
    status: "unplaced",
    reason: "no-version-in-force",
  });
  const olderAsOf = "2013-01-01";
  expect(resolveProvisionDocument({ ...base, asOf: olderAsOf })).toEqual({
    status: "unplaced",
    reason: "no-version-in-force",
  });
  expect(
    resolveProvisionDocument({
      ...base,
      asOf: olderAsOf,
      versionsState: "loading",
    }),
  ).toEqual({
    status: "pending",
    reason: "no-version-in-force",
  });
  const older = citedStatute({
    ...statute,
    asOf: null,
    id: toSafeId<"legislationDocument">("00000000-0000-4000-8000-000000000002"),
    versionValidFrom: "2010-01-01",
    versionValidTo: "2014-01-01",
  });
  expect(
    resolveProvisionDocument({ ...base, asOf: olderAsOf, versions: [older] }),
  ).toEqual({
    status: "placed",
    document: older,
  });
});

test("a provision of an act repealed before the decision opens its last wording", () => {
  const eli = "https://www.e-sbirka.cz/eli/cz/sb/1991/513";
  const decidedOn = "2017-04-07";
  const repealed = citedStatute({
    ...statute,
    asOf: decidedOn,
    eli,
    versionValidFrom: "2013-07-01",
    versionValidTo: "2014-01-01",
  });
  const base = {
    row: { workEli: eli },
    asOf: decidedOn,
    statute: repealed,
    statuteState: "settled",
  } as const;
  expect(
    resolveProvisionDocument({
      ...base,
      versions: [],
      versionsState: "loading",
    }),
  ).toEqual({ status: "pending", reason: "no-version-in-force" });
  expect(
    resolveProvisionDocument({
      ...base,
      versions: [repealed],
      versionsState: "settled",
    }),
  ).toEqual({ status: "placed", document: repealed });
});
