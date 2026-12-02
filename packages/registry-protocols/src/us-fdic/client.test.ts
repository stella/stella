import { Result } from "better-result";
import { expect, test } from "bun:test";

import {
  type RegistryFailure,
  type RegistryHttpResponse,
  type RegistryTransport,
  registryUnavailable,
} from "../transport.js";
import {
  isFdicCertificate,
  lookupFdicInstitution,
  normalizeFdicCertificate,
  searchFdicInstitutions,
} from "./client.js";
import historyFixture from "./fixtures/wells-fargo-history.json" with { type: "json" };
import institutionFixture from "./fixtures/wells-fargo-institution.json" with { type: "json" };
import searchFixture from "./fixtures/wells-fargo-search.json" with { type: "json" };

const emptyPage = { meta: { total: 0 }, data: [] };

const http = (body: unknown, status = 200) => Result.ok({ body, status });

const stubBankFind = (
  ...responses: Result<RegistryHttpResponse, RegistryFailure>[]
) => {
  const calls: URL[] = [];
  const transport: RegistryTransport = async (url) => {
    calls.push(url);
    return (
      responses.shift() ??
      Result.err(registryUnavailable("Unexpected BankFind request"))
    );
  };
  return { calls, options: { transport } };
};

test("normalizes a certificate and keeps standard lookup to the institution endpoint", async () => {
  const request = stubBankFind(http(institutionFixture));
  const result = await lookupFdicInstitution(" 003511 ", request.options);
  expect(result.unwrap()).toEqual({
    certificate: "3511",
    name: "Wells Fargo Bank, National Association",
    status: "active",
    legalForm: null,
    address: {
      line1: "3201 N 4th Ave",
      line2: null,
      city: "Sioux Falls",
      region: "SD",
      postalCode: "57104",
      country: "US",
      textAddress: "3201 N 4th Ave, Sioux Falls, SD, 57104",
    },
    registryUrl:
      "https://banks.data.fdic.gov/bankfind-suite/bankfind/details/3511",
  });
  const call = request.calls[0];
  expect(call?.origin).toBe("https://api.fdic.gov");
  expect(call?.pathname).toBe("/banks/institutions");
  expect(call?.searchParams.get("filters")).toBe("CERT:3511");
  expect(call?.searchParams.get("fields")).not.toContain("REGAGNT");
  expect(request.calls).toHaveLength(1);
});

test("full lookup adds the reported primary regulator and a bounded history page", async () => {
  const request = stubBankFind(http(institutionFixture), http(historyFixture));
  const result = (
    await lookupFdicInstitution("3511", {
      ...request.options,
      detail: "full",
    })
  ).unwrap();
  expect(result?.regulator).toEqual({ status: "ok", code: "OCC" });
  expect(result?.history).toMatchObject({
    status: "ok",
    total: 175,
  });
  if (result?.history?.status !== "ok") {
    throw new TypeError("Expected FDIC history");
  }
  expect(result.history.events).toHaveLength(20);
  expect(result.history.events[0]).toEqual({
    transactionNumber: "2026027726",
    changeCode: 820,
    description: "Phantom (Interim) Corporate Reorganization",
    effectiveDate: "2026-09-01",
    certificate: "3511",
    acquiringCertificate: null,
    outgoingCertificate: null,
  });
  const mergerParticipants = result.history.events
    .filter(({ transactionNumber }) => transactionNumber === "201101636")
    .map(({ certificate, acquiringCertificate, outgoingCertificate }) => [
      certificate,
      acquiringCertificate,
      outgoingCertificate,
    ]);
  expect(mergerParticipants).toEqual([
    ["26839", "3511", "26839"],
    ["3511", "3511", "26839"],
  ]);
  const baseCall = request.calls[0];
  expect(baseCall?.searchParams.get("fields")).toContain("REGAGNT");
  const historyCall = request.calls[1];
  expect(historyCall?.pathname).toBe("/banks/history");
  expect(historyCall?.searchParams.get("filters")).toBe(
    "ORG_ROLE_CDE:FI AND (CERT:3511 OR ACQ_CERT:3511 OR OUT_CERT:3511)",
  );
  expect(historyCall?.searchParams.get("sort_by")).toBe("EFFDATE");
  expect(historyCall?.searchParams.get("sort_order")).toBe("DESC");
  expect(historyCall?.searchParams.get("limit")).toBe("20");
  expect(request.calls).toHaveLength(2);
});

