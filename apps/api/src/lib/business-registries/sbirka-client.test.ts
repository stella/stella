import { panic, Result } from "better-result";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as fc from "fast-check";

import {
  isSbirkaAttachmentId,
  isSbirkaFilingId,
  type SbirkaError,
  type SbirkaRequest,
  type SbirkaResponse,
  sbirkaUnavailable,
} from "@stll/business-registries/sbirka";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  createSbirkaClient,
  createSbirkaTransport,
  type SbirkaSend,
} from "@/api/lib/business-registries/sbirka-access";
import {
  outboundRequests,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";

// Fixtures are synthetic pages in the register's markup: the company, its
// IČO, the filing references and the document identifiers are placeholders.
const fixtures = {
  search: "search-company.html",
  missing: "search-empty.html",
  listing: "filings-company.html",
  pdfDetail: "detail-pdf.html",
  xhtmlDetail: "detail-xhtml.html",
  unexpectedPage: "unexpected-page.html",
};

const fixture = async (name: keyof typeof fixtures): Promise<string> =>
  await Bun.file(
    new URL(
      `../../../../../packages/business-registries/src/sbirka/__fixtures__/${fixtures[name]}`,
      import.meta.url,
    ),
  ).text();

const ico = "99000008";
const subjectId = "10001";
const pdfId = "cz-sbirka:90000003:10001:70001";
const xhtmlId = "cz-sbirka:90000001:10001:70001";
const origin = "https://or.justice.cz";
const downloadPath = "/ias/content/download";
const pdfToken = "1".repeat(32);
const otherToken = "2".repeat(32);
const portalFileUrl = `${origin}${downloadPath}?id=${pdfToken}`;

type SentRequest = SbirkaRequest & { signal: AbortSignal };

/** Answer each request with the next response, its body read in full. */
const mockPortal = (...responses: Response[]) => {
  const requests: SentRequest[] = [];
  const send: SbirkaSend = async (request, signal) => {
    requests.push({ ...request, signal });
    const response = responses.shift() ?? new Response(null, { status: 500 });
    const body = new Uint8Array(await response.arrayBuffer());
    return Result.ok({
      status: response.status,
      headers: response.headers,
      body,
    } satisfies SbirkaResponse);
  };
  return { requests, send };
};

const errorOf = <T>(outcome: Result<T, SbirkaError>): SbirkaError =>
  outcome.isErr()
    ? outcome.error
    : panic("Expected a typed Czech register error");

const setup = (...responses: Response[]) => {
  const { requests, send } = mockPortal(...responses);
  const reserved: (AbortSignal | undefined)[] = [];
  const cooldowns: number[] = [];
  const client = createSbirkaClient({
    sha256Hex,
    send,
    reserveRequest: async (signal) => {
      reserved.push(signal);
      return { allowed: true };
    },
    onBlocked: async (seconds) => {
      cooldowns.push(seconds);
      return Result.ok(undefined);
    },
  });
  return { client, reserved, cooldowns, requests };
};

test("lists the matched Czech company, preserving filing types, dates, pages and sources", async () => {
  const { client, reserved, requests } = setup(
    new Response(await fixture("search")),
    new Response(await fixture("listing")),
  );
  expect((await client.findSubject("990 00 008")).unwrap()).toBe(subjectId);
  const rows = (await client.listFilings(subjectId)).unwrap();
  expect(rows).toHaveLength(3);
  const annualReport = rows.find((row) => row.id === xhtmlId);
  expect(annualReport).toEqual({
    id: xhtmlId,
    reference: "B 99999/SL315/MSPH",
    types: [
      "účetní závěrka [2025]",
      "výroční zpráva [2025]",
      "zpráva o vztazích [2025]",
      "zpráva auditora [2025]",
    ],
    note: "ve formátu XHTML",
    createdOn: "2025-12-31",
    receivedOn: "2026-07-08",
    filedOn: "2026-07-13",
    pages: null,
    hasDigitalCopy: true,
    sourceUrl: `${origin}/ias/ui/vypis-sl-detail?dokument=90000001&subjektId=10001&spis=70001`,
  });
  expect(rows.find((row) => row.id === pdfId)).toMatchObject({
    types: ["notářský zápis [NZ 404/2026]", "stanovy společnosti"],
    note: null,
    receivedOn: null,
    pages: 43,
  });
  expect(rows.every((row) => isSbirkaFilingId(row.id))).toBe(true);
  expect(rows.map((row) => row.note)).toEqual([
    "ve formátu XHTML",
    "audit zahajovací rozvahy k 1.1.2026",
    null,
  ]);
  expect(requests.map(({ url }) => url.href)).toEqual([
    `${origin}/ias/ui/rejstrik-$firma?ico=${ico}`,
    `${origin}/ias/ui/vypis-sl-firma?subjektId=${subjectId}`,
  ]);
  expect(
    requests.map(({ timeoutMs, maxBytes }) => ({ timeoutMs, maxBytes })), // timeout under test
  ).toEqual([
    { timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 },
    { timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 },
  ]);
  expect(reserved).toEqual(requests.map(({ signal }) => signal));
  expect(reserved).toHaveLength(2);
});

test("distinguishes no company, no filings, and a filing without a digital copy", async () => {
  const listing = await fixture("listing");
  const noDigitalMarker = listing.replace(
    /<span class="i-16 hint i-document"[^>]*>[^<]*<\/span>/gu,
    "",
  );
  const emptyTable = listing.replace(/<tbody>.*<\/tbody>/su, "<tbody></tbody>");
  const detail = await fixture("pdfDetail");
  const unavailableContent = detail.replace(
    /<table>\s*<colgroup>.*?<\/table>/su,
    "",
  );

  const { client, requests } = setup(
    new Response(await fixture("missing")),
    new Response(emptyTable),
    new Response(noDigitalMarker),
    new Response(unavailableContent),
    new Response(
      '<table class="list"><thead><tr><th>Jiný sloupec</th></tr></thead></table>',
    ),
  );
  expect(errorOf(await client.findSubject(ico))).toMatchObject({
    _tag: "company_not_found",
  });
  expect(errorOf(await client.listFilings(subjectId))).toMatchObject({
    _tag: "no_filings",
  });
  const undigitized = (await client.listFilings(subjectId)).unwrap();
  expect(undigitized.map((row) => row.hasDigitalCopy)).toEqual([
    false,
    false,
    false,
  ]);
  expect(errorOf(await client.resolveFiling(pdfId))).toMatchObject({
    _tag: "no_digital_copy",
  });
  expect(errorOf(await client.listFilings(subjectId))).toMatchObject({
    _tag: "unreadable_page",
  });
  expect(requests).toHaveLength(5);
});

test("resolves all attachments and preserves attachment IDs when links are refreshed", async () => {
  const pdfDetail = await fixture("pdfDetail");
  const xhtmlDetail = await fixture("xhtmlDetail");
  const xhtmlLink =
    /<a href="\/ias\/content\/download\?id=[^"]*">.*?<\/a>/u.exec(
      xhtmlDetail,
    )?.[0] ?? panic("Expected an XHTML attachment link");
  const multiple = pdfDetail.replace(
    /(<a href="\/ias\/content\/download\?id=[^"]*">.*?<\/a>)/u,
    (pdfLink) =>
      `${pdfLink}<br>${xhtmlLink.replace(pdfToken, () => otherToken)}`,
  );
  const refreshed = multiple
    .replaceAll(pdfToken, () => "3".repeat(32))
    .replaceAll(otherToken, () => "4".repeat(32));
  const { client } = setup(new Response(multiple), new Response(refreshed));
  const first = (await client.resolveFiling(pdfId)).unwrap();
  const second = (await client.resolveFiling(pdfId)).unwrap();
  expect(first.sourceUrl).toContain("vypis-sl-detail?dokument=90000003");
  expect(first.reference).toBe("B 99999/SL311/MSPH");
  expect(first.attachments).toMatchObject([
    {
      filename:
        "PNZ 404-2026 - Lhotecká strojírna, a.s. - rozh. VH_stanovy - el.stej..pdf",
      pages: 43,
      advertisedSizeBytes: 263 * 1024,
      downloadUrl: portalFileUrl,
    },
    {
      filename: "99990000LHOTICE00042-2025-12-31-1-cs.xhtml",
      pages: null,
      advertisedSizeBytes: 29_243 * 1024,
      downloadUrl: `${origin}${downloadPath}?id=${otherToken}`,
    },
  ]);
  expect(second.attachments.map(({ id }) => id)).toEqual(
    first.attachments.map(({ id }) => id),
  );
  expect(second.attachments.map(({ downloadUrl }) => downloadUrl)).not.toEqual(
    first.attachments.map(({ downloadUrl }) => downloadUrl),
  );
  expect(second.attachments.every(({ id }) => isSbirkaAttachmentId(id))).toBe(
    true,
  );
});

