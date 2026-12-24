import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_ROOT_ITEM_ID,
} from "@stll/api-contract/sharepoint";
import { readFailureBrand } from "@stll/errors";
import type { FailureReason } from "@stll/errors";

import {
  SHAREPOINT_CURSOR_MAX_CHARS,
  sharepointCursorSchema,
  sharepointDriveIdSchema,
  sharepointFolderIdSchema,
  sharepointSiteIdSchema,
} from "@/api/handlers/sharepoint/browse-input";
import {
  BACKGROUND_RETRY_AFTER_MAX_MS,
  cursorFromNextLink,
  downloadSharepointFile,
  DRIVE_ITEM_READ,
  fetchAccountLabel,
  getSharepointDriveItemIfChanged,
  GraphAccessRefused,
  type GraphDriveItem,
  graphRefusal,
  listSharepointChildren,
  listSharepointSites,
  parseRetryAfterMs,
  replayQuery,
  REQUEST_RETRY_AFTER_MAX_MS as REQUEST_MAX_MS,
  toSharepointDriveItem,
} from "@/api/handlers/sharepoint/graph-client";
import type { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";
import {
  testGraphAccess,
  withOutboundTestFetch,
} from "@/api/tests/helpers/outbound-test-fetch";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";

const graphAccess = testGraphAccess("graph-access-token");

const folder = {
  id: "01FOLDER",
  name: "Contracts",
  webUrl: "https://contoso.sharepoint.com/Contracts",
  eTag: '"{A},1"',
  folder: { childCount: 3 },
  parentReference: { driveId: "b!parentDrive" },
} satisfies GraphDriveItem;

const file = {
  id: "01FILE",
  name: "NDA.docx",
  webUrl: "https://contoso.sharepoint.com/NDA.docx",
  eTag: '"{B},2"',
  size: 2048,
  lastModifiedDateTime: "2026-07-01T10:00:00Z",
  file: { mimeType: "application/vnd.openxmlformats" },
} satisfies GraphDriveItem;

const notebook = {
  id: "01NOTEBOOK",
  name: "Notes",
  package: { type: "oneNote" },
} satisfies GraphDriveItem;

type RecordedRequest = { url: URL; authorization: string | null };

const graphFetch = (
  respond: (url: URL) => Response,
  requests: RecordedRequest[],
): typeof fetch =>
  Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requests.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return await Promise.resolve(respond(url));
    },
    { preconnect: globalThis.fetch.preconnect },
  );

describe("drive item mapping", () => {
  test("a folder, a file and a package each get their own kind", () => {
    expect(toSharepointDriveItem(folder, "b!listed").kind).toBe("folder");
    expect(toSharepointDriveItem(file, "b!listed")).toEqual({
      id: "01FILE",
      driveId: "b!listed",
      name: "NDA.docx",
      kind: "file",
      size: 2048,
      mimeType: "application/vnd.openxmlformats",
      lastModifiedAt: "2026-07-01T10:00:00Z",
      webUrl: "https://contoso.sharepoint.com/NDA.docx",
      eTag: '"{B},2"',
    });
    expect(toSharepointDriveItem(notebook, "b!listed").kind).toBe("other");
  });

  test("the item's own drive wins over the listed drive", () => {
    expect(toSharepointDriveItem(folder, "b!listed").driveId).toBe(
      "b!parentDrive",
    );
  });
});

const cursorText = (cursor: string | null) =>
  cursor === null ? null : Buffer.from(cursor, "base64url").toString("utf-8");

