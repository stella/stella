import { afterEach, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { RegistryRateLimitedError } from "../shared/errors.js";
import {
  isFdicCertificate,
  lookupFdicInstitution,
  normalizeFdicCertificate,
  searchFdicInstitutions,
} from "./client.js";
import { FdicUnavailableError, FdicValidationError } from "./errors.js";
import historyFixture from "./fixtures/wells-fargo-history.json" with { type: "json" };
import institutionFixture from "./fixtures/wells-fargo-institution.json" with { type: "json" };
import searchFixture from "./fixtures/wells-fargo-search.json" with { type: "json" };

const originalFetch = globalThis.fetch;
const emptyPage = { meta: { total: 0 }, data: [] };

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const stubBankFind = (...responses: Response[]) => {
  const calls: { url: URL; init: RequestInit | undefined }[] = [];
  let budgetChecks = 0;
  let observations = 0;
  globalThis.fetch = Object.assign(
    async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : input);
      calls.push({ url, init });
      const response = responses.shift();
      if (!response) {
        throw new TypeError("Unexpected BankFind request");
      }
      return response;
    },
    { preconnect: originalFetch.preconnect },
  );
  return {
    calls,
    get budgetChecks() {
      return budgetChecks;
    },
    get observations() {
      return observations;
    },
    options: {
      beforeRequest: async () => {
        budgetChecks++;
      },
      observer: {
        onRequest: () => {
          observations++;
        },
        onError: (cause: unknown) => {
          throw cause;
        },
      },
    },
  };
};

