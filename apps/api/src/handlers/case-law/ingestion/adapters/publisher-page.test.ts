import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  PublisherPageError,
  readPublisherBytesPage,
  readPublisherTextPage,
  validatePublisherPage,
} from "@stll/case-law-adapters/publisher-page";
import { ADAPTER_PUBLISHER_GATES } from "@stll/case-law-adapters/publisher-policy";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  checkDocumentResponse,
  checkPublisherResponse,
  CONSECUTIVE_DOCUMENT_REFUSALS,
  createDocumentReadSequence,
} from "@stll/case-law-ingestion-core/publisher-page";
import { ZipArchive } from "@stll/docx-core/zip";

import {
  registerSharedPublisherGate,
  withPublisherGateFixture,
} from "@/api/handlers/case-law/ingestion/adapters/publisher-request-gate";
import { ingestionStopKindOf } from "@/api/lib/errors/tagged-errors";
import { failureSink, gradeFailure } from "@/api/lib/observability/failure";
import { readEvidence } from "@/api/lib/observability/failure-evidence";
import { rejectionOf } from "@/api/tests/helpers/case-law-adapter-test-utils";
import { publisherGateRedisFixture } from "@/api/tests/helpers/publisher-gate-redis-fixture";

registerSharedPublisherGate();

const context = {
  adapterKey: "cz-regional",
  cursor: "2026-01-01:0",
  isEmpty: () => false,
};

const pageError = (result: Result<unknown, PublisherPageError>) =>
  result.isErr() ? result.error : panic("Expected a publisher page error");

describe("publisher response failure grading inputs", () => {
  const expected = {
    "too-small": "source_unreachable",
    "content-type": "source_unreachable",
    interstitial: "publisher_refusal",
    [CONSECUTIVE_DOCUMENT_REFUSALS]: "publisher_refusal",
    "relayed-refusal": "publisher_refusal",
    "unexpected-format": "source_unreachable",
    "invalid-syntax": "adapter_error",
    "invalid-shape": "adapter_error",
  } as const satisfies Record<PublisherPageError["reason"], string>;
  const reasons = [
    "too-small",
    "content-type",
    "interstitial",
    CONSECUTIVE_DOCUMENT_REFUSALS,
    "relayed-refusal",
    "unexpected-format",
    "invalid-syntax",
    "invalid-shape",
  ] as const satisfies readonly PublisherPageError["reason"][];
  const grades = {
    source_unreachable: "transient",
    publisher_refusal: "anticipated",
    adapter_error: "defect",
  } as const;
  const missingContent = () =>
    Result.err({ type: "expected-content-missing" } as const);
  const evidence = {
    "too-small": () =>
      readPublisherTextPage({ ...context, body: "", inspect: missingContent }),
    "content-type": () =>
      validatePublisherPage({
        ...context,
        body: "<html></html>",
        expectation: { kind: "json" },
      }),
    interstitial: () =>
      readPublisherTextPage({
        ...context,
        body: "{}",
        headers: new Headers({ "retry-after": "5" }),
        inspect: missingContent,
      }),
    [CONSECUTIVE_DOCUMENT_REFUSALS]: async () => {
      const now = () => 1_800_000_000_000;
      const store = publisherGateRedisFixture(now);
      return await withPublisherGateFixture(
        {
          redis: () => store.redis,
          now,
          sleep: async () => await Promise.resolve(),
        },
        async () => {
          const key = ADAPTER_KEYS.CZ_REGIONAL;
          const read = createDocumentReadSequence(key);
          let id = 0;
          const refused = async () =>
            await checkDocumentResponse(
              async () => new Response(null, { status: 403 }),
              {
                gate: ADAPTER_PUBLISHER_GATES[key],
                target: `https://example.com/${id++}`,
                request: {},
              },
            );
          await read(refused);
          const error = await rejectionOf(read(refused));
          if (!(error instanceof PublisherPageError)) {
            panic("Expected consecutive document refusals");
          }
          return Result.err(error);
        },
      );
    },
    "relayed-refusal": () =>
      readPublisherTextPage({
        ...context,
        body: "{}",
        inspect: () =>
          Result.err({ type: "relay-envelope", refusalEvidence: "documented" }),
      }),
    "unexpected-format": () =>
      readPublisherTextPage({
        ...context,
        body: "<h1>Przerwa techniczna</h1>",
        inspect: missingContent,
      }),
    "invalid-syntax": () =>
      validatePublisherPage({
        ...context,
        body: "{",
        expectation: { kind: "json" },
      }),
    "invalid-shape": () =>
      readPublisherTextPage({
        ...context,
        body: "{}",
        inspect: () => Result.err({ type: "expected-content-invalid" }),
      }),
  } satisfies Record<
    PublisherPageError["reason"],
    () =>
      | Result<unknown, PublisherPageError>
      | Promise<Result<unknown, PublisherPageError>>
  >;

  test("covers every publisher response rejection", () => {
    expect(Object.keys(expected).toSorted()).toEqual([...reasons].toSorted());
  });

  for (const reason of reasons) {
    test(`classifies ${reason} without losing the publisher outcome`, async () => {
      const error = pageError(await evidence[reason]());
      expect(error.reason).toBe(reason);
      expect(error.stopKind).toBe(expected[reason]);
      expect(
        gradeFailure(
          readEvidence(error),
          failureSink({ event: "publisher.page.test", expected: [] }),
        ).grade,
      ).toBe(grades[expected[reason]]);
      expect(ingestionStopKindOf(new Error("Wrapped", { cause: error }))).toBe(
        expected[reason],
      );
    });
  }
});