describe("next-page cursor", () => {
  test("keeps only the continuation of Graph's next link, as base64url", () => {
    const cursor = cursorFromNextLink(
      "https://evil.example/v1.0/me/drive/root/children?$top=50&$select=id,name&$skiptoken=OPAQUE%3d123",
      { $top: "50", $select: "id,name" },
      SHAREPOINT_CURSOR_MAX_CHARS.children,
    ).unwrap();
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(cursorText(cursor)).toBe("%24skiptoken=OPAQUE%3D123");
    expect(
      Object.fromEntries(
        replayQuery(cursor, { $top: "50", $select: "id" }).unwrap(),
      ),
    ).toEqual({ $skiptoken: "OPAQUE=123", $top: "50", $select: "id" });
  });

  test("a cursor whose bytes are not UTF-8 is refused as an invalid cursor", () => {
    const notUtf8 = Buffer.from([0x24, 0xff, 0xfe]).toBase64({
      alphabet: "base64url",
      omitPadding: true,
    });
    const replayed = replayQuery(notUtf8, { $top: "50" });
    expect(Result.isError(replayed)).toBe(true);
    expect(replayed.isErr() ? replayed.error.status : null).toBe(400);
  });

  test("no next link is the last page", () => {
    expect(
      cursorFromNextLink(
        undefined,
        {},
        SHAREPOINT_CURSOR_MAX_CHARS.sites,
      ).unwrap(),
    ).toBeNull();
  });

  test("a next link without a continuation cannot be followed and is an upstream error", () => {
    for (const nextLink of [
      "https://graph.microsoft.com/v1.0/me/followedSites",
      "https://graph.microsoft.com/v1.0/me/drives?$top=25",
    ]) {
      expect(
        Result.isError(
          cursorFromNextLink(
            nextLink,
            { $top: "25" },
            SHAREPOINT_CURSOR_MAX_CHARS.drives,
          ),
        ),
      ).toBe(true);
    }
  });

  test("a cursor is emitted only while the listing's route can take it back", () => {
    const nextLink = (tokenChars: number) =>
      `https://graph.microsoft.com/v1.0/me/drives?$top=25&$skiptoken=${"t".repeat(tokenChars)}`;
    const cursorChars = (tokenChars: number) =>
      Math.ceil(((tokenChars + "%24skiptoken=".length) * 4) / 3);
    for (const listing of ["children", "drives", "sites"] as const) {
      const maxChars = SHAREPOINT_CURSOR_MAX_CHARS[listing];
      let fitting = 0;
      while (cursorChars(fitting + 1) <= maxChars) {
        fitting += 1;
      }
      const fits = cursorFromNextLink(
        nextLink(fitting),
        { $top: "25" },
        maxChars,
      );
      expect(Result.isOk(fits), listing).toBe(true);
      expect(fits.unwrap()?.length ?? 0).toBeLessThanOrEqual(maxChars);
      expect(
        v.is(v.object({ cursor: sharepointCursorSchema(listing) }), {
          cursor: fits.unwrap(),
        }),
        listing,
      ).toBe(true);
      const tooLong = cursorFromNextLink(
        nextLink(fitting + 1),
        { $top: "25" },
        maxChars,
      );
      expect(Result.isError(tooLong), listing).toBe(true);
    }
  });
});

type Refusal = { status: number; code?: string | undefined };

/** What a refusal answers with, the owner's own included. */
const pick = (error: Refusal | GraphAccessRefused) => {
  const { status, code } = GraphAccessRefused.is(error) ? error.refusal : error;
  return { status, code };
};

describe("replaying a cursor", () => {
  test("keeps the continuation token but not a page size or selection the cursor tries to set", () => {
    const cursor = Buffer.from(
      "$skiptoken=NEXT&$top=999&$select=content",
    ).toBase64({ alphabet: "base64url", omitPadding: true });
    const params = replayQuery(cursor, {
      $top: "25",
      $select: "id,name",
    }).unwrap();
    expect(Object.fromEntries(params)).toEqual({
      $skiptoken: "NEXT",
      $top: "25",
      $select: "id,name",
    });
  });

  test("without a cursor the first-page query is sent as is", () => {
    expect(
      replayQuery(null, { search: "litigation" }).unwrap().toString(),
    ).toBe("search=litigation");
  });
});