test("applies Retry-After to refusals and pages without results", async () => {
  const { client, cooldowns, requests } = setup(
    new Response(null, { status: 403, headers: { "Retry-After": "123" } }),
    new Response(null, { status: 429 }),
    new Response(await fixture("unexpectedPage"), {
      headers: { "Retry-After": "180" },
    }),
  );
  for (const delay of [123, 60, 180]) {
    expect(errorOf(await client.findSubject(ico))).toMatchObject({
      _tag: "upstream_unavailable",
      retryAfterSeconds: delay,
    });
  }
  expect(cooldowns).toEqual([123, 60, 180]);
  expect(requests).toHaveLength(3);
});

const attachment = {
  id: `cz-sbirka-attachment:${"5".repeat(64)}`,
  filename: "výroční zpráva.xhtml",
  pages: null,
  advertisedSizeBytes: null,
  downloadUrl: portalFileUrl,
};

test("downloads the original XHTML bytes and hashes the validated file", async () => {
  const xml =
    '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Výroční zpráva</p></body></html>';
  const bytes = new TextEncoder().encode(xml);
  const digest =
    "4264a06cab09d8f992795e199d93e7a10f9d3a403295ad1a0822c322896cd0c6";
  const { client } = setup(
    new Response(bytes, {
      headers: { "Content-Type": "application/octet-stream" },
    }),
  );
  const downloaded = (await client.download(attachment, 1024)).unwrap();
  expect(downloaded).toMatchObject({
    bytes,
    filename: attachment.filename,
    contentType: "application/xhtml+xml",
    sha256: digest,
  });
  expect(downloaded.retrievedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/u);
});