test("an absent regulator and empty history have separate typed statuses", async () => {
  const withoutRegulator = {
    ...institutionFixture,
    data: institutionFixture.data.map(({ data }) => ({
      data: { ...data, REGAGNT: null },
    })),
  };
  const request = stubBankFind(http(withoutRegulator), http(emptyPage));
  const result = await lookupFdicInstitution("3511", {
    ...request.options,
    detail: "full",
  });
  expect(result.unwrap()).toMatchObject({
    certificate: "3511",
    regulator: { status: "not-covered" },
    history: { status: "not-registered" },
  });
});

test("a history outage preserves the institution and its regulator", async () => {
  const request = stubBankFind(http(institutionFixture), http(null, 503));
  const result = await lookupFdicInstitution("3511", {
    ...request.options,
    detail: "full",
  });
  expect(result.unwrap()).toMatchObject({
    certificate: "3511",
    regulator: { status: "ok", code: "OCC" },
    history: { status: "unavailable" },
  });
});

test("a malformed regulator leaves the matching institution available", async () => {
  const withMalformedRegulator = {
    ...institutionFixture,
    data: institutionFixture.data.map(({ data }) => ({
      data: { ...data, REGAGNT: 42 },
    })),
  };
  const request = stubBankFind(http(withMalformedRegulator), http(emptyPage));
  const result = await lookupFdicInstitution("3511", {
    ...request.options,
    detail: "full",
  });
  expect(result.unwrap()).toMatchObject({
    certificate: "3511",
    regulator: { status: "unavailable" },
    history: { status: "not-registered" },
  });
});

test("a missing institution is distinct from an unusable or mismatched response", async () => {
  const request = stubBankFind(
    http(emptyPage),
    http({ meta: { total: 1 }, data: [] }),
    http(institutionFixture),
    http("upstream text", 404),
  );
  expect(
    (await lookupFdicInstitution("3511", request.options)).unwrap(),
  ).toBeNull();
  expect(await lookupFdicInstitution("3511", request.options)).toMatchObject({
    error: { type: "unavailable" },
  });
  expect(await lookupFdicInstitution("3512", request.options)).toMatchObject({
    error: { type: "unavailable" },
  });
  expect(await lookupFdicInstitution("3511", request.options)).toMatchObject({
    error: { type: "unavailable", message: "FDIC BankFind returned HTTP 404." },
  });
});

test("a rate-limited base lookup preserves the retry interval", async () => {
  const limited = Result.err({
    type: "rate-limited",
    message: "FDIC BankFind rate limit reached.",
    retryAfterMs: 30_000,
  } satisfies RegistryFailure);
  const request = stubBankFind(limited);
  expect(await lookupFdicInstitution("3511", request.options)).toEqual(limited);
});

test("name-prefix search filters by headquarters city and state and preserves inactive results", async () => {
  const request = stubBankFind(http(searchFixture));
  const results = await searchFdicInstitutions("Wells Fargo", {
    ...request.options,
    location: "Sioux Falls, sd",
  });
  expect(
    results.unwrap().map(({ certificate, status }) => [certificate, status]),
  ).toEqual([
    ["15277", "inactive"],
    ["26983", "inactive"],
    ["3511", "active"],
  ]);
  expect(request.calls[0]?.searchParams.get("filters")).toBe(
    'NAME:Wells\\ Fargo* AND CITY:"Sioux Falls" AND STALP:SD',
  );
  expect(request.calls).toHaveLength(1);
});

test("name and location syntax stays inside their BankFind fields", async () => {
  const request = stubBankFind(http(emptyPage));
  await searchFdicInstitutions('Wells" OR *:*', {
    ...request.options,
    location: 'Sioux" Falls',
  });
  expect(request.calls[0]?.searchParams.get("filters")).toBe(
    String.raw`NAME:Wells\"\ OR\ \*\:\** AND CITY:"Sioux\" Falls"`,
  );
});

test("invalid inputs do not reach BankFind", async () => {
  const request = stubBankFind();
  expect(isFdicCertificate("0")).toBe(true);
  expect(normalizeFdicCertificate("0")).toBeNull();
  expect(normalizeFdicCertificate("9007199254740992")).toBeNull();
  expect(await lookupFdicInstitution("0", request.options)).toMatchObject({
    error: { type: "validation" },
  });
  expect(await searchFdicInstitutions("Wells<", request.options)).toMatchObject(
    {
      error: { type: "validation" },
    },
  );
  expect(request.calls).toHaveLength(0);
});