for (const { label, first, second, stops } of [
  {
    label: "two byte ranges of one file",
    first: { headers: { Range: "bytes=0-999" } },
    second: { headers: { Range: "bytes=1000-1999" } },
    stops: true,
  },
  {
    label: "one byte range asked for twice",
    first: { headers: { Range: "bytes=0-999" } },
    second: { headers: new Headers({ range: "bytes=0-999" }) },
    stops: false,
  },
  {
    label: "two form bodies",
    first: { body: new URLSearchParams({ id: "1" }) },
    second: { body: new URLSearchParams({ id: "2" }) },
    stops: true,
  },
]) {
  test(`${label} count as ${stops ? "two documents" : "one document"}`, async () => {
    const now = () => 1_800_000_000_000;
    const store = publisherGateRedisFixture(now);
    await withPublisherGateFixture(
      {
        redis: () => store.redis,
        now,
        sleep: async () => await Promise.resolve(),
      },
      async () => {
        const key = ADAPTER_KEYS.PL_NSA;
        const read = createDocumentReadSequence(key);
        const refused = (request: typeof first | typeof second) => async () =>
          await checkDocumentResponse(
            async () => new Response(null, { status: 451 }),
            {
              gate: ADAPTER_PUBLISHER_GATES[key],
              target: "https://example.com/shard",
              request,
            },
          );
        await read(refused(first));
        if (stops) {
          expect(await rejectionOf(read(refused(second)))).toBeInstanceOf(
            PublisherPageError,
          );
        } else {
          expect((await read(refused(second))).status).toBe(451);
        }
      },
    );
  });
}