test("keeps a PDF byte for byte and validates its stream size", async () => {
  const pdf = "%PDF-1.4\n1 0 obj<< /Type /Catalog >>endobj\n%%EOF\n";
  const bytes = new TextEncoder().encode(pdf);
  const streamed = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 12));
      controller.enqueue(bytes.subarray(12));
      controller.close();
    },
  });
  const { client } = setup(
    new Response(bytes, { headers: { "Content-Type": "application/pdf" } }),
    new Response(streamed, { headers: { "Content-Length": "12" } }),
    new Response(bytes, { headers: { "Content-Length": "1024" } }),
  );
  const selected = { ...attachment, filename: "stanovy.pdf" };
  expect(
    (await client.download(selected, bytes.length)).unwrap(),
  ).toMatchObject({
    bytes,
    contentType: "application/pdf",
    filename: selected.filename,
  });
  for (const result of [
    await client.download(selected, 12),
    await client.download(selected, 12),
  ]) {
    expect(errorOf(result)).toMatchObject({ _tag: "too_large", maxBytes: 12 });
  }
});

test("classifies misleading files by their bytes and a web page in place of a file as a pause", async () => {
  const { client, cooldowns } = setup(
    new Response("<html><body>Ordinary portal response</body></html>", {
      headers: { "Content-Type": "application/pdf" },
    }),
    new Response('<html xmlns="http://www.w3.org/1999/xhtml"><body></html>', {
      headers: { "Content-Type": "application/xhtml+xml" },
    }),
    new Response(await fixture("unexpectedPage"), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    }),
  );
  for (const outcome of [
    await client.download(attachment, 1024),
    await client.download(attachment, 1024),
  ]) {
    expect(errorOf(outcome)).toMatchObject({ _tag: "unsupported_format" });
  }
  expect(errorOf(await client.download(attachment, 1024))).toMatchObject({
    _tag: "upstream_unavailable",
  });
  expect(cooldowns).toEqual([60]);
});

