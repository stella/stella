import { declaredMimeMatchesMagic } from "@/api/lib/file-scan/magic";
import { scanMediaType } from "@/api/lib/file-scan/media-type";
import { hasZipMagic, ZIP_BASED_MEDIA_TYPES } from "@/api/lib/file-scan/zip";
import { isEncryptedOoxmlContainer } from "@/api/lib/files/encrypted-ooxml";

/**
 * How the bytes contradict a declared media type, or null when they do not.
 * Text types and types without a known signature are never contradicted.
 */
export const declaredTypeConflict = (
  declaredMimeType: string,
  bytes: Uint8Array,
): "corrupt-zip" | "mime-magic-mismatch" | null => {
  // A password-protected Office document is a CFB container around the
  // encrypted zip, not a zip; it is accepted under its declared type and
  // recorded as encrypted, like an encrypted PDF.
  if (
    ZIP_BASED_MEDIA_TYPES.has(scanMediaType(declaredMimeType)) &&
    !hasZipMagic(bytes) &&
    !isEncryptedOoxmlContainer(declaredMimeType, bytes)
  ) {
    return "corrupt-zip";
  }
  return declaredMimeMatchesMagic(declaredMimeType, bytes)
    ? null
    : "mime-magic-mismatch";
};
