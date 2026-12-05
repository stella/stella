import { panic, Result } from "better-result";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import {
  EruRequestError,
  EruUnavailableError,
} from "@stll/business-registries/eru";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  lookupEruLicence,
  searchEruLicences,
} from "@/api/lib/business-registries/eru-lookup";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  outboundRequests,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";

const TEST_ORGANIZATION_ID = toSafeId<"organization">("org_1");

// Fixtures are the register adapter's synthetic pages: every holder,
// identifier, address, facility and licence number is invented.
const fixture = async (name: string): Promise<string> =>
  await Bun.file(
    new URL(
      `../../../../../packages/business-registries/src/eru/__fixtures__/${name}`,
      import.meta.url,
    ),
  ).text();

const DETAIL_FIXTURES: Readonly<Record<string, string>> = {
  "119900011": "detail-ended.html",
  "119900029": "detail-production.html",
  "129900037": "detail-distribution.html",
};

type BytesOptions = Parameters<typeof outboundRequests.bytes>[0];
type BytesResult = Awaited<ReturnType<typeof outboundRequests.bytes>>;

const page = (body: string, status = 200): BytesResult =>
  Result.ok({
    body: new TextEncoder().encode(body).buffer,
    headers: new Headers({ "Content-Type": "text/html; charset=UTF-8" }),
    ok: status === 200,
    status,
  });

const redirectWithSession = (): BytesResult =>
  Result.ok({
    body: new ArrayBuffer(0),
    headers: new Headers([
      ["Location", "/index.php?"],
      ["Set-Cookie", "PHPSESSID=fake0session1; path=/; HttpOnly"],
    ]),
    ok: false,
    status: 302,
  });

const permit = grantThirdPartyOutboundPermit();
const admitted = async () => Result.ok();
const options = {
  observer: "unobserved",
  organizationId: TEST_ORGANIZATION_ID,
  permit,
  admit: admitted,
} as const;
const byIco = { query: { type: "holder-ico", ico: "99000008" } } as const;

let restore = (): void => {
  // replaced by each test's register
};
afterEach(() => {
  restore();
});

/** A register that answers the filter, the list and the detail pages. */
const withRegister = ({
  list,
  detail,
}: {
  list: string;
  detail?: (options: BytesOptions) => Promise<BytesResult>;
}) => {
  const requests: BytesOptions[] = [];
  const spy = spyOn(outboundRequests, "bytes").mockImplementation(
    async (request) => {
      requests.push(request);
      if (request.method === "POST") {
        return redirectWithSession();
      }
      const url = new URL(request.url);
      if (url.pathname === "/index.php") {
        return page(list);
      }
      if (detail) {
        return await detail(request);
      }
      const name = DETAIL_FIXTURES[url.searchParams.get("lic-id") ?? ""];
      return name === undefined ? page("", 404) : page(await fixture(name));
    },
  );
  restore = () => {
    spy.mockRestore();
  };
  return requests;
};

const errorOf = <T, E>(result: Result<T, E>): E =>
  result.match({
    ok: () => panic("expected an error"),
    err: (error) => error,
  });

