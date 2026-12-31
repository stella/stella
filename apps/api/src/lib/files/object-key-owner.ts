import { isUuid } from "@stll/uuid-codec";

/** The shape the auth provider's generator gives an id: base62, or a UUID. */
const OWNER_ID = /^[A-Za-z0-9]{32}$/u;

/**
 * Copies made to be downloaded. A hold keeps the records they were generated
 * from, never the copy, which expires by itself.
 */
const EXPORT_PREFIXES: ReadonlySet<string> = new Set([
  "account-exports",
  "exports",
]);

const LEGACY_UPLOAD_PREFIX = "tmp";

/**
 * Who a stored object belongs to, as its key says:
 * - `owned`: `{organization or uploader}/…`. The organization's holds decide.
 *   `idShaped` is false for a first segment no generator makes, which only a
 *   row in the database can prove to be an owner.
 * - `legacy-upload`: `tmp/{upload}`. The upload's row names its matter.
 * - `export`: a copy no hold keeps.
 * - `unknown`: no known owner, so nothing can say whether a hold keeps it.
 */
export type ObjectKeyOwner =
  | { type: "owned"; ownerId: string; idShaped: boolean }
  | { type: "legacy-upload"; uploadId: string }
  | { type: "export" }
  | { type: "unknown" };

export const objectKeyOwner = (objectKey: string): ObjectKeyOwner => {
  const [first = "", second = "", ...rest] = objectKey.split("/");
  if (first === "" || second === "") {
    return { type: "unknown" };
  }
  if (EXPORT_PREFIXES.has(first)) {
    return { type: "export" };
  }
  if (first === LEGACY_UPLOAD_PREFIX) {
    return rest.length === 0 && isUuid(second)
      ? { type: "legacy-upload", uploadId: second }
      : { type: "unknown" };
  }
  return {
    type: "owned",
    ownerId: first,
    idShaped: OWNER_ID.test(first) || isUuid(first),
  };
};