describe("publisher response contracts", () => {
  const cases = [
    { name: "empty body", body: "", kind: "json", reason: "too-small" },
    {
      name: "whitespace HTML",
      body: " \n\t ",
      kind: "html",
      reason: "too-small",
    },
    {
      name: "declared floor",
      body: "{}",
      kind: "json",
      minBytes: 3,
      reason: "too-small",
    },
    {
      name: "HTML in JSON",
      body: "<html><form></form></html>",
      kind: "json",
      reason: "content-type",
    },
    {
      name: "maintenance HTML in JSON",
      body: "<html><body><h1>Service temporarily unavailable</h1></body></html>",
      headers: new Headers({ "content-type": "text/html" }),
      kind: "json",
      reason: "content-type",
      stopKind: "source_unreachable",
    },
    {
      name: "HTML in XML",
      body: "<html><script></script></html>",
      kind: "xml",
      reason: "content-type",
    },
    {
      name: "wrong declared MIME",
      body: "{}",
      kind: "json",
      headers: new Headers({ "content-type": "text/html" }),
      reason: "content-type",
    },
    {
      name: "rate limit header",
      body: '{"error":"temporarily withheld"}',
      kind: "json",
      shape: (value: unknown) => Array.isArray(value),
      headers: new Headers({ "retry-after": "5" }),
      reason: "interstitial",
    },
    {
      name: "rate limit header with empty body",
      body: "",
      kind: "json",
      headers: new Headers({ "retry-after": "5" }),
      reason: "interstitial",
      stopKind: "publisher_refusal",
    },
    {
      name: "rate limit header with wrong MIME",
      body: "<html>Rate limited</html>",
      kind: "json",
      headers: new Headers({
        "retry-after": "5",
        "content-type": "text/html",
      }),
      reason: "interstitial",
      stopKind: "publisher_refusal",
    },
    {
      name: "meta redirect",
      body: '<html><head><meta http-equiv="REFRESH" content="0;url=/login"></head><body>redirect</body></html>',
      kind: "html",
      reason: "interstitial",
    },
    {
      name: "form only",
      body: "<html><body><form><input></form></body></html>",
      kind: "html",
      reason: "interstitial",
    },
    {
      name: "script only",
      body: "<script>location.reload()</script>",
      kind: "html",
      reason: "interstitial",
    },
    {
      name: "login form",
      body: '<h1>Access</h1><form><input type="password"></form>',
      kind: "html",
      reason: "interstitial",
    },
    {
      name: "truncated JSON",
      body: '{"items":[',
      kind: "json",
      reason: "invalid-syntax",
    },
    {
      name: "truncated JSON with an HTML content type",
      body: '{"items":[',
      headers: new Headers({ "content-type": "text/html" }),
      kind: "json",
      reason: "invalid-syntax",
    },
    {
      name: "missing listing field",
      body: "{}",
      kind: "json",
      shape: (value: unknown) => Array.isArray(value),
      reason: "invalid-shape",
    },
    {
      name: "wrong JSON shape with an HTML content type",
      body: "{}",
      kind: "json",
      shape: Array.isArray,
      headers: new Headers({ "content-type": "text/html" }),
      reason: "invalid-shape",
    },
    {
      name: "truncated XML",
      body: "<root><row>",
      kind: "xml",
      reason: "invalid-syntax",
    },
    {
      name: "mismatched XML children",
      body: "<root><row></root>",
      kind: "xml",
      reason: "invalid-syntax",
    },
    {
      name: "missing PDF marker",
      body: "document",
      kind: "pdf",
      reason: "invalid-syntax",
    },
    {
      name: "truncated PDF",
      body: "%PDF-1.7",
      kind: "pdf",
      reason: "invalid-syntax",
    },
    {
      name: "invalid ZIP",
      body: new Uint8Array(22),
      kind: "zip",
      reason: "invalid-syntax",
    },
    {
      name: "truncated ZIP",
      body: new Uint8Array([0x50, 0x4b, 3, 4]),
      kind: "zip",
      reason: "invalid-syntax",
    },
  ] as const;
  for (const fixture of cases) {
    test(`rejects ${fixture.name} with a typed reason`, () => {
      const result = validatePublisherPage({
        ...context,
        body: fixture.body,
        expectation: {
          kind: fixture.kind,
          ...("minBytes" in fixture ? { minBytes: fixture.minBytes } : {}),
          ...("shape" in fixture ? { shape: fixture.shape } : {}),
        },
        ...("headers" in fixture ? { headers: fixture.headers } : {}),
      });
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error).toBeInstanceOf(PublisherPageError);
        const { adapterKey, cursor, reason, stopKind } = result.error;
        expect({
          adapterKey,
          cursor,
          reason,
          ...("stopKind" in fixture ? { stopKind } : {}),
        }).toEqual({
          adapterKey: context.adapterKey,
          cursor: context.cursor,
          reason: fixture.reason,
          ...("stopKind" in fixture ? { stopKind: fixture.stopKind } : {}),
        });
      }
    });
  }
  test("accepts small valid bodies and structured MIME suffixes", () => {
    expect(
      validatePublisherPage({
        ...context,
        body: "[]",
        expectation: { kind: "json", shape: Array.isArray },
      }).unwrap(),
    ).toEqual([]);
    expect(
      validatePublisherPage({
        ...context,
        body: "{}",
        headers: new Headers({
          "content-type": "application/problem+json; charset=utf-8",
        }),
        expectation: { kind: "json" },
      }).unwrap(),
    ).toEqual({});
    expect(
      validatePublisherPage({
        ...context,
        body: "<r/>",
        expectation: { kind: "xml" },
      }).unwrap(),
    ).toBe("<r/>");
    expect(
      validatePublisherPage({
        ...context,
        body: "<p>x</p>",
        expectation: { kind: "html" },
      }).unwrap(),
    ).toBe("<p>x</p>");
    expect(
      validatePublisherPage({
        ...context,
        body: "<form><table><tr><td>1</td></tr></table></form>",
        expectation: { kind: "html" },
      }).unwrap(),
    ).toBe("<form><table><tr><td>1</td></tr></table></form>");
    expect(
      validatePublisherPage({
        ...context,
        body: "%PDF-1.7\n%%EOF\n",
        expectation: { kind: "pdf" },
      }).unwrap(),
    ).toBe("%PDF-1.7\n%%EOF\n");
  });
  test("accepts a complete publisher archive", async () => {
    const zip = new ZipArchive();
    zip.set("decision.xml", "<r/>");
    const bytes = await zip.generate({ compression: "store" });
    expect(
      validatePublisherPage({
        ...context,
        body: bytes,
        expectation: { kind: "zip" },
      }).unwrap(),
    ).toBe(bytes);
  });
});

