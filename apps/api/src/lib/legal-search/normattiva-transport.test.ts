import { Result } from "better-result";
import { expect, test } from "bun:test";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { SafeOutboundFetchError } from "@/api/lib/safe-outbound-fetch";

import { authorizedNormattivaTransport } from "./normattiva-transport";

const API = "https://api.normattiva.it/t/normattiva.api/bff-opendata/v1/api/v1";

const bytes = (text: string): ArrayBuffer => {
  const encoded = new TextEncoder().encode(text);
  const buffer = new ArrayBuffer(encoded.byteLength);
  new Uint8Array(buffer).set(encoded);
  return buffer;
};

const answering = (status: number, body: ArrayBuffer) => {
  const requests: unknown[] = [];
  const permit = grantThirdPartyOutboundPermit();
  const transport = authorizedNormattivaTransport(permit, {
    fetchBytes: async (options) => {
      expect(options.permit).toBe(permit);
      requests.push({
        url: String(options.url),
        method: options.method,
        body: options.body,
      });
      return Result.ok({ body, headers: new Headers(), ok: true, status });
    },
  });
  return { requests, transport };
};

test("posts the JSON body with the permit and reads a JSON answer of any status", async () => {
  const { requests, transport } = answering(
    404,
    bytes('{"message":"atto non trovato","code":"404"}'),
  );
  const url = new URL(`${API}/atto/dettaglio-atto-urn`);
  const jsonBody = '{"urn":"urn:nir:stato:legge:2001-12-28;448"}';

  expect((await transport({ method: "POST", url, jsonBody })).unwrap()).toEqual(
    {
      status: 404,
      body: {
        type: "json",
        value: { message: "atto non trovato", code: "404" },
      },
    },
  );
  expect(requests).toEqual([{ url: url.href, method: "POST", body: jsonBody }]);
});

test("keeps a body that is not JSON apart from a JSON null", async () => {
  const url = new URL(`${API}/tipologiche/denominazione-atto`);
  const page = answering(200, bytes("<html>blocked</html>"));
  const invalidUtf8 = new ArrayBuffer(3);
  new Uint8Array(invalidUtf8).set([34, 255, 34]);
  const malformed = answering(200, invalidUtf8);
  const jsonNull = answering(200, bytes("null"));

  expect((await page.transport({ method: "GET", url })).unwrap().body).toEqual({
    type: "not-json",
  });
  expect(
    (await malformed.transport({ method: "GET", url })).unwrap().body,
  ).toEqual({ type: "not-json" });
  expect(
    (await jsonNull.transport({ method: "GET", url })).unwrap().body,
  ).toEqual({ type: "json", value: null });
});

test.each([
  "https://api.normattiva.it.example.org/t/normattiva.api",
  "https://user:secret@api.normattiva.it/t/normattiva.api",
])("refuses %s without a request", async (url) => {
  const { requests, transport } = answering(200, bytes("[]"));
  const answer = await transport({ method: "GET", url: new URL(url) });
  expect(answer).toMatchObject({
    error: { _tag: "NormattivaUnavailableError" },
  });
  expect(requests).toHaveLength(0);
});

test("reports a failed outbound request as unavailable, with its cause", async () => {
  const cause = new SafeOutboundFetchError({ message: "Request timed out" });
  const transport = authorizedNormattivaTransport(
    grantThirdPartyOutboundPermit(),
    { fetchBytes: async () => Result.err(cause) },
  );
  const answer = await transport({
    method: "GET",
    url: new URL(`${API}/tipologiche/denominazione-atto`),
  });
  expect(answer).toEqual(
    expect.objectContaining({
      error: expect.objectContaining({
        _tag: "NormattivaUnavailableError",
        cause,
      }),
    }),
  );
});
