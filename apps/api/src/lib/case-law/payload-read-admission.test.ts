import { expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  caseLawPayloadCacheKey,
  CaseLawPayloadDeniedError,
  readAdmittedCaseLawPayload,
} from "./payload-read-admission";

test("the owner fence denies a legacy address without denying its other owner", async () => {
  const location = "case-law/raw/court-appeals/7966cfcd";
  const withdrawn = {
    decisionId: "4 As 52/2022",
    generation: "1",
    available: true,
  };
  const retained = {
    decisionId: "4 As 53/2022",
    generation: "1",
    available: true,
  };
  let reads = 0;
  const read = async () => {
    reads += 1;
    return await Promise.resolve(location);
  };
  expect(await readAdmittedCaseLawPayload(withdrawn, read)).toBe(location);
  const erased = { ...withdrawn, available: false };
  expect(
    await rejectionOf(readAdmittedCaseLawPayload(erased, read)),
  ).toBeInstanceOf(CaseLawPayloadDeniedError);
  expect(reads).toBe(1);
  expect(await readAdmittedCaseLawPayload(retained, read)).toBe(location);
  const republished = { ...withdrawn, generation: "2" };
  expect(caseLawPayloadCacheKey({ ...republished, location })).not.toBe(
    caseLawPayloadCacheKey({ ...withdrawn, location }),
  );
  expect(await readAdmittedCaseLawPayload(republished, read)).toBe(location);
});