describe("Graph refusals", () => {
  const refusal = (status: number, overrides: { cursorSent?: boolean } = {}) =>
    graphRefusal({
      status,
      retryAfter: null,
      retryAfterMaxMs: REQUEST_MAX_MS,
      cursorSent: overrides.cursorSent ?? false,
    });

  test("each Graph status maps to the client outcome it stands for", () => {
    const cases = [
      [403, 403, SHAREPOINT_REFUSAL_CODE.accessDenied],
      [404, 404, SHAREPOINT_REFUSAL_CODE.notFound],
      [410, 404, SHAREPOINT_REFUSAL_CODE.notFound],
      [429, 429, SHAREPOINT_REFUSAL_CODE.throttled],
      [503, 429, SHAREPOINT_REFUSAL_CODE.throttled],
      [400, 502, "internal_error"],
      [500, 502, "internal_error"],
    ] as const;
    for (const [graphStatus, status, code] of cases) {
      expect({ graphStatus, ...pick(refusal(graphStatus)) }).toEqual({
        graphStatus,
        status,
        code,
      });
    }
  });

  test("a 400 on a cursor page names the cursor", () => {
    expect(pick(refusal(400, { cursorSent: true }))).toEqual({
      status: 400,
      code: SHAREPOINT_REFUSAL_CODE.invalidCursor,
    });
  });

  /** Graph refuses "first-token" with `graphErrorCode` and takes any other. */
  const readSites = async (graphErrorCode: string | null) => {
    const requests: RecordedRequest[] = [];
    const result = await withOutboundTestFetch(
      graphFetch(
        () =>
          requests.at(-1)?.authorization === "Bearer first-token"
            ? Response.json(
                graphErrorCode === null
                  ? {}
                  : { error: { code: graphErrorCode } },
                { status: 401 },
              )
            : Response.json({ value: [] }),
        requests,
      ),
      async () =>
        await listSharepointSites({
          graphAccess: testGraphAccess("first-token", () => "renewed-token"),
          search: null,
          cursor: null,
        }),
    );
    return {
      result,
      sent: requests.map(({ authorization }) => authorization),
    };
  };

  test.each(["InvalidAuthenticationToken", "ExpiredAuthenticationToken", null])(
    "a 401 that names the token (%p) renews it and repeats the request once",
    async (graphErrorCode) => {
      const { result, sent } = await readSites(graphErrorCode);

      expect(result.unwrap().items).toEqual([]);
      expect(sent).toEqual(["Bearer first-token", "Bearer renewed-token"]);
    },
  );

  test.each(["unauthenticated", "accessDenied", "generalException"])(
    "a 401 that names something else (%p) refuses the account at once",
    async (graphErrorCode) => {
      const { result, sent } = await readSites(graphErrorCode);

      expect(Result.isError(result) && pick(result.error)).toEqual({
        status: 403,
        code: SHAREPOINT_REFUSAL_CODE.accountRefused,
      });
      expect(sent).toEqual(["Bearer first-token"]);
    },
  );

  test("a Graph 401 with a non-token error body returns accountRefused and logs the Graph code", async () => {
    const logger = installRecordingLogger();
    try {
      const result = await withOutboundTestFetch(
        graphFetch(
          () =>
            Response.json(
              {
                error: {
                  code: "accessDenied",
                  message: "Access denied by location policy",
                },
              },
              { status: 401 },
            ),
          [],
        ),
        async () =>
          await listSharepointSites({
            graphAccess,
            search: null,
            cursor: null,
          }),
      );
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(pick(result.error)).toEqual({
          status: 403,
          code: SHAREPOINT_REFUSAL_CODE.accountRefused,
        });
      }
      expect(logger.records).toContainEqual(
        expect.objectContaining({
          severityText: "WARN",
          message: "sharepoint.graph_unauthorized",
          attributes: expect.objectContaining({
            status: 401,
            graphErrorCode: "accessDenied",
            refusal: SHAREPOINT_REFUSAL_CODE.accountRefused,
          }),
        }),
      );
    } finally {
      logger.restore();
    }
  });

  test("throttling carries Graph's Retry-After as retry advice", () => {
    const throttled = graphRefusal({
      status: 429,
      retryAfter: "7",
      retryAfterMaxMs: REQUEST_MAX_MS,
      cursorSent: false,
    });
    expect(throttled.retryable).toBe(true);
    expect(throttled.retryAfterMs).toBe(7000);
  });

  test("a background caller follows a Retry-After past the request clamp", () => {
    const throttled = graphRefusal({
      status: 503,
      retryAfter: "600",
      retryAfterMaxMs: BACKGROUND_RETRY_AFTER_MAX_MS,
      cursorSent: false,
    });
    expect(throttled.retryAfterMs).toBe(600_000);
  });
});

