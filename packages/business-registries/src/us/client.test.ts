import { afterEach, describe, expect, test } from "bun:test";

import matchFixture from "./__fixtures__/dos-id-match.json" with { type: "json" };
import missingFixture from "./__fixtures__/dos-id-missing.json" with { type: "json" };
import snapshotMetadataFixture from "./__fixtures__/snapshot-metadata.json" with { type: "json" };
import { lookupByDosId } from "./client.js";
import { NyDosAPIError, NyDosValidationError } from "./errors.js";

type StubResult = {
  capturedUrls: string[];
  restore: () => void;
};

const captureRequests = (
  respond: (url: string) => { status: number; body: BodyInit | null },
): StubResult => {
  const capturedUrls: string[] = [];
  const originalFetch = globalThis.fetch;
  const readUrl = (input: URL | RequestInfo): string => {
    if (typeof input === "string") {
      return input;
    }
    if (input instanceof URL) {
      return input.href;
    }
    return input.url;
  };
  const stub = async (input: URL | RequestInfo): Promise<Response> => {
    const url = readUrl(input);
    capturedUrls.push(url);
    const { status, body } = respond(url);
    return new Response(body, {
      status,
      headers: { "Content-Type": "application/json" },
    });
  };
  globalThis.fetch = Object.assign(stub, {
    preconnect: originalFetch.preconnect,
  });
  const restore = (): void => {
    globalThis.fetch = originalFetch;
  };
  return { capturedUrls, restore };
};

const captureThrown = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
};

const config = { observer: "unobserved" } as const;

const respondWithRows = (
  rowsBody: string,
  metadataStatus = 200,
  rowsStatus = 200,
) =>
  captureRequests((url) =>
    url.includes("/api/views/")
      ? {
          status: metadataStatus,
          body: JSON.stringify(snapshotMetadataFixture),
        }
      : { status: rowsStatus, body: rowsBody },
  );

describe("lookupByDosId validation", () => {
  test("rejects empty DOS ID", async () => {
    const error = await captureThrown(lookupByDosId("", config));
    expect(error).toBeInstanceOf(NyDosValidationError);
  });

  test("rejects non-numeric DOS ID", async () => {
    const error = await captureThrown(lookupByDosId("ABC123", config));
    expect(error).toBeInstanceOf(NyDosValidationError);
  });

  test("rejects more than 7 digits", async () => {
    const error = await captureThrown(lookupByDosId("12345678", config));
    expect(error).toBeInstanceOf(NyDosValidationError);
  });

  test("rejects zero DOS ID", async () => {
    const error = await captureThrown(lookupByDosId("0000000", config));
    expect(error).toBeInstanceOf(NyDosValidationError);
  });
});

describe("lookupByDosId mocked", () => {
  let restore = (): void => {};
  afterEach(() => {
    restore();
  });

  test("returns the matching corporation with snapshot date on hit", async () => {
    const ctx = respondWithRows(JSON.stringify(matchFixture));
    restore = ctx.restore;

    const result = await lookupByDosId("4154481", config);
    expect(result).not.toBeNull();
    expect(result?.dosId).toBe("4154481");
    expect(result?.name).toBe("011 SERVICES CORP.");
    expect(result?.entityType).toBe("DOMESTIC BUSINESS CORPORATION");
    expect(result?.status).toEqual({ type: "active" });
    expect(result?.snapshotDate).toBe("2026-12-11T15:55:21.000Z");
    expect(result?.dosProcess?.city).toBe("FRESH MEADOWS");
    expect(result?.ceo?.name).toBe("ALLAN CHEMTOB");
    expect(result?.registeredAgent?.postalCode).toBe("10038");
    expect(
      ctx.capturedUrls.some((url) =>
        url.startsWith(
          "https://data.ny.gov/resource/n9v6-gdp6.json?dos_id=4154481",
        ),
      ),
    ).toBe(true);
    expect(
      ctx.capturedUrls.some((url) =>
        url.startsWith("https://data.ny.gov/api/views/n9v6-gdp6"),
      ),
    ).toBe(true);
  });

  test("normalizes a zero padded DOS ID before querying", async () => {
    const ctx = respondWithRows(JSON.stringify(matchFixture));
    restore = ctx.restore;

    const result = await lookupByDosId("04154481", config);
    expect(result?.dosId).toBe("4154481");
  });

  test("returns null for a DOS ID absent from the active snapshot", async () => {
    const ctx = respondWithRows(JSON.stringify(missingFixture));
    restore = ctx.restore;

    const result = await lookupByDosId("9999999", config);
    expect(result).toBeNull();
  });

  test("translates a lookup failure into NyDosAPIError", async () => {
    const ctx = respondWithRows("Bad Gateway", 200, 502);
    restore = ctx.restore;

    const error = await captureThrown(lookupByDosId("4154481", config));
    expect(error).toBeInstanceOf(NyDosAPIError);
    expect(error).toMatchObject({ httpStatus: 502 });
  });

  test("translates a snapshot metadata failure into NyDosAPIError", async () => {
    const ctx = respondWithRows(JSON.stringify(matchFixture), 503);
    restore = ctx.restore;

    const error = await captureThrown(lookupByDosId("4154481", config));
    expect(error).toBeInstanceOf(NyDosAPIError);
    expect(error).toMatchObject({ httpStatus: 503 });
  });
});
