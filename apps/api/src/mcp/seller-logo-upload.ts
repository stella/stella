import { panic, Result, TaggedError } from "better-result";
import * as v from "valibot";

import { nonEmptyStringSchema } from "@stll/api-contract/domain-schemas";
import {
  SELLER_LOGO_FORMATS,
  SELLER_LOGO_INVALID_CODE,
  SELLER_LOGO_MAX_UPLOAD_BYTES,
  SELLER_LOGO_REFUSAL_CODE,
  SELLER_LOGO_UPLOAD_MIME_TYPES,
  type SellerLogoUploadMimeType,
} from "@stll/api-contract/seller-logo";
import { decodeDeclared } from "@stll/mojibake/declared-charset";
import { createSha256 } from "@stll/sha256/bun";

import { safeOutboundFetchBytes } from "@/api/lib/auth/authorized-outbound-fetch";
import { declaredMimeMatchesMagic } from "@/api/lib/file-scan/magic";
import { MCP_MAX_INLINE_FILE_BASE64_LENGTH } from "@/api/mcp/constants";
import {
  type CapabilityResult,
  invokeWriteCapability,
  OPENAI_FILE_REFERENCE_SCHEMA,
  parseUploadReservation,
  putPresignedFile,
} from "@/api/mcp/document-file-upload";
import { nullAsAbsent, uuidInputSchema } from "@/api/mcp/input-schemas";
import type {
  InternalToolErrorResult,
  TypedMcpToolHandler,
  TypedMcpToolResponse,
} from "@/api/mcp/tool-types";
import {
  internalFailureResult,
  structuredEgressPlan,
  structuredErrorResult,
  validationErrorResult,
} from "@/api/mcp/tool-utils";
import {
  defineMcpToolOutput,
  defineValibotMcpTool,
} from "@/api/mcp/valibot-tool-definition";
import type { AuthorizedMcpRequestContext } from "@/api/mcp/write-tool-authority";

const TOOL_NAME = "set_seller_profile_logo";

/**
 * The capabilities the tool runs, in order. They are the HTTP routes the web
 * app uses, so their permission, feature-access, scan and audit paths apply
 * to an agent's call unchanged.
 */
const SELLER_LOGO_UPLOAD_CAPABILITY = {
  reserve: "seller-profiles.logo.uploads.create",
  store: "seller-profiles.logo.update",
} as const;

const HOST_FILE_DOWNLOAD_TIMEOUT_MS = 60_000;

const base64LengthOf = (bytes: number): number => 4 * Math.ceil(bytes / 3);

/**
 * Inline logo ceiling: the request frame's share for inline bytes, or the
 * logo upload limit when that is smaller.
 */
const MAX_INLINE_LOGO_BASE64_LENGTH = Math.min(
  MCP_MAX_INLINE_FILE_BASE64_LENGTH,
  base64LengthOf(SELLER_LOGO_MAX_UPLOAD_BYTES),
);

export const MAX_INLINE_LOGO_BYTES = Math.min(
  Math.floor(MAX_INLINE_LOGO_BASE64_LENGTH / 4) * 3,
  SELLER_LOGO_MAX_UPLOAD_BYTES,
);

const MAX_LOGO_MEGABYTES = Math.floor(
  SELLER_LOGO_MAX_UPLOAD_BYTES / (1024 * 1024),
);

const LOGO_TYPE_LABEL = {
  "image/svg+xml": "SVG",
  "image/png": "PNG",
  "image/jpeg": "JPEG",
} as const satisfies Record<SellerLogoUploadMimeType, string>;

const ACCEPTED_LOGO_TYPES = SELLER_LOGO_UPLOAD_MIME_TYPES.map(
  (mimeType) => `${LOGO_TYPE_LABEL[mimeType]} (${mimeType})`,
).join(", ");

const UNSUPPORTED_LOGO_HINT =
  `Send the logo as one of: ${ACCEPTED_LOGO_TYPES}. Export the image in ` +
  "one of these formats rather than renaming the file.";

/**
 * Host reference or inline bytes. A host fills `file` from its own transport
 * while `logo_base64` is typed by the caller, so when both arrive the
 * transported bytes are used and the inline ones are never decoded, as
 * `create_template` does with its document.
 */
export const SET_SELLER_PROFILE_LOGO_INPUT_SCHEMA = nullAsAbsent(
  v.pipe(
    v.strictObject({
      seller_profile_id: uuidInputSchema("Issuer profile ID"),
      file: v.optional(OPENAI_FILE_REFERENCE_SCHEMA),
      logo_base64: v.optional(
        v.pipe(
          nonEmptyStringSchema,
          v.maxLength(MAX_INLINE_LOGO_BASE64_LENGTH),
          v.description("The image, base64-encoded, when file is unavailable"),
        ),
      ),
    }),
    v.forward(
      v.partialCheck(
        [["file"], ["logo_base64"]],
        ({ file, logo_base64 }) =>
          file !== undefined || logo_base64 !== undefined,
        "Provide the logo: file, or logo_base64",
      ),
      ["logo_base64"],
    ),
  ),
);