describe("Retry-After", () => {
  test("reads Graph's delta-seconds", () => {
    expect(parseRetryAfterMs("3", REQUEST_MAX_MS)).toBe(3000);
    expect(parseRetryAfterMs(" 12 ", REQUEST_MAX_MS)).toBe(12_000);
  });

  test("falls back for a missing, zero or unreadable value and clamps a long one", () => {
    for (const header of [
      null,
      "",
      "0",
      "soon",
      "-4",
      "1.5",
      "Wed, 11 Nov 2026 12:00:09 GMT",
    ]) {
      expect(parseRetryAfterMs(header, REQUEST_MAX_MS)).toBe(5000);
    }
    expect(parseRetryAfterMs("86400", REQUEST_MAX_MS)).toBe(REQUEST_MAX_MS);
    expect(parseRetryAfterMs("86400", BACKGROUND_RETRY_AFTER_MAX_MS)).toBe(
      BACKGROUND_RETRY_AFTER_MAX_MS,
    );
  });
});

describe("Graph ids", () => {
  const SITE_ID =
    "contoso.sharepoint.com,2C712604-1370-44E7-A1F5-426573FDA80A,2D2244C3-251A-49EA-93A8-39E1C3A060FE";
  const schemas = [
    sharepointSiteIdSchema,
    sharepointDriveIdSchema,
    sharepointFolderIdSchema,
  ];

  test("accept the id shapes Graph issues", () => {
    expect(v.is(sharepointSiteIdSchema, SITE_ID)).toBe(true);
    for (const id of [
      SITE_ID,
      "b!t18F8ybsHUq1z3LTz8xvZqP8zaSWjkFNhsME-Fepo75dTf9vQKfeRblBZjoSQrd7",
      "D4648F06C91D9D3D!54927",
      SHAREPOINT_ROOT_ITEM_ID,
    ]) {
      expect(v.is(sharepointDriveIdSchema, id)).toBe(true);
      expect(v.is(sharepointFolderIdSchema, id)).toBe(true);
    }
  });

  test("a site id is a host name and two ids, nothing else", () => {
    for (const id of [
      "b!t18F8ybsHUq1z3LTz8xvZqP8zaSWjkFNhsME-Fepo75dTf9vQKfeRblBZjoSQrd7",
      SHAREPOINT_ROOT_ITEM_ID,
      `${SITE_ID},extra`,
      `${"a".repeat(254)},2C712604-1370-44E7-A1F5-426573FDA80A,2D2244C3-251A-49EA-93A8-39E1C3A060FE`,
    ]) {
      expect(v.is(sharepointSiteIdSchema, id)).toBe(false);
    }
  });

  test("reject anything that could leave its URL path segment", () => {
    for (const id of ["..", ".", "a/b", "a?b", "a#b", "a%2fb", "a b", ""]) {
      for (const schema of schemas) {
        expect(v.is(schema, id)).toBe(false);
      }
    }
  });
});