test("inherited publisher failures preserve their finite rejection reason", () => {
  for (const [reason, failureReason] of [
    ["too-small", "upstream_unavailable"],
    ["invalid-shape", "tagged_failure"],
  ] as const) {
    const error = pageError(
      readPublisherTextPage({
        ...context,
        body: reason === "too-small" ? "" : "{}",
        inspect: () => Result.err({ type: "expected-content-invalid" }),
      }),
    );
    expect(readEvidence(error).nodes.at(0)?.discriminators).toEqual({
      reason,
      failureReason,
    });
  }
});

/**
 * The block page an Imperva-fronted publisher served an automated client, as
 * served apart from its incident identifiers and the client address.
 */
const IMPERVA_BLOCK_PAGE =
  '<html style="height:100%"><head><META NAME="ROBOTS" CONTENT="NOINDEX, NOFOLLOW">' +
  '<meta name="format-detection" content="telephone=no"><meta name="viewport" content="initial-scale=1.0">' +
  '<meta http-equiv="X-UA-Compatible" content="IE=edge,chrome=1">' +
  '<script type="text/javascript" src="/_Incapsula_Resource?SWJIYLWA=0"></script></head>' +
  '<body style="margin:0px;height:100%"><iframe id="main-iframe" src="/_Incapsula_Resource?CWUDNSAI=23&incident_id=0-0&edet=15" ' +
  'frameborder=0 width="100%" height="100%" marginheight="0px" marginwidth="0px">' +
  "Request unsuccessful. Incapsula incident ID: 0-0</iframe></body></html>";