type SetSellerProfileLogoInput = v.InferOutput<
  typeof SET_SELLER_PROFILE_LOGO_INPUT_SCHEMA
>;

type HostFileReference = v.InferOutput<typeof OPENAI_FILE_REFERENCE_SCHEMA>;

export const SET_SELLER_PROFILE_LOGO_OUTPUT_SCHEMA = v.strictObject({
  sellerProfileId: v.string(),
  logoFormat: v.picklist(SELLER_LOGO_FORMATS),
});

const STORED_LOGO_SCHEMA = v.object({
  logoFormat: v.picklist(SELLER_LOGO_FORMATS),
});

type SetSellerProfileLogoOutput = v.InferInput<
  typeof SET_SELLER_PROFILE_LOGO_OUTPUT_SCHEMA
>;

export const SET_SELLER_PROFILE_LOGO_TOOL_DEFINITION = defineValibotMcpTool({
  consumesServices: true,
  _meta: {
    "openai/fileParams": ["file"],
  },
  annotations: {
    title: "Set issuer profile logo",
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
    readOnlyHint: false,
  },
  description:
    "Set an issuer profile's invoice logo, replacing any. Image as file " +
    `(up to ${MAX_LOGO_MEGABYTES} MB) or logo_base64 (up to ` +
    `${MAX_INLINE_LOGO_BYTES} bytes): ${ACCEPTED_LOGO_TYPES}. ` +
    "Remove with seller-profiles.logo.delete.",
  inputSchema: SET_SELLER_PROFILE_LOGO_INPUT_SCHEMA,
  jsonSchemaProjectionWaiver: {
    ignoreActions: ["partial_check"],
    reason: "The one-logo-source check remains runtime-only.",
  },
  access: "write",
  // The logo routes refuse the demo account; so does the tool.
  accountAccess: "standard",
  permissions: {
    type: "all",
    permissions: { organizationSettings: ["update"] },
  },
  anonymized: { exposure: "excluded", reason: "write" },
  feature: "FEATURE_TIME_BILLING",
  featureId: "time-billing",
  name: TOOL_NAME,
  scope: "stella:billing_write",
});

/** Bytes that came from the caller, before anything checks what they are. */
type ResolvedLogoBytes =
  | { status: "ok"; bytes: Uint8Array }
  | { status: "error"; result: InternalToolErrorResult };

/** Which input the caller supplied the logo through; issues point at it. */
type LogoSource =
  | { type: "file"; file: HostFileReference }
  | { type: "base64"; logoBase64: string };

const LOGO_SOURCE_ISSUE_PATH = {
  file: "file",
  base64: "logo_base64",
} as const satisfies Record<LogoSource["type"], string>;

const logoSourceOf = ({
  file,
  logo_base64,
}: SetSellerProfileLogoInput): LogoSource => {
  if (file !== undefined) {
    return { type: "file", file };
  }
  if (logo_base64 !== undefined) {
    return { type: "base64", logoBase64: logo_base64 };
  }
  // SAFETY: the input schema's partial check requires one of the two.
  return panic("set_seller_profile_logo input carries no logo source");
};

const decodeBase64Logo = (logoBase64: string): ResolvedLogoBytes => {
  const bytes = Buffer.from(logoBase64, "base64");
  // base64 decoding drops characters outside the alphabet; nothing left means
  // the input was not base64 at all.
  if (bytes.byteLength === 0) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "validation_error",
        message: "logo_base64 is not valid base64",
        issues: [
          { path: "logo_base64", message: "logo_base64 is not valid base64" },
        ],
        hint: "Base64-encode the image file's bytes verbatim and pass the result as logo_base64, or attach the file as 'file'.",
      }),
    };
  }
  return { status: "ok", bytes: new Uint8Array(bytes) };
};

export type SellerLogoUploadDependencies = {
  download: typeof safeOutboundFetchBytes;
  invoke: typeof invokeWriteCapability;
  put: typeof putPresignedFile;
};

const DEFAULT_SELLER_LOGO_UPLOAD_DEPENDENCIES = {
  download: safeOutboundFetchBytes,
  invoke: invokeWriteCapability,
  put: putPresignedFile,
} satisfies SellerLogoUploadDependencies;

