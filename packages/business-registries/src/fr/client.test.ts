import { afterEach, describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { lookupRegistrationChanges } from "./client.js";
import { BodaccValidationError } from "./errors.js";
import { readRegistrationChanges } from "./section.js";

const originalFetch = globalThis.fetch;

const stubFetch = (body: string, status = 200) => {
  globalThis.fetch = Object.assign(
    async () =>
      new Response(body, {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    { preconnect: originalFetch.preconnect },
  );
};

const lookup = async (siren: string) =>
  await lookupRegistrationChanges(siren, { observer: "unobserved" });

describe("lookupRegistrationChanges", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("returns a matching notice", async () => {
    const fixture = await Bun.file(
      new URL("__fixtures__/modification.json", import.meta.url),
    ).text();
    stubFetch(fixture);

    const changes = (await lookup("407333996")).unwrap();

    expect(changes.totalCount).toBe(1);
    expect(changes.notices[0]?.id).toBe("B2026000001");
    expect(changes.notices[0]?.description).toBe("Modification de l'activité.");
  });

  test("returns an empty list when there is no notice", async () => {
    stubFetch(JSON.stringify({ total_count: 0, results: [] }));

    expect((await lookup("407333996")).unwrap()).toEqual({
      totalCount: 0,
      notices: [],
    });
  });

  test("reports an unavailable source", async () => {
    stubFetch("{}", 503);

    expect(await lookup("407333996")).toMatchObject({
      status: "error",
      error: { name: "BodaccAPIError", httpStatus: 503 },
    });
  });

  test("rejects a bad SIREN", async () => {
    expect(await lookup("12345")).toMatchObject({
      status: "error",
      error: expect.any(BodaccValidationError),
    });
  });
});

describe("readRegistrationChanges", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const notice = {
    id: "B2026000001",
    dateparution: "2026-12-01",
    familleavis: "modification",
    registre: ["407333996", "407 333 996"],
  };

  test("asks for the newest modification notices of one SIREN", async () => {
    const urls: URL[] = [];
    globalThis.fetch = Object.assign(
      async (input: URL | Request | string) => {
        urls.push(new URL(input instanceof Request ? input.url : input));
        return Response.json({ total_count: 0, results: [] });
      },
      { preconnect: originalFetch.preconnect },
    );

    await readRegistrationChanges("407 333 996", { observer: "unobserved" });

    expect(
      urls.map(({ searchParams }) => Object.fromEntries(searchParams)),
    ).toEqual([
      {
        where: 'registre="407333996" and familleavis="modification"',
        order_by: "dateparution desc",
        limit: "100",
      },
    ]);
  });

  test("rethrows a cancellation that arrives with a failed answer", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Cancelled", "AbortError");
    globalThis.fetch = Object.assign(
      async () => {
        controller.abort(reason);
        return new Response(null, { status: 503 });
      },
      { preconnect: originalFetch.preconnect },
    );

    expect(
      await rejectionOf(
        readRegistrationChanges("407333996", {
          observer: "unobserved",
          signal: controller.signal,
        }),
      ),
    ).toBe(reason);
  });

  test.each([
    { name: "a match", total_count: 1, results: [notice], status: "ok" },
    {
      name: "a history longer than one page",
      total_count: 140,
      results: Array.from({ length: 100 }, () => notice),
      status: "ok",
    },
    {
      name: "no match",
      total_count: 0,
      results: [],
      status: "no-covered-notices",
    },
    {
      name: "a count without its notices",
      total_count: 1,
      results: [],
      status: "unavailable",
    },
    {
      name: "a notice of another family",
      total_count: 1,
      results: [{ ...notice, familleavis: "creation" }],
      status: "unavailable",
    },
    {
      name: "another company's notice",
      total_count: 1,
      results: [{ ...notice, registre: ["405478462"] }],
      status: "unavailable",
    },
  ])("reads $name as $status", async ({ total_count, results, status }) => {
    stubFetch(JSON.stringify({ total_count, results }));

    const section = await readRegistrationChanges("407333996", {
      observer: "unobserved",
    });

    expect(section).toMatchObject({
      status,
      coverageFrom: "2008-01-01",
      ...(status === "ok" && { totalCount: total_count }),
    });
  });
});
