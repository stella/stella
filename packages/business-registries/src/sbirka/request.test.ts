import { panic, type Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/node";

import type { SbirkaError } from "./errors.js";
import {
  readSbirkaAttachment,
  readSbirkaDetail,
  readSbirkaFilings,
  readSbirkaHop,
  readSbirkaSubject,
  SBIRKA_MAX_PAGE_BYTES,
  sbirkaAttachmentRequest,
  sbirkaDetailRequest,
  sbirkaListRequest,
  type SbirkaRequest,
  type SbirkaResponse,
  sbirkaSearchRequest,
} from "./request.js";

// Fixtures are synthetic pages in the register's markup: the company, its
// IČO, the filing references and the document identifiers are placeholders.
const fixture = async (name: string): Promise<string> =>
  await Bun.file(new URL(`__fixtures__/${name}`, import.meta.url)).text();

const origin = "https://or.justice.cz";
const downloadPath = "/ias/content/download";
const otherToken = "2".repeat(32);
const attachment = {
  id: `cz-sbirka-attachment:${"5".repeat(64)}`,
  filename: "stanovy.pdf",
  pages: null,
  advertisedSizeBytes: null,
  downloadUrl: `${origin}${downloadPath}?id=${"1".repeat(32)}`,
};

const answer = (
  body: string | Uint8Array<ArrayBuffer>,
  {
    status = 200,
    headers = {},
  }: { status?: number; headers?: HeadersInit } = {},
): SbirkaResponse => ({
  status,
  headers: new Headers(headers),
  body: typeof body === "string" ? new TextEncoder().encode(body) : body,
});

const errorOf = <T>(outcome: Result<T, SbirkaError>): SbirkaError =>
  outcome.isErr()
    ? outcome.error
    : panic("Expected a typed Czech register error");

const searchRequest = (): SbirkaRequest =>
  sbirkaSearchRequest("990 00 008").unwrap().request;
const downloadRequest = (maxBytes = 1024): SbirkaRequest =>
  sbirkaAttachmentRequest(attachment, maxBytes).unwrap();

describe("requests", () => {
  test("address the register's pages and downloads with their limits", () => {
    const search = sbirkaSearchRequest("990 00 008").unwrap();
    expect(search.ico).toBe("99000008");
    expect(search.request).toMatchObject({
      kind: "search",
      timeoutMs: 10_000,
      maxBytes: SBIRKA_MAX_PAGE_BYTES,
    });
    expect(search.request.url.href).toBe(
      `${origin}/ias/ui/rejstrik-$firma?ico=99000008`,
    );
    expect(sbirkaListRequest("10001").unwrap().url.href).toBe(
      `${origin}/ias/ui/vypis-sl-firma?subjektId=10001`,
    );
    expect(
      sbirkaDetailRequest("cz-sbirka:90000001:10001:70001").unwrap().url.href,
    ).toBe(
      `${origin}/ias/ui/vypis-sl-detail?dokument=90000001&subjektId=10001&spis=70001`,
    );
    expect(downloadRequest(2048)).toMatchObject({
      kind: "attachment",
      timeoutMs: 30_000,
      maxBytes: 2048,
    });
  });

  test("refuse an invalid IČO, company reference, filing id or link", () => {
    expect(errorOf(sbirkaSearchRequest("12345678"))).toMatchObject({
      _tag: "invalid_ico",
    });
    expect(errorOf(sbirkaListRequest("../10001"))).toMatchObject({
      _tag: "upstream_unavailable",
    });
    expect(errorOf(sbirkaDetailRequest("cz-sbirka:1:2"))).toMatchObject({
      _tag: "invalid_filing_id",
    });
    expect(
      errorOf(
        sbirkaAttachmentRequest(
          { ...attachment, downloadUrl: "https://example.test/file" },
          1024,
        ),
      ),
    ).toMatchObject({ _tag: "upstream_unavailable" });
  });
});

describe("one response", () => {
  test("is the answer within its byte limit", () => {
    const request = downloadRequest(4);
    expect(readSbirkaHop(request, answer("%PDF")).unwrap().type).toBe("answer");
    expect(errorOf(readSbirkaHop(request, answer("%PDF-1.7")))).toMatchObject({
      _tag: "too_large",
      maxBytes: 4,
    });
    expect(
      errorOf(
        readSbirkaHop(
          request,
          answer("", { headers: { "Content-Length": "5" } }),
        ),
      ),
    ).toMatchObject({ _tag: "too_large" });
  });

  test("is a pause on a refusal or a Retry-After", () => {
    const request = searchRequest();
    expect(
      readSbirkaHop(
        request,
        answer("", { status: 403, headers: { "Retry-After": "123" } }),
      ).unwrap(),
    ).toEqual({ type: "blocked", retryAfterSeconds: 123 });
    expect(
      readSbirkaHop(request, answer("", { status: 429 })).unwrap(),
    ).toEqual({ type: "blocked", retryAfterSeconds: 60 });
    expect(
      readSbirkaHop(
        request,
        answer("", { status: 503, headers: { "Retry-After": "30" } }),
      ).unwrap(),
    ).toEqual({ type: "blocked", retryAfterSeconds: 30 });
  });

  test("is a missing filing only on a detail page", () => {
    const detail = sbirkaDetailRequest(
      "cz-sbirka:90000001:10001:70001",
    ).unwrap();
    expect(
      errorOf(readSbirkaHop(detail, answer("", { status: 404 }))),
    ).toMatchObject({ _tag: "filing_not_found" });
    expect(
      errorOf(readSbirkaHop(searchRequest(), answer("", { status: 404 }))),
    ).toMatchObject({ _tag: "upstream_unavailable" });
  });

  test("follows a download redirect on the approved route", () => {
    const location = `${downloadPath}?id=${otherToken}`;
    const hop = readSbirkaHop(
      downloadRequest(),
      answer("", { status: 302, headers: { Location: location } }),
    ).unwrap();
    expect(hop.type === "redirect" ? hop.request.url.href : null).toBe(
      `${origin}${location}`,
    );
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
      fc.property(unapprovedRedirects, (location) => {
        expect(
          errorOf(
            readSbirkaHop(
              downloadRequest(),
              answer("", { status: 302, headers: { Location: location } }),
            ),
          ),
        ).toMatchObject({ _tag: "upstream_unavailable" });
      }),
    );
  });
});