describe("searchEruLicences", () => {
  test("submits the filter, reads the list and each licence in one session", async () => {
    const requests = withRegister({ list: await fixture("list-by-ico.html") });
    const found = (await searchEruLicences(byIco, options)).unwrap();
    expect(found.licences.map(({ licenceNumber }) => licenceNumber)).toEqual([
      "119900011",
      "119900029",
      "129900037",
    ]);
    expect(
      requests.map(({ method, url }) => [
        method ?? "GET",
        new URL(url).pathname,
      ]),
    ).toEqual([
      ["POST", "/index.php"],
      ["GET", "/index.php"],
      ["GET", "/detail.php"],
      ["GET", "/detail.php"],
      ["GET", "/detail.php"],
    ]);
    const [filter, ...reads] = requests;
    expect(new Headers(filter?.headers).get("cookie")).toBeNull();
    expect(
      reads.map(({ headers }) => new Headers(headers).get("cookie")),
    ).toEqual(Array.from({ length: 4 }, () => "PHPSESSID=fake0session1"));
    // Every request leaves redirects to this module and caps the page size.
    for (const request of requests) {
      expect(request).toMatchObject({
        redirect: "manual",
        maxBytes: 2 * 1024 * 1024,
      });
    }
  });

  test("a limit reads only that many licences", async () => {
    const requests = withRegister({ list: await fixture("list-by-ico.html") });
    const found = (
      await searchEruLicences(byIco, { ...options, limit: 1 })
    ).unwrap();
    expect(found.licences.map(({ licenceNumber }) => licenceNumber)).toEqual([
      "119900011",
    ]);
    expect(
      requests.filter(({ url }) => new URL(url).pathname === "/detail.php"),
    ).toHaveLength(1);
  });

  test("each call opens its own register session", async () => {
    const requests = withRegister({ list: await fixture("list-by-ico.html") });
    await searchEruLicences(byIco, options);
    await searchEruLicences(byIco, options);
    expect(
      requests
        .filter(({ method }) => method === "POST")
        .map(({ headers }) => new Headers(headers).get("cookie")),
    ).toEqual([null, null]);
  });

  test("a refused slot prevents every request", async () => {
    const requests = withRegister({ list: await fixture("list-by-ico.html") });
    const refusal = new HandlerError({
      status: 429,
      code: "rate_limited",
      message: "busy",
    });
    const found = await searchEruLicences(byIco, {
      ...options,
      admit: async () => Result.err(refusal),
    });
    expect(errorOf(found)).toBe(refusal);
    expect(requests).toHaveLength(0);
  });

  test("an invalid search is refused before any request", async () => {
    const requests = withRegister({ list: "" });
    expect(
      errorOf(await searchEruLicences({ facility: {} }, options)),
    ).toMatchObject({ name: "EruValidationError" });
    expect(requests).toHaveLength(0);
  });

  test("one deadline bounds the whole call", async () => {
    withRegister({
      list: await fixture("list-by-ico.html"),
      // A detail that never answers, as a stalled connection.
      detail: async ({ signal }) =>
        await new Promise<BytesResult>((resolve) => {
          signal?.addEventListener("abort", () => {
            resolve(
              Result.err(
                new SafeOutboundFetchError({
                  message: "Outbound request failed",
                  cause: signal.reason,
                }),
              ),
            );
          });
        }),
    });
    const error = errorOf(
      await searchEruLicences(byIco, { ...options, callTimeoutMs: 50 }),
    );
    expect(error).toBeInstanceOf(EruRequestError);
    expect(error instanceof Error ? error.message : "").toContain("timed out");
  });

  test("the deadline also ends a wait for a slot, before any request", async () => {
    const requests = withRegister({ list: await fixture("list-by-ico.html") });
    // The slot wait never settles, so only the deadline can end the call.
    const error = errorOf(
      await searchEruLicences(byIco, {
        ...options,
        callTimeoutMs: 50,
        // A slot wait that never ends on its own.
        admit: async () =>
          await Promise.withResolvers<Result<void, HandlerError>>().promise,
      }),
    );
    expect(error).toBeInstanceOf(EruRequestError);
    expect(error instanceof Error ? error.message : "").toContain("timed out");
    expect(requests).toHaveLength(0);
  });

  test("a network failure is a request error; an oversized page is not retried", async () => {
    for (const [failure, expected] of [
      [
        new SafeOutboundFetchError({
          message: "Outbound request failed",
          cause: new Error("connection reset"),
        }),
        EruRequestError,
      ],
      [
        new SafeOutboundFetchError({
          message: "Response body exceeded size limit",
        }),
        EruUnavailableError,
      ],
    ] as const) {
      withRegister({
        list: await fixture("list-by-ico.html"),
        detail: async () => Result.err(failure),
      });
      const error = errorOf(await searchEruLicences(byIco, options));
      expect(error).toBeInstanceOf(expected);
      if (error instanceof EruUnavailableError) {
        expect(error.retryable).toBe(false);
      }
      restore();
    }
  });
});

describe("lookupEruLicence", () => {
  const listEchoing = async (licenceNumber: string): Promise<string> =>
    (await fixture("list-by-ico.html"))
      .replace(
        'name="SubjRegNum" value="99000008*"',
        'name="SubjRegNum" value=""',
      )
      .replace(
        'name="LicId" value=""',
        () => `name="LicId" value="${licenceNumber}*"`,
      );

  test("reads one licence: the filter, the list and its detail", async () => {
    const requests = withRegister({ list: await listEchoing("119900029") });
    const licence = (await lookupEruLicence("119 900 029", options)).unwrap();
    expect(licence).toMatchObject({
      licenceNumber: "119900029",
      status: "Udělená licence",
      holder: { status: "published", ico: "99000008" },
    });
    const filterBody = requests[0]?.body;
    expect(typeof filterBody).toBe("string");
    expect(
      new URLSearchParams(typeof filterBody === "string" ? filterBody : "").get(
        "LicId",
      ),
    ).toBe("119900029");
    expect(requests).toHaveLength(3);
  });

  test("refuses a licence whose holder the register withholds, reading no detail", async () => {
    const list = (await listEchoing("119900029")).replace(
      "119900029</a></td><td>Lhotická energetika a.s.</td><td>Lhotice</td><td>Lhotice-město</td><td>Podlesný</td>",
      "119900029</a></td><td>----------------</td><td>----------------</td><td>----------------</td><td>----------------</td>",
    );
    const requests = withRegister({ list });
    const error = errorOf(await lookupEruLicence("119900029", options));
    expect(error).toMatchObject({ status: 404, code: "not_found" });
    expect(requests).toHaveLength(2);
  });

  test("is null when the register lists no such licence", async () => {
    const list = (await fixture("list-empty.html"))
      .replace(
        'name="SubjName" value="Nikdo takový*"',
        'name="SubjName" value=""',
      )
      .replace('name="LicId" value=""', 'name="LicId" value="119900999*"');
    withRegister({ list });
    expect((await lookupEruLicence("119900999", options)).unwrap()).toBeNull();
  });
});
