import { panic, Result } from "better-result";
import { describe, expect, mock, test } from "bun:test";
import * as v from "valibot";

import {
  SELLER_LOGO_INVALID_CODE,
  SELLER_LOGO_MAX_UPLOAD_BYTES,
  SELLER_LOGO_REFUSAL_CODE,
  SELLER_LOGO_UPLOAD_MIME_TYPES,
} from "@stll/api-contract/seller-logo";
import { createSha256 } from "@stll/sha256/node";

import type { AuditRecorder } from "@/api/lib/audit-log";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import { loadCapabilityEndpoint } from "@/api/mcp/capability-tools";
import { invokeWriteCapability } from "@/api/mcp/document-file-upload";
import type { CapabilityResult } from "@/api/mcp/document-file-upload";
import {
  MAX_INLINE_LOGO_BYTES,
  SET_SELLER_PROFILE_LOGO_OUTPUT_SCHEMA,
  SET_SELLER_PROFILE_LOGO_TOOL_DEFINITION,
  setSellerProfileLogo,
  sniffSellerLogoMimeType,
} from "@/api/mcp/seller-logo-upload";
import { structuredErrorResult } from "@/api/mcp/tool-utils";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { toSafeDbMock } from "@/api/tests/scoped-db-mock";

const SELLER_PROFILE_ID = "00000000-0000-4000-8000-000000000020";
const UPLOAD_ID = "00000000-0000-4000-8000-000000000021";

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_HEADER = [0xff, 0xd8, 0xff, 0xe0];
const GIF_HEADER = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

const bytesOf = (header: readonly number[], length = 64): Uint8Array => {
  const bytes = new Uint8Array(Math.max(length, header.length));
  bytes.set(header);
  return bytes;
};

const textBytes = (text: string): Uint8Array => new TextEncoder().encode(text);

const base64Of = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("base64");

const emptyScopedDb = asTestRaw<AuthorizedMcpRequestContext["scopedDb"]>(
  async (run: (tx: unknown) => unknown) => await run({}),
);
const noopRecorder = asTestRaw<AuditRecorder>(async () => undefined);

const createContext = (): AuthorizedMcpRequestContext =>
  authorizedMcpContextForTest({
    accessibleWorkspaceIds: [],
    accessibleWorkspaceIdSet: new Set(),
    accessibleWorkspaceStatusById: new Map(),
    accessibleWorkspaces: [],
    grantedScopes: ["stella:billing_write"],
    memberRole: "owner",
    organizationId: toSafeId<"organization">(
      "00000000-0000-4000-8000-000000000002",
    ),
    request: new Request("https://stella.example/mcp"),
    thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
    recordAuditEvent: noopRecorder,
    safeDb: toSafeDbMock(emptyScopedDb),
    scopedDb: emptyScopedDb,
    userId: toSafeId<"user">("00000000-0000-4000-8000-000000000003"),
    userEmail: "standard@example.test",
  });

type InvokeArgs = { args: Record<string, unknown> };