/**
 * The bytes behind a host file reference, through the SSRF-vetted outbound
 * fetch `upload_document_version` uses, cut off at the logo upload limit.
 */
const downloadHostFileLogo = async ({
  context,
  download,
  file,
}: {
  context: AuthorizedMcpRequestContext;
  download: SellerLogoUploadDependencies["download"];
  file: HostFileReference;
}): Promise<ResolvedLogoBytes> => {
  const permit = context.thirdPartyOutboundPermit;
  if (permit === undefined) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "permission_denied",
        message:
          "This tool reaches a third-party service and runs only as a direct tool call",
        hint: "Call the tool directly instead of from a script.",
      }),
    };
  }
  const downloaded = await download({
    maxBytes: SELLER_LOGO_MAX_UPLOAD_BYTES,
    permit,
    timeoutMs: HOST_FILE_DOWNLOAD_TIMEOUT_MS,
    url: file.download_url,
  });
  if (Result.isError(downloaded) || !downloaded.value.ok) {
    return {
      status: "error",
      result: structuredErrorResult({
        code: "validation_error",
        message: "The attached file could not be downloaded",
        issues: [
          {
            path: "file",
            message: "The attached file could not be downloaded",
          },
        ],
        hint:
          `Attach an image no larger than ${MAX_LOGO_MEGABYTES} MB and retry ` +
          "before its temporary download URL expires.",
      }),
    };
  }
  return { status: "ok", bytes: new Uint8Array(downloaded.value.body) };
};

const resolveLogoBytes = async ({
  context,
  download,
  source,
}: {
  context: AuthorizedMcpRequestContext;
  download: SellerLogoUploadDependencies["download"];
  source: LogoSource;
}): Promise<ResolvedLogoBytes> => {
  switch (source.type) {
    case "file":
      return await downloadHostFileLogo({
        context,
        download,
        file: source.file,
      });
    case "base64":
      return decodeBase64Logo(source.logoBase64);
    default:
      source satisfies never;
      return panic("Unhandled seller logo source");
  }
};