describe("a bot-management challenge in place of the publisher", () => {
  test.each([
    ...[
      "Request Rejected",
      "Access Denied",
      "Too Many Requests",
      "Attention Required",
      "Just a moment...",
    ].map((title) => `<title>${title}</title>`),
    "<TITLE lang='en'>  request\n REJECTED </TITLE>",
  ])(
    "a whole refusal title takes precedence over article markup for %s",
    (title) => {
      const body = `<html><head>${title}</head></html>`;
      const decision = { ruling: body };
      const html = `<html><head>${title}</head><body><article>Request Rejected</article></body></html>`;
      expect(
        validatePublisherPage({
          ...context,
          body: JSON.stringify(decision),
          expectation: { kind: "json" },
        }).unwrap(),
      ).toEqual(decision);
      // Support pages can wrap their refusal message in an article too.
      expect(
        pageError(
          validatePublisherPage({
            ...context,
            body: html,
            expectation: {
              kind: "html",
              shape: (value) =>
                typeof value === "string" && value.includes("<article>"),
            },
          }),
        ),
      ).toMatchObject({ stopKind: "publisher_refusal" });
      const missing = (text: string) =>
        pageError(
          readPublisherTextPage({
            ...context,
            body: text,
            inspect: () => Result.err({ type: "body-did-not-parse" }),
          }),
        );
      expect(missing("<p>Request Rejected</p>").reason).toBe(
        "unexpected-format",
      );
      expect(missing("<title>Request Rejected in part</title>").reason).toBe(
        "unexpected-format",
      );
      expect(missing(body)).toMatchObject({
        reason: "interstitial",
        stopKind: "publisher_refusal",
      });
    },
  );

  test("is the publisher refusing, where JSON was asked for", () => {
    const result = validatePublisherPage({
      ...context,
      body: IMPERVA_BLOCK_PAGE,
      headers: new Headers({ "content-type": "text/html" }),
      expectation: { kind: "json" },
    });

    // Read by its content type alone it was an unreachable source.
    expect(result.isErr() && result.error).toMatchObject({
      reason: "interstitial",
      stopKind: "publisher_refusal",
    });
  });

  test("is never a page, where HTML was asked for", () => {
    // It has visible text, so nothing else here would tell it from a page.
    const result = validatePublisherPage({
      ...context,
      body: IMPERVA_BLOCK_PAGE,
      headers: new Headers({ "content-type": "text/html" }),
      expectation: { kind: "html" },
    });

    expect(result.isErr() && result.error).toMatchObject({
      reason: "interstitial",
      stopKind: "publisher_refusal",
    });
  });

  test.each([
    ["cloudflare", new Headers({ "cf-mitigated": "challenge" })],
    ["aws-waf", new Headers({ "x-amzn-waf-action": "captcha" })],
  ] as const)("%s says so in a header", (vendor, headers) => {
    for (const result of [
      readPublisherTextPage({
        ...context,
        body: "",
        headers,
        inspect: Result.ok,
      }),
      readPublisherBytesPage({
        ...context,
        body: new Uint8Array(),
        headers,
        inspect: Result.ok,
      }),
    ]) {
      expect(pageError(result)).toMatchObject({
        classification: "refusal",
        message: expect.stringContaining(vendor),
      });
    }
  });

  test.each([
    ["imperva", IMPERVA_BLOCK_PAGE],
    [
      "cloudflare",
      '<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script>',
    ],
    ["aws-waf", "<script>AwsWafIntegration.checkForceRefresh()</script>"],
    [
      "datadome",
      '<iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>',
    ],
  ] as const)("%s is known by its challenge page", (vendor, body) => {
    expect(
      pageError(
        readPublisherTextPage({
          ...context,
          body,
          inspect: () => Result.err({ type: "expected-content-missing" }),
        }),
      ),
    ).toMatchObject({
      classification: "refusal",
      message: expect.stringContaining(vendor),
    });
  });

  test("a published page that quotes a marker is still the publisher's", () => {
    const page = `<html><body><p>${"Text of the decision. ".repeat(4000)}</p><p>_Incapsula_Resource</p></body></html>`;

    expect(
      validatePublisherPage({
        ...context,
        body: page,
        expectation: { kind: "html" },
      }).isOk(),
    ).toBe(true);
  });

  test("an expected page is retained with a vendor marker, login and refresh hints", () => {
    const body =
      '<html><head><meta http-equiv="refresh" content="30"><script src="/_Incapsula_Resource"></script></head><body><form><input type="password"></form><article>Published decision</article></body></html>';
    expect(
      readPublisherTextPage({
        ...context,
        body,
        headers: new Headers({ "retry-after": "30" }),
        httpStatus: 200,
        inspect: () => Result.ok({ title: "Published decision" }),
      }).unwrap(),
    ).toEqual({ title: "Published decision" });
  });

  test.each([
    ["[]", true],
    ['[{"id":1}]', false],
  ] as const)("Retry-After checks whether %s is empty", (body, empty) => {
    const result = validatePublisherPage({
      ...context,
      body,
      headers: new Headers({ "retry-after": "30" }),
      httpStatus: 200,
      isEmpty: (value) => Array.isArray(value) && value.length === 0,
      expectation: {
        kind: "json",
        shape: Array.isArray,
      },
    });
    if (empty) {
      expect(pageError(result).classification).toBe("refusal");
    } else {
      expect(result.unwrap()).toEqual([{ id: 1 }]);
    }
  });

  test("a challenge header vetoes validated content before inspection", () => {
    expect(
      pageError(
        readPublisherTextPage({
          ...context,
          body: '[{"id":1}]',
          headers: new Headers({ "cf-mitigated": "challenge" }),
          httpStatus: 200,
          inspect: () => panic("The challenge header must veto inspection"),
        }),
      ).classification,
    ).toBe("refusal");
  });

  test("a header-only challenge takes precedence over an empty-body fallback", () => {
    const result = readPublisherTextPage({
      ...context,
      body: "",
      emptyBody: "inspect",
      headers: new Headers({ "cf-mitigated": "challenge" }),
      inspect: () => Result.ok([]),
      isEmpty: (value) => value.length === 0,
    });
    expect(pageError(result).classification).toBe("refusal");
  });

  test("the publisher's own answers carry no challenge", () => {
    const json = '{"data":[{"quotedText":"_Incapsula_Resource"}]}';
    const html = "<html><body><p>_Incapsula_Resource</p></body></html>";
    expect(
      readPublisherTextPage({
        ...context,
        body: json,
        inspect: Result.ok,
      }).unwrap(),
    ).toBe(json);
    expect(
      readPublisherTextPage({
        ...context,
        body: html,
        headers: new Headers({ "x-iinfo": "0-0-0 0NNN RT(0 0)" }),
        inspect: Result.ok,
      }).unwrap(),
    ).toBe(html);
  });
});