test("normalizes a certificate and keeps standard lookup to the institution endpoint", async () => {
  const request = stubBankFind(Response.json(institutionFixture));
  const result = await lookupFdicInstitution(" 003511 ", request.options);
  expect(result).toEqual({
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
  expect(call?.url.origin).toBe("https://api.fdic.gov");
  expect(call?.url.pathname).toBe("/banks/institutions");
  expect(call?.url.searchParams.get("filters")).toBe("CERT:3511");
  expect(call?.url.searchParams.get("fields")).not.toContain("REGAGNT");
  expect(call?.init?.signal).toBeInstanceOf(AbortSignal);
  expect(call?.init?.redirect).toBe("error");
  expect(request.calls).toHaveLength(1);
  expect(request.budgetChecks).toBe(1);
  expect(request.observations).toBe(1);
});

test("full lookup adds the reported primary regulator and a bounded history page", async () => {
  const request = stubBankFind(
    Response.json(institutionFixture),
    Response.json(historyFixture),
  );
  const result = await lookupFdicInstitution("3511", {
    ...request.options,
    detail: "full",
  });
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
  const baseCall = request.calls[0]?.url;
  expect(baseCall?.searchParams.get("fields")).toContain("REGAGNT");
  const historyCall = request.calls[1]?.url;
  expect(historyCall?.pathname).toBe("/banks/history");
  expect(historyCall?.searchParams.get("filters")).toBe(
    "ORG_ROLE_CDE:FI AND (CERT:3511 OR ACQ_CERT:3511 OR OUT_CERT:3511)",
  );
  expect(historyCall?.searchParams.get("sort_by")).toBe("EFFDATE");
  expect(historyCall?.searchParams.get("sort_order")).toBe("DESC");
  expect(historyCall?.searchParams.get("limit")).toBe("20");
  expect(request.calls).toHaveLength(2);
  expect(request.budgetChecks).toBe(2);
  expect(request.observations).toBe(2);
});

test("an absent regulator and empty history have separate typed statuses", async () => {
  const withoutRegulator = {
    ...institutionFixture,
    data: institutionFixture.data.map(({ data }) => ({
      data: { ...data, REGAGNT: null },
    })),
  };
  const request = stubBankFind(
    Response.json(withoutRegulator),
    Response.json(emptyPage),
  );
  const result = await lookupFdicInstitution("3511", {
    ...request.options,
    detail: "full",
  });
  expect(result).toMatchObject({
    certificate: "3511",
    regulator: { status: "not-covered" },
    history: { status: "not-registered" },
  });
});

test("a history outage preserves the institution and its regulator", async () => {
  const request = stubBankFind(
    Response.json(institutionFixture),
    new Response(null, { status: 503 }),
  );
  const result = await lookupFdicInstitution("3511", {
    ...request.options,
    detail: "full",
  });
  expect(result).toMatchObject({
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
  const request = stubBankFind(
    Response.json(withMalformedRegulator),
    Response.json(emptyPage),
  );
  const result = await lookupFdicInstitution("3511", {
    ...request.options,
    detail: "full",
  });
  expect(result).toMatchObject({
    certificate: "3511",
    regulator: { status: "unavailable" },
    history: { status: "not-registered" },
  });
});

test("a missing institution is distinct from an unusable or mismatched response", async () => {
  const request = stubBankFind(
    Response.json(emptyPage),
    Response.json({ meta: { total: 1 }, data: [] }),
    Response.json(institutionFixture),
    new Response("upstream text", { status: 404 }),
  );
  expect(await lookupFdicInstitution("3511", request.options)).toBeNull();
  expect(
    await rejectionOf(lookupFdicInstitution("3511", request.options)),
  ).toBeInstanceOf(FdicUnavailableError);
  expect(
    await rejectionOf(lookupFdicInstitution("3512", request.options)),
  ).toBeInstanceOf(FdicUnavailableError);
  expect(
    await rejectionOf(lookupFdicInstitution("3511", request.options)),
  ).toMatchObject({ message: "FDIC BankFind returned HTTP 404." });
});

test("a rate-limited base lookup preserves the retry interval", async () => {
  const request = stubBankFind(
    new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
  );
  const failure = await rejectionOf(
    lookupFdicInstitution("3511", request.options),
  );
  expect(failure).toBeInstanceOf(RegistryRateLimitedError);
  expect(failure).toMatchObject({ retryAfterMs: 30_000 });
});

test("name-prefix search filters by headquarters city and state and preserves inactive results", async () => {
  const request = stubBankFind(Response.json(searchFixture));
  const results = await searchFdicInstitutions("Wells Fargo", {
    ...request.options,
    location: "Sioux Falls, sd",
  });
  expect(
    results.map(({ certificate, status }) => [certificate, status]),
  ).toEqual([
    ["15277", "inactive"],
    ["26983", "inactive"],
    ["3511", "active"],
  ]);
  expect(request.calls[0]?.url.searchParams.get("filters")).toBe(
    'NAME:Wells\\ Fargo* AND CITY:"Sioux Falls" AND STALP:SD',
  );
  expect(request.budgetChecks).toBe(1);
});

test("name and location syntax stays inside their BankFind fields", async () => {
  const request = stubBankFind(Response.json(emptyPage));
  await searchFdicInstitutions('Wells" OR *:*', {
    ...request.options,
    location: 'Sioux" Falls',
  });
  expect(request.calls[0]?.url.searchParams.get("filters")).toBe(
    String.raw`NAME:Wells\"\ OR\ \*\:\** AND CITY:"Sioux\" Falls"`,
  );
});

test("invalid inputs do not reach BankFind", async () => {
  const request = stubBankFind();
  expect(isFdicCertificate("0")).toBe(true);
  expect(normalizeFdicCertificate("0")).toBeNull();
  expect(normalizeFdicCertificate("9007199254740992")).toBeNull();
  expect(
    await rejectionOf(lookupFdicInstitution("0", request.options)),
  ).toBeInstanceOf(FdicValidationError);
  expect(
    await rejectionOf(searchFdicInstitutions("Wells<", request.options)),
  ).toBeInstanceOf(FdicValidationError);
  expect(request.calls).toHaveLength(0);
  expect(request.budgetChecks).toBe(0);
});