test("validates and budgets each same-host redirect", async () => {
  const acceptedRedirect = `${downloadPath}?id=${otherToken}`;
  const { client, reserved, requests } = setup(
    new Response(null, {
      status: 302,
      headers: { Location: acceptedRedirect },
    }),
    new Response("%PDF-1.7\n%%EOF", {
      headers: { "Content-Type": "application/pdf" },
    }),
  );
  expect((await client.download(attachment, 1024)).isOk()).toBe(true);
  expect(reserved).toHaveLength(2);
  expect(requests.map(({ url }) => url.href)).toEqual([
    portalFileUrl,
    `${origin}${acceptedRedirect}`,
  ]);
});

test("stops a request when the shared budget is exhausted and does not retry", async () => {
  const { requests, send } = mockPortal();
  const client = createSbirkaClient({
    sha256Hex,
    send,
    reserveRequest: async () => ({ allowed: false, retryAfterSeconds: 240 }),
  });
  expect(errorOf(await client.resolveFiling(pdfId))).toMatchObject({
    _tag: "upstream_unavailable",
    retryAfterSeconds: 240,
  });
  expect(requests).toHaveLength(0);
});

test("sbirka-redirect-cannot-leave-approved-download-route", async () => {
  const unapprovedRedirects = fc.oneof(
    fc
      .stringMatching(/^[a-z]{3,8}$/u)
      .map(
        (suffix) =>
          `https://or.justice.cz.${suffix}${downloadPath}?id=${otherToken}`,
      ),
    fc
      .stringMatching(/^[a-z]{3,8}$/u)
      .map((segment) => `/ias/content/${segment}`),
  );
  await assertProperty(
    "sbirka-redirect-cannot-leave-approved-download-route",
    fc.asyncProperty(unapprovedRedirects, async (location) => {
      const { client, reserved, requests } = setup(
        new Response(null, { status: 302, headers: { Location: location } }),
      );
      expect(errorOf(await client.download(attachment, 1024))).toMatchObject({
        _tag: "upstream_unavailable",
      });
      expect(requests.map(({ url }) => url.href)).toEqual([portalFileUrl]);
      expect(reserved).toHaveLength(1);
    }),
  );
});

afterEach(() => {
  mock.restore();
});

test("the transport reports a response over the byte limit as too large", async () => {
  const requests: Parameters<typeof outboundRequests.bytes>[0][] = [];
  spyOn(outboundRequests, "bytes").mockImplementation(async (request) => {
    requests.push(request);
    return await Promise.resolve(
      Result.err(
        new SafeOutboundFetchError({
          message: "Response body exceeded size limit",
        }),
      ),
    );
  });
  const send = createSbirkaTransport({
    permit: grantThirdPartyOutboundPermit(),
    observer: "unobserved",
  });
  const request: SbirkaRequest = {
    url: new URL(portalFileUrl),
    kind: "attachment",
    headers: { "Accept-Encoding": "identity" },
    timeoutMs: 30_000,
    maxBytes: 1024,
  };
  expect(
    errorOf(await send(request, new AbortController().signal)),
  ).toMatchObject({ _tag: "too_large", maxBytes: 1024 });
  expect(requests).toMatchObject([
    {
      method: "GET",
      maxBytes: 1024,
      timeout: { type: "headers", ms: 30_000 },
      redirect: "manual",
    },
  ]);
});

test("canceling an action aborts the request in flight", async () => {
  const controller = new AbortController();
  const sent = Promise.withResolvers<AbortSignal>();
  const client = createSbirkaClient({
    sha256Hex,
    signal: controller.signal,
    reserveRequest: async () => ({ allowed: true }),
    send: async (_request, signal) => {
      sent.resolve(signal);
      await new Promise((resolve) => {
        signal.addEventListener("abort", resolve, { once: true });
      });
      return Result.err(
        sbirkaUnavailable("The Czech register could not be reached."),
      );
    },
  });
  const outcome = client.download(attachment, 1024);
  const signal = await sent.promise;
  controller.abort();
  expect(errorOf(await outcome)).toMatchObject({
    _tag: "upstream_unavailable",
  });
  expect(signal.aborted).toBe(true);
});