describe("listing through Graph", () => {
  test("a folder listing pages through Graph's next link on the same path", async () => {
    const requests: RecordedRequest[] = [];
    const page = await withOutboundTestFetch(
      graphFetch(
        () =>
          Response.json({
            value: [folder, file],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/drives/b!drive/items/01PARENT/children?$skiptoken=NEXT",
          }),
        requests,
      ),
      async () =>
        await listSharepointChildren({
          graphAccess,
          driveId: "b!drive",
          itemId: "01PARENT",
          cursor: null,
          limit: 25,
        }),
    );

    const first = requests.at(0);
    expect(first?.url.origin).toBe("https://graph.microsoft.com");
    expect(first?.url.pathname).toBe(
      "/v1.0/drives/b!drive/items/01PARENT/children",
    );
    expect(first?.url.searchParams.get("$top")).toBe("25");
    expect(first?.authorization).toBe("Bearer graph-access-token");
    const nextCursor = page.unwrap().nextCursor;
    expect(cursorText(nextCursor)).toBe("%24skiptoken=NEXT");
    expect(page.unwrap().items.map(({ kind }) => kind)).toEqual([
      "folder",
      "file",
    ]);

    await withOutboundTestFetch(
      graphFetch(() => Response.json({ value: [] }), requests),
      async () =>
        await listSharepointChildren({
          graphAccess,
          driveId: "b!drive",
          itemId: "01PARENT",
          cursor: nextCursor,
          limit: 25,
        }),
    );
    const second = requests.at(1);
    expect(second?.url.pathname).toBe(
      "/v1.0/drives/b!drive/items/01PARENT/children",
    );
    expect(second?.url.searchParams.get("$skiptoken")).toBe("NEXT");
  });

  test("the root folder lists the drive's top level", async () => {
    const requests: RecordedRequest[] = [];
    await withOutboundTestFetch(
      graphFetch(() => Response.json({ value: [] }), requests),
      async () =>
        await listSharepointChildren({
          graphAccess,
          driveId: "b!drive",
          itemId: SHAREPOINT_ROOT_ITEM_ID,
          cursor: null,
          limit: 10,
        }),
    );
    expect(requests.at(0)?.url.pathname).toBe(
      "/v1.0/drives/b!drive/root/children",
    );
  });

  test("a search lists sites, no search lists followed sites", async () => {
    const requests: RecordedRequest[] = [];
    const site = {
      id: "contoso.sharepoint.com,1,2",
      displayName: "Litigation",
      webUrl: "https://contoso.sharepoint.com/sites/litigation",
    };
    const fake = graphFetch(() => Response.json({ value: [site] }), requests);
    const searched = await withOutboundTestFetch(fake, async () =>
      listSharepointSites({
        graphAccess,
        search: "litigation",
        cursor: null,
      }),
    );
    await withOutboundTestFetch(fake, async () =>
      listSharepointSites({
        graphAccess,
        search: null,
        cursor: null,
      }),
    );

    expect(requests.at(0)?.url.pathname).toBe("/v1.0/sites");
    expect(requests.at(0)?.url.searchParams.get("search")).toBe("litigation");
    expect(requests.at(1)?.url.pathname).toBe("/v1.0/me/followedSites");
    expect(searched.unwrap().items).toEqual([
      {
        id: "contoso.sharepoint.com,1,2",
        name: "Litigation",
        webUrl: "https://contoso.sharepoint.com/sites/litigation",
      },
    ]);
  });

  test("Graph throttling reaches the caller as a retryable 429", async () => {
    const result = await withOutboundTestFetch(
      graphFetch(
        () =>
          new Response("{}", { status: 429, headers: { "Retry-After": "4" } }),
        [],
      ),
      async () =>
        await listSharepointChildren({
          graphAccess,
          driveId: "b!drive",
          itemId: SHAREPOINT_ROOT_ITEM_ID,
          cursor: null,
          limit: 10,
        }),
    );
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(HandlerError.is(result.error) && result.error).toMatchObject({
        status: 429,
        retryAfterMs: 4000,
      });
    }
  });

  test("a body that is not a Graph collection is an upstream error, not an empty page", async () => {
    const result = await withOutboundTestFetch(
      graphFetch(() => Response.json({ error: "nope" }), []),
      async () =>
        await listSharepointChildren({
          graphAccess,
          driveId: "b!drive",
          itemId: SHAREPOINT_ROOT_ITEM_ID,
          cursor: null,
          limit: 10,
        }),
    );
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(HandlerError.is(result.error) && result.error.status).toBe(502);
    }
  });
});