test("a refusal title precedes permissive inspection even on large pages", () => {
  const body = `<head><title>Request Rejected</title></head><body>${" ".repeat(65_536)}</body>`;
  for (const result of [
    readPublisherTextPage({ ...context, body, inspect: Result.ok }),
    readPublisherBytesPage({
      ...context,
      body: new TextEncoder().encode(body),
      inspect: Result.ok,
    }),
  ]) {
    expect(pageError(result)).toMatchObject({ stopKind: "publisher_refusal" });
  }
});

test.each([
  "<html><head><title>Judgment: Request Rejected in part</title></head><body>Request Rejected</body></html>",
  "<html><head><title>Judgment</title></head><body><title>Request Rejected</title></body></html>",
  "<body><p>The decision quotes &lt;title&gt;Request Rejected&lt;/title&gt;</p></body>",
])("a quoted refusal stays in a decision: %s", (body) => {
  expect(
    readPublisherTextPage({ ...context, body, inspect: Result.ok }).unwrap(),
  ).toBe(body);
});

test("a paragraph alone cannot establish legal content under a refusal title", () => {
  expect(
    pageError(
      validatePublisherPage({
        ...context,
        body: "<head><title>Request Rejected</title></head><body><p>Request Rejected</p></body>",
        expectation: {
          kind: "html",
          shape: (value) => typeof value === "string" && value.includes("<p>"),
        },
      }),
    ),
  ).toMatchObject({ stopKind: "publisher_refusal" });
});