// Markup that may precede an SVG root: a byte order mark, whitespace, an XML
// declaration, comments and a doctype without an internal subset.
const SVG_ROOT_PATTERN =
  /^﻿?\s*(?:<\?xml[^>]*\?>\s*)?(?:(?:<!--[\s\S]*?-->|<!DOCTYPE[^>[]*>)\s*)*<svg[\s>/]/iu;

/** Enough of the file to pass a long declaration and licence comment. */
const SVG_SNIFF_BYTES = 8192;

/**
 * The upload type the bytes are, or `undefined` for anything else. Raster
 * types are read from their magic bytes; an SVG from its root element. The
 * route's scan checks the declared type against the bytes again.
 */
export const sniffSellerLogoMimeType = (
  bytes: Uint8Array,
): SellerLogoUploadMimeType | undefined => {
  if (bytes.byteLength === 0) {
    return undefined;
  }
  for (const mimeType of ["image/png", "image/jpeg"] as const) {
    if (declaredMimeMatchesMagic(mimeType, bytes)) {
      return mimeType;
    }
  }
  const { text } = decodeDeclared(bytes.subarray(0, SVG_SNIFF_BYTES), {
    contentType: "image/svg+xml",
  });
  return SVG_ROOT_PATTERN.test(text) ? "image/svg+xml" : undefined;
};

class SellerLogoUploadContractError extends TaggedError(
  "SellerLogoUploadContractError",
)<{ message: string }> {}

/**
 * A refusal from the logo routes, passed through. An expired or lost upload
 * slot is the tool's own transport, so its next step is to call the tool
 * again rather than the route-level steps the HTTP hint names.
 */
const passRefusalThrough = (
  failed: Extract<CapabilityResult, { status: "error" }>,
): InternalToolErrorResult => {
  const { error } = failed.result;
  if (
    error.type === "structured" &&
    error.issues?.some(
      ({ code }) => code === SELLER_LOGO_REFUSAL_CODE.uploadUnavailable,
    ) === true
  ) {
    return {
      status: "error",
      error: {
        ...error,
        hint: `Call ${TOOL_NAME} again with the same logo.`,
      },
    };
  }
  return failed.result;
};

/**
 * Read the logo from the caller, refuse anything that is not an accepted
 * image, then open an upload, PUT the bytes and store them through the same
 * capabilities the web app calls.
 */
export const setSellerProfileLogo = async ({
  context,
  dependencies = DEFAULT_SELLER_LOGO_UPLOAD_DEPENDENCIES,
  input,
}: {
  context: AuthorizedMcpRequestContext;
  dependencies?: SellerLogoUploadDependencies | undefined;
  input: SetSellerProfileLogoInput;
}): Promise<TypedMcpToolResponse<SetSellerProfileLogoOutput>> => {
  const source = logoSourceOf(input);
  const issuePath = LOGO_SOURCE_ISSUE_PATH[source.type];
  const resolved = await resolveLogoBytes({
    context,
    download: dependencies.download,
    source,
  });
  if (resolved.status === "error") {
    return resolved.result;
  }
  const { bytes } = resolved;
  if (bytes.byteLength === 0) {
    return structuredErrorResult({
      code: "validation_error",
      message: "The logo is empty",
      issues: [{ path: issuePath, message: "The logo is empty" }],
      hint: "Send the image file itself.",
    });
  }
  if (bytes.byteLength > SELLER_LOGO_MAX_UPLOAD_BYTES) {
    return structuredErrorResult({
      code: "validation_error",
      message: `The logo is larger than ${SELLER_LOGO_MAX_UPLOAD_BYTES} bytes`,
      issues: [
        {
          path: issuePath,
          message: `The logo is larger than ${SELLER_LOGO_MAX_UPLOAD_BYTES} bytes`,
        },
      ],
      hint: `Ask the user for a logo image no larger than ${MAX_LOGO_MEGABYTES} MB.`,
    });
  }
  const mimeType = sniffSellerLogoMimeType(bytes);
  if (mimeType === undefined) {
    return structuredErrorResult({
      code: "validation_error",
      message: "The logo is not an SVG, PNG or JPEG image",
      issues: [
        {
          path: issuePath,
          code: SELLER_LOGO_INVALID_CODE.unsupported_type,
          message: "The logo is not an SVG, PNG or JPEG image",
        },
      ],
      hint: UNSUPPORTED_LOGO_HINT,
    });
  }

  const params = { sellerProfileId: input.seller_profile_id };
  const opened = await dependencies.invoke({
    context,
    args: {
      capability: SELLER_LOGO_UPLOAD_CAPABILITY.reserve,
      input: {
        params,
        body: {
          mimeType,
          size: bytes.byteLength,
          sha256Hex: createSha256().update(bytes).digest("hex"),
        },
      },
    },
  });
  if (opened.status === "error") {
    return passRefusalThrough(opened);
  }
  const reservation = parseUploadReservation(opened.payload);
  if (reservation === null) {
    return internalFailureResult(
      new SellerLogoUploadContractError({
        message: `${SELLER_LOGO_UPLOAD_CAPABILITY.reserve} returned an invalid reservation`,
      }),
      "mcp.sellerLogoUpload.invalidReservation",
    );
  }

  // An upload that never arrives is tagged temporary and expires with its
  // slot, so a failed PUT leaves nothing to clean up.
  const put = await dependencies.put({ bytes, reservation });
  if (Result.isError(put) || !put.value.ok) {
    return structuredErrorResult({
      code: "internal_error",
      message: "The logo could not be transferred to stella storage",
      hint: `Call ${TOOL_NAME} again with the same logo.`,
      retryable: true,
    });
  }

  const stored = await dependencies.invoke({
    context,
    args: {
      capability: SELLER_LOGO_UPLOAD_CAPABILITY.store,
      input: { params, body: { uploadId: reservation.uploadId, mimeType } },
    },
  });
  if (stored.status === "error") {
    return passRefusalThrough(stored);
  }
  const parsedStored = v.safeParse(STORED_LOGO_SCHEMA, stored.payload);
  if (!parsedStored.success) {
    return internalFailureResult(
      new SellerLogoUploadContractError({
        message: `${SELLER_LOGO_UPLOAD_CAPABILITY.store} returned an invalid result`,
      }),
      "mcp.sellerLogoUpload.invalidStoredResult",
    );
  }
  return structuredEgressPlan({
    payload: {
      sellerProfileId: input.seller_profile_id,
      logoFormat: parsedStored.output.logoFormat,
    },
    textFields: [],
  });
};

export const handleSetSellerProfileLogoTool: TypedMcpToolHandler<
  SetSellerProfileLogoOutput
> = async ({ args, context }) => {
  const parsed = v.safeParse(
    SET_SELLER_PROFILE_LOGO_TOOL_DEFINITION.inputSchemaSource,
    args,
  );
  if (!parsed.success) {
    return validationErrorResult(parsed.issues);
  }
  return await setSellerProfileLogo({
    context,
    dependencies: context.testDependencies?.sellerLogoUpload,
    input: parsed.output,
  });
};

export const SET_SELLER_PROFILE_LOGO_OUTPUT_CONTRACT = defineMcpToolOutput(
  SET_SELLER_PROFILE_LOGO_OUTPUT_SCHEMA,
);