describe("downloading a file", () => {
  const download = async (respond: (url: URL) => Response, maxBytes = 1024) => {
    const requests: RecordedRequest[] = [];
    const result = await withOutboundTestFetch(
      graphFetch(respond, requests),
      async () =>
        await downloadSharepointFile({
          graphAccess,
          driveId: "b!drive",
          itemId: "01FILE",
          maxBytes,
        }),
    );
    return { requests, result };
  };

  test("follows Graph's redirect without sending the bearer token on", async () => {
    const { requests, result } = await download((url) =>
      url.hostname === "graph.microsoft.com"
        ? new Response(null, {
            status: 302,
            headers: {
              Location:
                "https://contoso.sharepoint.com/download.aspx?tempauth=x",
            },
          })
        : new Response("file bytes"),
    );

    expect(new TextDecoder().decode(result.unwrap())).toBe("file bytes");
    expect(
      requests.map(({ url, authorization }) => [url.host, authorization]),
    ).toEqual([
      ["graph.microsoft.com", "Bearer graph-access-token"],
      ["contoso.sharepoint.com", null],
    ]);
    expect(requests.at(0)?.url.pathname).toBe(
      "/v1.0/drives/b!drive/items/01FILE/content",
    );
  });

  test("follows a download link only over HTTPS to a Microsoft file host", async () => {
    for (const location of [
      "http://contoso.sharepoint.com/download.aspx",
      "https://contoso.sharepoint.com:8443/download.aspx",
      "https://evil.example/download.aspx",
      "https://user:secret@contoso.sharepoint.com/download.aspx",
      "https://contoso.sharepoint.com./download.aspx",
      "https://sharepoint.com.evil.example/download.aspx",
      "https://169.254.169.254/latest/meta-data",
      "not a url",
    ]) {
      const { requests, result } = await download(
        () =>
          new Response(null, {
            status: 302,
            headers: { Location: location },
          }),
      );
      expect({ location, refused: Result.isError(result) }).toEqual({
        location,
        refused: true,
      });
      expect(requests).toHaveLength(1);
    }
  });

  test("follows a signed link longer than the usual URL length", async () => {
    const location = `https://contoso.sharepoint.com/download.aspx?tempauth=${"x".repeat(4096)}`;
    const { requests, result } = await download((url) =>
      url.hostname === "graph.microsoft.com"
        ? new Response(null, { status: 302, headers: { Location: location } })
        : new Response("file bytes"),
    );

    expect(new TextDecoder().decode(result.unwrap())).toBe("file bytes");
    expect(requests.at(1)?.url.toString()).toBe(location);
  });

  test("a body over the size limit fails instead of truncating", async () => {
    const { result } = await download(
      () => new Response(new Uint8Array(2048)),
      1024,
    );
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(HandlerError.is(result.error) && result.error.code).toBe(
        SHAREPOINT_REFUSAL_CODE.fileTooLarge,
      );
    }
  });

  test("a refusal from the file host fails the file but not the Microsoft grant", async () => {
    const { result } = await download((url) =>
      url.hostname === "graph.microsoft.com"
        ? new Response(null, {
            status: 302,
            headers: {
              Location:
                "https://contoso.sharepoint.com/download.aspx?tempauth=x",
            },
          })
        : new Response(null, { status: 401 }),
    );
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(HandlerError.is(result.error) && result.error.status).toBe(502);
    }
  });

  test("a 401 from Graph itself asks for a reconnect when the grant cannot be renewed", async () => {
    const { result } = await download(
      () => new Response(null, { status: 401 }),
    );
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(
        GraphAccessRefused.is(result.error) && result.error.refusal.code,
      ).toBe(SHAREPOINT_REFUSAL_CODE.reconnectRequired);
    }
  });
});

const accountResponse = async (
  status: number,
  body: string,
): ReturnType<typeof safeOutboundFetchBytes> =>
  await Promise.resolve(
    Result.ok({
      body: new TextEncoder().encode(body).buffer,
      headers: new Headers(),
      ok: status >= 200 && status < 300,
      status,
    }),
  );

test("the account label read uses pinned outbound transport and a byte ceiling", async () => {
  const limits: (number | undefined)[] = [];
  const fetchBytes: typeof safeOutboundFetchBytes = async (input) => {
    limits.push(input.maxBytes);
    expect(input.redirect).toBe("error");
    expect(input.timeoutMs).toBe(10_000);
    const url = new URL(input.url);
    expect(url.hostname).toBe("graph.microsoft.com");
    expect(url.pathname).toBe("/v1.0/me");
    return await accountResponse(
      200,
      JSON.stringify({ userPrincipalName: "person@example.test" }),
    );
  };
  expect(
    await fetchAccountLabel({
      accessToken: "access-token",
      fetchBytes,
      permit: grantThirdPartyOutboundPermit(),
    }),
  ).toEqual(Result.ok("person@example.test"));
  expect(limits).toEqual([64 * 1024]);
});

