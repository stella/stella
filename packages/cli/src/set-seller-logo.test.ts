import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { readCapabilityCatalog } from "./capability-catalog-data.js";
import { parseCapabilityCatalog } from "./capability-catalog-load.js";
import type { SetSellerLogoDependencies } from "./set-seller-logo.js";
import { SELLER_LOGO_CAPABILITIES, setSellerLogo } from "./set-seller-logo.js";

const sellerProfileId = "00000000-0000-4000-8000-000000000001";

const localFile = {
  bytes: new TextEncoder().encode("<svg/>"),
  mimeType: "image/svg+xml",
  name: "logo.svg",
  sha256Hex: "a".repeat(64),
};

const reservation = {
  uploadId: "00000000-0000-4000-8000-000000000002",
  url: "https://objects.example.test/logo-upload",
  headers: { "content-type": "image/svg+xml" },
};

type Call = { capability: string; input: Record<string, unknown> };

const run = async ({
  stored = { status: "ok", payload: { logoFormat: "png" } },
  put = async () => Result.ok(undefined),
}: {
  stored?: Awaited<ReturnType<SetSellerLogoDependencies["invoke"]>>;
  put?: SetSellerLogoDependencies["put"];
} = {}) => {
  const calls: Call[] = [];
  const puts: Parameters<SetSellerLogoDependencies["put"]>[0][] = [];
  const result = await setSellerLogo({
    dependencies: {
      invoke: async (capability, input) => {
        calls.push({ capability, input });
        return capability === SELLER_LOGO_CAPABILITIES.reserve
          ? { status: "ok", payload: reservation }
          : stored;
      },
      put: async (request) => {
        puts.push(request);
        return await put(request);
      },
      readLocalFile: async () => Result.ok(localFile),
    },
    input: { filePath: "/tmp/logo.svg", sellerProfileId },
  });
  return { calls, puts, result };
};

describe("setting a seller logo from the CLI", () => {
  test("opens an upload, PUTs the file's bytes, then stores that upload", async () => {
    const { calls, puts, result } = await run();
    expect(result.isOk() && result.value).toEqual({ logoFormat: "png" });
    expect(calls).toEqual([
      {
        capability: SELLER_LOGO_CAPABILITIES.reserve,
        input: {
          params: { sellerProfileId },
          body: {
            mimeType: localFile.mimeType,
            size: localFile.bytes.byteLength,
            sha256Hex: localFile.sha256Hex,
          },
        },
      },
      {
        capability: SELLER_LOGO_CAPABILITIES.store,
        input: {
          params: { sellerProfileId },
          body: {
            uploadId: reservation.uploadId,
            mimeType: localFile.mimeType,
          },
        },
      },
    ]);
    expect(puts).toEqual([
      {
        bytes: localFile.bytes,
        headers: reservation.headers,
        url: reservation.url,
      },
    ]);
  });

  test("a failed PUT stores nothing", async () => {
    const { calls, result } = await run({
      put: async () => Result.err("The presigned PUT returned HTTP 403"),
    });
    expect(result.isErr() && result.error).toMatchObject({
      type: "put",
      message: "The presigned PUT returned HTTP 403",
    });
    expect(calls.map(({ capability }) => capability)).toEqual([
      SELLER_LOGO_CAPABILITIES.reserve,
    ]);
  });

  test("a failed store names the upload to store again", async () => {
    const toolResult = {
      content: [{ type: "text" as const, text: "refused" }],
      isError: true,
    };
    const { result } = await run({
      stored: { status: "tool-error", result: toolResult },
    });
    expect(result.isErr() && result.error).toEqual({
      type: "finalize",
      failure: { type: "tool", result: toolResult },
      uploadId: reservation.uploadId,
    });
  });

  test("runs capabilities the exported catalog serves", () => {
    const ids = new Set(
      parseCapabilityCatalog(readCapabilityCatalog())?.map(({ id }) => id),
    );
    for (const capability of Object.values(SELLER_LOGO_CAPABILITIES)) {
      expect(ids.has(capability)).toBe(true);
    }
  });
});