/** Capability answers that open an upload and then store it as a PNG. */
const succeedingInvoke = (calls: Record<string, unknown>[]) =>
  mock(async ({ args }: InvokeArgs): Promise<CapabilityResult> => {
    calls.push(args);
    return args["capability"] === "seller-profiles.logo.uploads.create"
      ? {
          status: "ok",
          payload: {
            uploadId: UPLOAD_ID,
            url: "https://storage.example/logo-upload",
            headers: { "content-type": "image/png" },
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        }
      : { status: "ok", payload: { logoFormat: "png" } };
  });

const okPut = () =>
  mock(async () => Result.ok(new Response(null, { status: 200 })));

const unusedDownload = () =>
  mock(async () =>
    Result.ok({
      body: new ArrayBuffer(0),
      headers: new Headers(),
      ok: false,
      status: 500,
    }),
  );

const downloadOf = (bytes: Uint8Array) =>
  mock(async () =>
    Result.ok({
      body: new Uint8Array(bytes).buffer,
      headers: new Headers(),
      ok: true,
      status: 200,
    }),
  );

const parseInput = (input: Record<string, unknown>) =>
  v.safeParse(SET_SELLER_PROFILE_LOGO_TOOL_DEFINITION.inputSchemaSource, input);

const parsedInput = (input: Record<string, unknown>) => {
  const parsed = parseInput(input);
  if (!parsed.success) {
    return panic(`fixture input did not parse: ${parsed.issues[0].message}`);
  }
  return parsed.output;
};

describe("sniffSellerLogoMimeType", () => {
  test.each([
    ["a PNG signature", bytesOf(PNG_HEADER), "image/png"],
    ["a JPEG start-of-image marker", bytesOf(JPEG_HEADER), "image/jpeg"],
    [
      "a bare SVG root",
      textBytes('<svg xmlns="http://www.w3.org/2000/svg"/>'),
      "image/svg+xml",
    ],
    [
      "an SVG after a byte order mark, declaration, comment and doctype",
      textBytes(
        '﻿<?xml version="1.0" encoding="UTF-8"?>\n<!-- Firm logo -->\n' +
          '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n' +
          '<SVG viewBox="0 0 10 10"></SVG>',
      ),
      "image/svg+xml",
    ],
  ] as const)("reads %s", (_label, bytes, expected) => {
    expect(sniffSellerLogoMimeType(bytes)).toBe(expected);
  });

  test.each([
    ["a GIF", bytesOf(GIF_HEADER)],
    ["a PDF", textBytes("%PDF-1.7\n")],
    [
      "HTML wrapping an SVG",
      textBytes("<html><body><svg></svg></body></html>"),
    ],
    ["an element merely named like svg", textBytes("<svgfont></svgfont>")],
    ["no bytes", new Uint8Array(0)],
  ] as const)("refuses %s", (_label, bytes) => {
    expect(sniffSellerLogoMimeType(bytes)).toBeUndefined();
  });

  test("every accepted upload type has a reading", () => {
    const samples = {
      "image/svg+xml": textBytes("<svg/>"),
      "image/png": bytesOf(PNG_HEADER),
      "image/jpeg": bytesOf(JPEG_HEADER),
    } as const;
    for (const mimeType of SELLER_LOGO_UPLOAD_MIME_TYPES) {
      expect(sniffSellerLogoMimeType(samples[mimeType])).toBe(mimeType);
    }
  });
});

describe("set_seller_profile_logo input", () => {
  test("needs a logo source", () => {
    const parsed = parseInput({ seller_profile_id: SELLER_PROFILE_ID });
    expect(parsed.success).toBe(false);
    expect(parsed.issues?.map(({ message }) => message)).toContain(
      "Provide the logo: file, or logo_base64",
    );
  });

  test("reads null optionals as absent", () => {
    const parsed = parseInput({
      seller_profile_id: SELLER_PROFILE_ID,
      file: null,
      logo_base64: base64Of(bytesOf(PNG_HEADER)),
    });
    expect(parsed.success).toBe(true);
  });

  test("bounds logo_base64 by the inline ceiling the description states", () => {
    const atCeiling = base64Of(new Uint8Array(MAX_INLINE_LOGO_BYTES));
    expect(
      parseInput({
        seller_profile_id: SELLER_PROFILE_ID,
        logo_base64: atCeiling,
      }).success,
    ).toBe(true);
    const parsed = parseInput({
      seller_profile_id: SELLER_PROFILE_ID,
      logo_base64: `${atCeiling}AAAA`,
    });
    expect(parsed.success).toBe(false);
    expect(SET_SELLER_PROFILE_LOGO_TOOL_DEFINITION.description).toContain(
      `logo_base64 (up to ${MAX_INLINE_LOGO_BYTES} bytes)`,
    );
    expect(MAX_INLINE_LOGO_BYTES).toBeLessThanOrEqual(
      SELLER_LOGO_MAX_UPLOAD_BYTES,
    );
  });

  test("declares the seller profile id with the shared uuid schema", () => {
    const parsed = parseInput({
      seller_profile_id: "not-a-uuid",
      logo_base64: base64Of(bytesOf(PNG_HEADER)),
    });
    expect(parsed.success).toBe(false);
  });
});

describe("setSellerProfileLogo", () => {
  test("stores inline bytes through the reserve and store capabilities", async () => {
    const logo = bytesOf(PNG_HEADER, 128);
    const calls: Record<string, unknown>[] = [];
    const put = okPut();
    const result = await setSellerProfileLogo({
      context: createContext(),
      input: parsedInput({
        seller_profile_id: SELLER_PROFILE_ID,
        logo_base64: base64Of(logo),
      }),
      dependencies: {
        download: unusedDownload(),
        invoke: succeedingInvoke(calls),
        put,
      },
    });

    expect(result).toMatchObject({
      egress: "structured",
      payload: { sellerProfileId: SELLER_PROFILE_ID, logoFormat: "png" },
    });
    expect(
      v.safeParse(
        SET_SELLER_PROFILE_LOGO_OUTPUT_SCHEMA,
        "payload" in result ? result.payload : undefined,
      ).success,
    ).toBe(true);
    expect(calls).toEqual([
      {
        capability: "seller-profiles.logo.uploads.create",
        input: {
          params: { sellerProfileId: SELLER_PROFILE_ID },
          body: {
            mimeType: "image/png",
            size: logo.byteLength,
            sha256Hex: createSha256().update(logo).digest("hex"),
          },
        },
      },
      {
        capability: "seller-profiles.logo.update",
        input: {
          params: { sellerProfileId: SELLER_PROFILE_ID },
          body: { uploadId: UPLOAD_ID, mimeType: "image/png" },
        },
      },
    ]);
    expect(put).toHaveBeenCalledTimes(1);
  });

  test("reads a host file reference, and prefers it over inline bytes", async () => {
    const svg = textBytes('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const download = downloadOf(svg);
    const calls: Record<string, unknown>[] = [];
    const result = await setSellerProfileLogo({
      context: createContext(),
      input: parsedInput({
        seller_profile_id: SELLER_PROFILE_ID,
        file: {
          download_url: "https://files.example/logo.svg",
          file_id: "file_123",
        },
        logo_base64: base64Of(bytesOf(GIF_HEADER)),
      }),
      dependencies: { download, invoke: succeedingInvoke(calls), put: okPut() },
    });

    expect(result).toMatchObject({ egress: "structured" });
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({
        maxBytes: SELLER_LOGO_MAX_UPLOAD_BYTES,
        url: "https://files.example/logo.svg",
      }),
    );
    expect(calls.at(0)).toMatchObject({
      input: { body: { mimeType: "image/svg+xml", size: svg.byteLength } },
    });
  });

  test("refuses an image outside the accepted types before opening an upload", async () => {
    const invoke = succeedingInvoke([]);
    const result = await setSellerProfileLogo({
      context: createContext(),
      input: parsedInput({
        seller_profile_id: SELLER_PROFILE_ID,
        logo_base64: base64Of(bytesOf(GIF_HEADER)),
      }),
      dependencies: { download: unusedDownload(), invoke, put: okPut() },
    });

    expect(result).toMatchObject({
      status: "error",
      error: {
        code: "validation_error",
        issues: [
          {
            path: "logo_base64",
            code: SELLER_LOGO_INVALID_CODE.unsupported_type,
          },
        ],
      },
    });
    const hint =
      "error" in result && result.error.type === "structured"
        ? result.error.hint
        : undefined;
    for (const mimeType of SELLER_LOGO_UPLOAD_MIME_TYPES) {
      expect(hint).toContain(mimeType);
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  test("refuses a host file larger than the logo upload limit", async () => {
    const invoke = succeedingInvoke([]);
    const result = await setSellerProfileLogo({
      context: createContext(),
      input: parsedInput({
        seller_profile_id: SELLER_PROFILE_ID,
        file: { download_url: "https://files.example/logo.png", file_id: "f" },
      }),
      dependencies: {
        download: downloadOf(
          bytesOf(PNG_HEADER, SELLER_LOGO_MAX_UPLOAD_BYTES + 1),
        ),
        invoke,
        put: okPut(),
      },
    });

    expect(result).toMatchObject({
      status: "error",
      error: { code: "validation_error", issues: [{ path: "file" }] },
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  test("stops before downloading when the request holds no outbound permit", async () => {
    const download = unusedDownload();
    const result = await setSellerProfileLogo({
      context: { ...createContext(), thirdPartyOutboundPermit: undefined },
      input: parsedInput({
        seller_profile_id: SELLER_PROFILE_ID,
        file: { download_url: "https://files.example/logo.png", file_id: "f" },
      }),
      dependencies: { download, invoke: succeedingInvoke([]), put: okPut() },
    });

    expect(result).toMatchObject({
      status: "error",
      error: { code: "permission_denied" },
    });
    expect(download).not.toHaveBeenCalled();
  });

  test("passes a route refusal through, with the tool as the next call for a lost upload", async () => {
    const invalid = structuredErrorResult({
      code: "validation_error",
      message: "The logo image could not be read.",
      issues: [
        {
          path: "",
          code: SELLER_LOGO_INVALID_CODE.unreadable_image,
          message: "x",
        },
      ],
      hint: "Upload an SVG, PNG or JPEG of the logo itself.",
    });
    const lostUpload = structuredErrorResult({
      code: "conflict",
      message: "The logo upload has not arrived.",
      issues: [
        {
          path: "",
          code: SELLER_LOGO_REFUSAL_CODE.uploadUnavailable,
          message: "x",
        },
      ],
      hint: "Open a new logo upload, PUT the file to its URL, then store it again.",
    });
    const run = async (refusal: CapabilityResult) =>
      await setSellerProfileLogo({
        context: createContext(),
        input: parsedInput({
          seller_profile_id: SELLER_PROFILE_ID,
          logo_base64: base64Of(bytesOf(PNG_HEADER)),
        }),
        dependencies: {
          download: unusedDownload(),
          invoke: mock(async ({ args }: InvokeArgs) =>
            args["capability"] === "seller-profiles.logo.update"
              ? refusal
              : {
                  status: "ok" as const,
                  payload: {
                    uploadId: UPLOAD_ID,
                    url: "https://storage.example/logo-upload",
                    headers: {},
                  },
                },
          ),
          put: okPut(),
        },
      });

    expect(await run({ status: "error", result: invalid })).toEqual(invalid);

    expect(await run({ status: "error", result: lostUpload })).toMatchObject({
      status: "error",
      error: {
        code: "conflict",
        hint: "Call set_seller_profile_logo again with the same logo.",
      },
    });
  });

  test("reports a failed transfer as retryable without storing", async () => {
    const calls: Record<string, unknown>[] = [];
    const result = await setSellerProfileLogo({
      context: createContext(),
      input: parsedInput({
        seller_profile_id: SELLER_PROFILE_ID,
        logo_base64: base64Of(bytesOf(JPEG_HEADER)),
      }),
      dependencies: {
        download: unusedDownload(),
        invoke: succeedingInvoke(calls),
        put: mock(async () => Result.ok(new Response(null, { status: 503 }))),
      },
    });

    expect(result).toMatchObject({
      status: "error",
      error: { code: "internal_error", retryable: true },
    });
    expect(calls.map(({ capability }) => capability)).toEqual([
      "seller-profiles.logo.uploads.create",
    ]);
  });
});

describe("set_seller_profile_logo through the write executor", () => {
  const organizationId = "00000000-0000-4000-8000-000000000002";
  const userId = "00000000-0000-4000-8000-000000000003";
  const featureAccessSnapshot = createFeatureAccessSnapshot({
    organizationId,
    userId,
    decisions: new Map(
      Object.entries(FEATURE_REGISTRY).map(([featureId, definition]) => [
        featureId,
        decideFeatureAccess({
          registry: FEATURE_REGISTRY,
          grants: {},
          featureId,
          organizationId,
          userId,
          membership: true,
          user: { email: "standard@example.test", emailVerified: true },
          enrolments:
            definition.enrolment === "self-serve"
              ? [{ featureId, organizationId, userId }]
              : [],
        }),
      ]),
    ),
  });

  test("finds both logo capabilities in the catalog and runs their handlers", async () => {
    const handled: { capability: string; body: unknown; params: unknown }[] =
      [];
    const context: AuthorizedMcpRequestContext = {
      ...createContext(),
      createOperationDatabaseScope: () => ({
        pinServerValidatedWorkspaceId: () => false,
        safeDb: toSafeDbMock(emptyScopedDb),
        scopedDb: emptyScopedDb,
      }),
      featureAccessSnapshot,
      testDependencies: {
        consumeInvokeCapabilityRateLimit: async () => ({
          ok: true,
          retryAfterSeconds: 60,
        }),
        isCapabilityFeatureEnabled: () => true,
        loadOrgSettingsForAuth: async () => ({
          orgAIConfig: null,
          orgAIConfigStatus: "ok",
          managedAIResidency: "eu",
          promptCachingEnabled: false,
        }),
        loadCapabilityEndpoint: async (id) => {
          const endpoint = await loadCapabilityEndpoint(id);
          return endpoint === null
            ? null
            : {
                ...endpoint,
                handler: async ({ body, params }) => {
                  handled.push({ capability: id, body, params });
                  return id === "seller-profiles.logo.uploads.create"
                    ? {
                        uploadId: UPLOAD_ID,
                        url: "https://storage.example/logo-upload",
                        headers: { "content-type": "image/png" },
                        expiresAt: "2099-01-01T00:00:00.000Z",
                      }
                    : { logoFormat: "png" };
                },
              };
        },
      },
    };
    const logo = bytesOf(PNG_HEADER);

    const result = await setSellerProfileLogo({
      context,
      input: parsedInput({
        seller_profile_id: SELLER_PROFILE_ID,
        logo_base64: base64Of(logo),
      }),
      dependencies: {
        download: unusedDownload(),
        invoke: invokeWriteCapability,
        put: okPut(),
      },
    });

    expect(result).toMatchObject({
      payload: { sellerProfileId: SELLER_PROFILE_ID, logoFormat: "png" },
    });
    expect(handled).toEqual([
      {
        capability: "seller-profiles.logo.uploads.create",
        params: { sellerProfileId: SELLER_PROFILE_ID },
        body: {
          mimeType: "image/png",
          size: logo.byteLength,
          sha256Hex: createSha256().update(logo).digest("hex"),
        },
      },
      {
        capability: "seller-profiles.logo.update",
        params: { sellerProfileId: SELLER_PROFILE_ID },
        body: { uploadId: UPLOAD_ID, mimeType: "image/png" },
      },
    ]);
  });
});
