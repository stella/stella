/**
 * The logo an issuer profile prints at the head of its invoices.
 *
 * An upload is an SVG, PNG or JPEG. An SVG is rendered to PNG on the server,
 * so a stored logo is always one of the raster formats.
 */
export const SELLER_LOGO_UPLOAD_MIME_TYPES = [
  "image/svg+xml",
  "image/png",
  "image/jpeg",
] as const;

export type SellerLogoUploadMimeType =
  (typeof SELLER_LOGO_UPLOAD_MIME_TYPES)[number];

export const SELLER_LOGO_FORMATS = ["png", "jpeg"] as const;

export type SellerLogoFormat = (typeof SELLER_LOGO_FORMATS)[number];

/** The stored format's media type, for serving it back. */
export const SELLER_LOGO_FORMAT_MIME_TYPE = {
  png: "image/png",
  jpeg: "image/jpeg",
} as const satisfies Record<SellerLogoFormat, SellerLogoUploadMimeType>;

/** A logo is a small image; this bounds the upload, not the stored size. */
export const SELLER_LOGO_MAX_UPLOAD_BYTES = 2 * 1024 * 1024;

/** Why an upload is not an image the invoice can print. */
export const SELLER_LOGO_INVALID_REASON = {
  unreadableSvg: "unreadable_svg",
  externalReference: "external_reference",
  emptyDrawing: "empty_drawing",
  unreadableImage: "unreadable_image",
  oversizedImage: "oversized_image",
  unsupportedType: "unsupported_type",
} as const;

export type SellerLogoInvalidReason =
  (typeof SELLER_LOGO_INVALID_REASON)[keyof typeof SELLER_LOGO_INVALID_REASON];

/**
 * The refusal code of each invalid-upload reason: one code per reason, so a
 * client states the reason in its own language rather than relaying the
 * server's message.
 */
export const SELLER_LOGO_INVALID_CODE = {
  unreadable_svg: "seller_logo_unreadable_svg",
  external_reference: "seller_logo_external_reference",
  empty_drawing: "seller_logo_empty_drawing",
  unreadable_image: "seller_logo_unreadable_image",
  oversized_image: "seller_logo_oversized_image",
  unsupported_type: "seller_logo_unsupported_type",
} as const satisfies Record<SellerLogoInvalidReason, `seller_logo_${string}`>;

export const SELLER_LOGO_REFUSAL_CODE = {
  /** The upload slot expired, was used, or its bytes never arrived intact. */
  uploadUnavailable: "seller_logo_upload_unavailable",
  /** The stored logo could not be read back to render a document. */
  unreadable: "invoice_seller_logo_unreadable",
} as const;

export type SellerLogoRefusalCode =
  | (typeof SELLER_LOGO_REFUSAL_CODE)[keyof typeof SELLER_LOGO_REFUSAL_CODE]
  | (typeof SELLER_LOGO_INVALID_CODE)[SellerLogoInvalidReason];
