import { Result } from "better-result";

import type { AIRanOnAcrossCalls } from "@stll/api-contract/ai-execution";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  FileDeliveryCapacityError,
  storeFileDelivery,
  type StoreFileDeliveryOptions,
} from "@/api/lib/file-delivery/store";
import type { FillDiagnostics } from "@/api/lib/templates/template-fill-completion";

export type RenderedTemplateFill = {
  body: Uint8Array;
  contentType: string;
  diagnostics: FillDiagnostics;
  /** Where its AI fields and conditions were answered; null with none. */
  ranOn: AIRanOnAcrossCalls | null;
  fileName: string;
};

type DeliverTemplateFillOptions = Omit<
  StoreFileDeliveryOptions,
  "bytes" | "contentType" | "fileName" | "kind"
> & {
  filled: RenderedTemplateFill;
};

export const deliverTemplateFill = async ({
  filled: { body, contentType, diagnostics, fileName, ranOn },
  ...caller
}: DeliverTemplateFillOptions) => {
  const stored = await storeFileDelivery({
    ...caller,
    bytes: body,
    contentType,
    fileName,
    kind: "delivery",
  });
  if (stored.isErr()) {
    const { cause } = stored.error;
    return Result.err(
      cause instanceof FileDeliveryCapacityError
        ? new HandlerError({
            status: 429,
            code: "rate_limited",
            message: cause.message,
            hint: "Wait for an earlier download to expire, then try again.",
          })
        : new HandlerError({
            status: 502,
            code: "upstream_unavailable",
            message: "The filled document could not be prepared for download.",
            cause,
          }),
    );
  }
  return Result.ok({ download: stored.value.delivery, diagnostics, ranOn });
};
