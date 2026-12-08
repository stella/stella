import { TaggedError } from "better-result";

import type { SellerLogoInvalidReason } from "@stll/api-contract/seller-logo";
import { declareFingerprintFields } from "@stll/errors";

/** An uploaded logo that cannot become a printable image. */
export class SellerLogoInvalidError extends TaggedError(
  "SellerLogoInvalidError",
)<{ reason: SellerLogoInvalidReason; message: string }> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}
