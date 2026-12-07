import * as v from "valibot";

import { API_STORABLE_INSTANT_CHECK } from "@stll/api-contract/api-date";
import {
  booleanFromString,
  numberFromString,
} from "@stll/api-contract/http-input";
import { sha256Hex } from "@stll/sha256/bun";

import {
  issueFileDeliveryLink,
  type OwnedDeliveryFile,
} from "@/api/lib/file-delivery/grant";
import {
  extractFileDeliveryText,
  fileDeliveryTextCursorSchema,
  fileDeliveryTextSchema,
} from "@/api/lib/file-delivery/text";
import { sanitizeFilename } from "@/api/lib/sanitize-filename";

export const fileDeliverySchema = v.strictObject({
  fileName: v.string(),
  contentType: v.string(),
  sizeBytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
  downloadUrl: v.pipe(v.string(), v.url()),
  expiresAt: v.pipe(v.string(), v.isoTimestamp(), API_STORABLE_INSTANT_CHECK),
  source_url: v.optional(v.pipe(v.string(), v.url())),
  text: v.optional(fileDeliveryTextSchema),
});

export type FileDelivery = v.InferOutput<typeof fileDeliverySchema>;

const includeTextDescription =
  "Include a bounded window of the existing PDF or DOCX text layer. If the file is a scan, save it into a matter to use background OCR.";

/**
 * The tool input that asks for text. A tool reads further windows through
 * read_file_delivery_text, so it takes no cursor here.
 */
export const fileDeliveryTextInput = {
  include_text: v.optional(
    v.pipe(v.boolean(), v.description(includeTextDescription)),
  ),
};

/** The same choice on an API route, named in the route's camelCase. */
const fileDeliveryRouteTextInput = <
  TIncludeText extends v.GenericSchema<unknown, boolean>,
  TTextCursor extends v.GenericSchema<unknown, number>,
>(
  includeText: TIncludeText,
  textCursor: TTextCursor,
) => ({
  includeText: v.optional(
    v.pipe(includeText, v.description(includeTextDescription)),
  ),
  textCursor: v.optional(
    v.pipe(
      textCursor,
      v.description(
        "Pass the prior text.nextCursor with includeText to read the next window.",
      ),
    ),
  ),
});

/** A route body's text choice. */
export const fileDeliveryRestTextInput = fileDeliveryRouteTextInput(
  v.boolean(),
  fileDeliveryTextCursorSchema,
);

/** A route query's text choice, read from its string values. */
export const fileDeliveryRestTextQuery = fileDeliveryRouteTextInput(
  booleanFromString(),
  numberFromString(fileDeliveryTextCursorSchema),
);

export const fileDeliveryUrlSchema = v.pipe(
  v.string(),
  v.url(),
  v.maxLength(9000),
  v.description(
    "The downloadUrl returned by a stella file tool. Use it before expiresAt.",
  ),
);

export const fileDeliverySaveInput = {
  download_url: v.optional(fileDeliveryUrlSchema),
};

export const fileDeliveryTextReadInput = {
  download_url: fileDeliveryUrlSchema,
  text_cursor: v.pipe(
    fileDeliveryTextCursorSchema,
    v.description(
      "Pass the prior FileDelivery text.nextCursor, or 0 to start at the beginning.",
    ),
  ),
};

type DeliveryOwner = Pick<
  OwnedDeliveryFile,
  "organizationId" | "userId" | "source"
>;

export const describeFileDelivery = ({
  fileName,
  contentType,
  sizeBytes,
  sha256,
  downloadUrl,
  expiresAt,
  source_url: sourceUrl,
  text,
  owner,
}: FileDelivery & { owner?: DeliveryOwner }): FileDelivery => ({
  fileName,
  contentType,
  sizeBytes,
  sha256,
  ...issueFileDeliveryLink({
    url: downloadUrl,
    expiresAt,
    ownedFile:
      owner === undefined
        ? undefined
        : { ...owner, fileName, contentType, sizeBytes, sha256 },
  }),
  ...(sourceUrl === undefined ? {} : { source_url: sourceUrl }),
  ...(text === undefined ? {} : { text }),
});

type DeliverFileOptions = Omit<
  FileDelivery,
  "sizeBytes" | "sha256" | "text"
> & {
  bytes: Uint8Array;
  includeText?: boolean | undefined;
  textCursor?: number | undefined;
  /** The bytes' SHA-256 (hex) when the caller already computed it. */
  sha256?: string | undefined;
  owner?: DeliveryOwner;
};

export const deliverFile = async ({
  bytes,
  includeText,
  textCursor,
  sha256 = sha256Hex(bytes),
  ...file
}: DeliverFileOptions): Promise<FileDelivery> => {
  const text = await extractFileDeliveryText({
    bytes,
    contentType: file.contentType,
    fileName: sanitizeFilename(file.fileName),
    includeText,
    cursor: textCursor,
  });
  return describeFileDelivery({
    ...file,
    sizeBytes: bytes.byteLength,
    sha256,
    text,
  });
};