test.each(["document", "part"] as const)(
  "a challenge overrides %s scope before inspection",
  (scope) => {
    for (const [headers, body] of [
      [new Headers(), IMPERVA_BLOCK_PAGE],
      [new Headers(), '<iframe src="/_Incapsula_Resource"></iframe>'],
      [
        new Headers(),
        '<iframe src="/cdn-cgi/challenge-platform/frame"></iframe>',
      ],
      [
        new Headers(),
        '<script src="/cdn-cgi/challenge-platform/h/orchestrate/x"></script>',
      ],
      [
        new Headers(),
        '<script src="/cdn-cgi/challenge-platform/chl_page"></script>',
      ],
      [
        new Headers(),
        '<script src="https://geo.captcha-delivery.com/x"></script>',
      ],
      [new Headers(), "<script>window._cf_chl_opt = {}</script>"],
      [
        new Headers(),
        '<title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>',
      ],
      [
        new Headers(),
        '<article>Please wait</article><iframe src="https://geo.captcha-delivery.com/captcha/"></iframe>',
      ],
      [new Headers({ "cf-mitigated": "challenge" }), ""],
    ] as const) {
      expect(
        pageError(
          readPublisherTextPage({
            ...context,
            headers,
            body,
            refusalScope: scope,
            inspect: Result.ok,
          }),
        ),
      ).toMatchObject({ refusalScope: "source", classification: "refusal" });
    }
  },
);
test("recorded decisions can quote refusal titles", async () => {
  for (const name of ["html-383875", "html-lawbox-2099017"]) {
    const recorded = await Bun.file(
      new URL(
        `../parsers/courtlistener/__fixtures__/html/${name}.html`,
        import.meta.url,
      ),
    ).text();
    const body = `<html><body>${recorded}<p>Request Rejected, Access Denied, Too Many Requests, Attention Required, Just a moment...</p></body></html>`;
    expect(
      readPublisherTextPage({ ...context, body, inspect: Result.ok }).unwrap(),
    ).toBe(body);
  }
});

const PASSIVE_GUARD_SCRIPT =
  "<script>AwsWafIntegration.checkForceRefresh()</script>";
const LONG_HEAD = `<style>${"a{color:red}".repeat(6000)}</style>`;

test.each([
  {
    name: "words behind a long head",
    page: `<html><head>${PASSIVE_GUARD_SCRIPT}${LONG_HEAD}</head><body><p>The appeal is dismissed.</p></body></html>`,
  },
  {
    name: "a scanned page",
    page: `<html><head>${PASSIVE_GUARD_SCRIPT}</head><body><img src="/scan-1.png"></body></html>`,
  },
  {
    name: "a count in a hidden field",
    page: `<html><head>${PASSIVE_GUARD_SCRIPT}</head><body><input type="hidden" id="resultCounts" value="0"></body></html>`,
  },
  {
    name: "a frameset",
    page: `<html><head>${PASSIVE_GUARD_SCRIPT}</head><frameset cols="*"><frame src="/decision.html"></frameset></html>`,
  },
])("a guard script does not refuse $name", async ({ page }) => {
  const response = await checkPublisherResponse(
    ADAPTER_KEYS.CZ_REGIONAL,
    new Response(page),
  );
  expect(await response.text()).toBe(page);
});

test("a guard script beside nothing to read is refused", async () => {
  const refused = await Result.tryPromise(
    async () =>
      await checkPublisherResponse(
        ADAPTER_KEYS.CZ_REGIONAL,
        new Response(
          `<html><head>${PASSIVE_GUARD_SCRIPT}</head><body></body></html>`,
        ),
      ),
  );
  expect(refused.isErr()).toBe(true);
});

test.each([
  '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>',
  "<script>AwsWafIntegration.checkForceRefresh()</script>",
  '<script src="/_Incapsula_Resource"></script>',
])("a recorded decision survives passive markup %s", async (script) => {
  const recorded = await Bun.file(
    new URL(
      "../parsers/courtlistener/__fixtures__/html/html-383875.html",
      import.meta.url,
    ),
  ).text();
  const body = `<html><head>${script}</head><body>${recorded}</body></html>`;
  const response = await checkPublisherResponse(
    ADAPTER_KEYS.CZ_REGIONAL,
    new Response(body),
  );
  expect(await response.text()).toBe(body);
  const inspect = (html: string) =>
    html.includes('class="case_cite"')
      ? Result.ok(html)
      : Result.err({ type: "expected-content-missing" } as const);
  expect(readPublisherTextPage({ ...context, body, inspect }).unwrap()).toBe(
    body,
  );
  expect(
    pageError(
      readPublisherTextPage({
        ...context,
        body: script,
        inspect,
      }),
    ),
  ).toMatchObject({ classification: "refusal" });
  // A reader that takes any page still refuses one with no visible word.
  expect(
    pageError(
      readPublisherTextPage({
        ...context,
        body: `<html><head><title>Un instant</title>${script}</head><body></body></html>`,
        inspect: (html: string) => Result.ok(html),
      }),
    ),
  ).toMatchObject({ classification: "refusal" });
});