test("an optional account label failure is observed without exposing its provider detail", async () => {
  const logs = installRecordingLogger();
  try {
    const label = await fetchAccountLabel({
      accessToken: "access-token",
      permit: grantThirdPartyOutboundPermit(),
      fetchBytes: async () =>
        Result.err(
          new SafeOutboundFetchError({ message: "private provider detail" }),
        ),
    });
    expect(Result.isError(label)).toBe(true);
    expect(logs.records.map(({ message }) => message)).toContain(
      "sharepoint.account_label_lookup_failed",
    );
    expect(JSON.stringify(logs.records)).not.toContain(
      "private provider detail",
    );
  } finally {
    logs.restore();
  }
});

test("an invalid account payload does not enter telemetry or error causes", async () => {
  const privateText = "privileged-account-label";
  const logs = installRecordingLogger();
  try {
    const label = await fetchAccountLabel({
      accessToken: "access-token",
      permit: grantThirdPartyOutboundPermit(),
      fetchBytes: async () =>
        await accountResponse(200, `{"userPrincipalName":"${privateText}"`),
    });
    expect(Result.isError(label)).toBe(true);
    if (Result.isError(label)) {
      expect(JSON.stringify(label.error)).not.toContain(privateText);
    }
    expect(JSON.stringify(logs.records)).not.toContain(privateText);
  } finally {
    logs.restore();
  }
});

test("account label refusals distinguish availability, credentials and request errors", async () => {
  for (const { status, reason } of [
    { status: 429, reason: "upstream_unavailable" },
    { status: 503, reason: "upstream_unavailable" },
    { status: 401, reason: "provider_credentials_rejected" },
    { status: 403, reason: "provider_credentials_rejected" },
    { status: 400, reason: "provider_request_rejected" },
  ] as const satisfies readonly { status: number; reason: FailureReason }[]) {
    const result = await fetchAccountLabel({
      accessToken: "access-token",
      permit: grantThirdPartyOutboundPermit(),
      fetchBytes: async () => await accountResponse(status, ""),
    });
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(readFailureBrand(result.error)?.reason).toBe(reason);
    }
  }
});

describe("reading a drive item only if it changed", () => {
  const read = async (respond: () => Response) => {
    const sent: Headers[] = [];
    const urls: URL[] = [];
    const result = await withOutboundTestFetch(
      Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          urls.push(new URL(input instanceof Request ? input.url : input));
          sent.push(new Headers(init?.headers));
          return await Promise.resolve(respond());
        },
        { preconnect: globalThis.fetch.preconnect },
      ),
      async () =>
        await getSharepointDriveItemIfChanged({
          graphAccess,
          driveId: "b!drive",
          itemId: "01FILE",
          ifNoneMatch: '"{B},2"',
        }),
    );
    return { result, sent, urls };
  };

  test("sends the known ETag and reads a 304 as unchanged", async () => {
    const { result, sent, urls } = await read(
      () => new Response(null, { status: 304 }),
    );
    expect(result.unwrap()).toEqual({ type: DRIVE_ITEM_READ.notModified });
    expect(sent.at(0)?.get("if-none-match")).toBe('"{B},2"');
    expect(sent.at(0)?.get("authorization")).toBe("Bearer graph-access-token");
    expect(urls.at(0)?.pathname).toBe("/v1.0/drives/b!drive/items/01FILE");
    expect(urls.at(0)?.searchParams.get("$select")).toContain("cTag");
  });

  test("a changed item comes back with both tags", async () => {
    const { result } = await read(() =>
      Response.json({ ...file, eTag: '"{B},3"', cTag: '"c:{B},3"' }),
    );
    expect(result.unwrap()).toMatchObject({
      type: DRIVE_ITEM_READ.current,
      item: { id: "01FILE", eTag: '"{B},3"', cTag: '"c:{B},3"' },
    });
  });

  test("throttling keeps a Retry-After longer than a request would wait", async () => {
    const { result } = await read(
      () =>
        new Response(null, { status: 429, headers: { "Retry-After": "900" } }),
    );
    expect(Result.isError(result)).toBe(true);
    if (Result.isError(result)) {
      expect(result.error).toMatchObject({
        code: SHAREPOINT_REFUSAL_CODE.throttled,
        retryAfterMs: 900_000,
      });
    }
  });
});