describe("pages", () => {
  test("find the company, its filings and a filing's attachments", async () => {
    expect(
      readSbirkaSubject(
        answer(await fixture("search-company.html")),
        "99000008",
      ).unwrap(),
    ).toEqual({ type: "read", value: "10001" });
    const filings = readSbirkaFilings(
      answer(await fixture("filings-company.html")),
      "10001",
    ).unwrap();
    expect(filings.type === "read" ? filings.value.length : 0).toBe(3);
    const request = sbirkaDetailRequest(
      "cz-sbirka:90000003:10001:70001",
    ).unwrap();
    const detail = readSbirkaDetail(answer(await fixture("detail-pdf.html")), {
      filingId: "cz-sbirka:90000003:10001:70001",
      request,
      sha256Hex,
    }).unwrap();
    expect(detail).toMatchObject({
      type: "read",
      value: {
        reference: "B 99999/SL311/MSPH",
        sourceUrl: request.url.href,
        attachments: [{ pages: 43, advertisedSizeBytes: 263 * 1024 }],
      },
    });
  });

  test("read a page without results as a pause", async () => {
    expect(
      readSbirkaSubject(
        answer(await fixture("unexpected-page.html"), {
          headers: { "Retry-After": "180" },
        }),
        "99000008",
      ).unwrap(),
    ).toEqual({ type: "blocked", retryAfterSeconds: 180 });
    expect(
      readSbirkaAttachment(
        answer(await fixture("unexpected-page.html"), {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
        { attachment, sha256Hex, retrievedAt: "2026-12-04T00:00:00Z" },
      ).unwrap(),
    ).toEqual({ type: "blocked", retryAfterSeconds: 60 });
  });

  test("read an empty media type as an undeclared one", () => {
    const bytes = new TextEncoder().encode("%PDF-1.7\n%%EOF");
    expect(
      readSbirkaAttachment(
        answer(bytes, { headers: { "Content-Type": " " } }),
        {
          attachment,
          sha256Hex,
          retrievedAt: "2026-12-04T00:00:00Z",
        },
      ).unwrap(),
    ).toMatchObject({
      type: "read",
      value: { contentType: "application/pdf" },
    });
  });

  test("keep an attachment byte for byte with its digest", () => {
    const bytes = new TextEncoder().encode("%PDF-1.7\n%%EOF");
    expect(
      readSbirkaAttachment(answer(bytes), {
        attachment,
        sha256Hex,
        retrievedAt: "2026-12-04T00:00:00Z",
      }).unwrap(),
    ).toEqual({
      type: "read",
      value: {
        bytes,
        filename: attachment.filename,
        contentType: "application/pdf",
        sha256: sha256Hex(bytes),
        retrievedAt: "2026-12-04T00:00:00Z",
      },
    });
  });
});
