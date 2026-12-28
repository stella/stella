import { panic } from "better-result";

import type {
  CorrespondenceAuthCheck,
  CorrespondenceAuthentication,
  CorrespondenceDeliveryProvenance,
  CorrespondenceProvenance,
} from "@stll/api-contract/correspondence";

import type { TranslationKey } from "@/i18n/types";

const DELIVERY_LABEL_KEYS = {
  direct: {
    pass: "correspondence.deliveredByAuthenticated",
    other: "correspondence.deliveredBy",
  },
  forwarded_inline: {
    pass: "correspondence.forwardedByAuthenticated",
    other: "correspondence.forwardedBy",
  },
  forwarded_attachment: {
    pass: "correspondence.forwardedByAuthenticated",
    other: "correspondence.forwardedBy",
  },
} as const satisfies Record<
  CorrespondenceDeliveryProvenance["intake"],
  Record<"pass" | "other", TranslationKey>
>;

const ORIGINAL_SENDER_LABEL_KEYS = {
  direct: "emailViewer.from",
  forwarded_inline: "correspondence.originalSenderUnverified",
  forwarded_attachment: "correspondence.originalSenderUnverified",
} as const satisfies Record<
  CorrespondenceDeliveryProvenance["intake"],
  TranslationKey
>;

/**
 * `origin` names who brought the message in; `originalSenderLabel` says
 * whether the sender it names is only stated.
 */
export const correspondenceProvenancePresentation = (
  provenance: CorrespondenceProvenance,
) => {
  const signatureDomain =
    provenance.originalSignature?.status === "verified"
      ? provenance.originalSignature.domain
      : null;
  switch (provenance.source) {
    case "delivery":
      return {
        origin: {
          type: "delivery",
          label:
            DELIVERY_LABEL_KEYS[provenance.intake][
              provenance.authenticatedSender.dmarc === "pass" ? "pass" : "other"
            ],
          sender: provenance.authenticatedSender.address,
        },
        originalSenderLabel: ORIGINAL_SENDER_LABEL_KEYS[provenance.intake],
        signatureDomain,
      } as const;
    case "upload":
      // An uploaded file's headers are its own assertions; only a DKIM
      // signature over the file can be verified.
      return {
        origin: { type: "upload", sourceEntityId: provenance.sourceEntityId },
        originalSenderLabel: "correspondence.originalSenderUnverified",
        signatureDomain,
      } as const;
    default:
      provenance satisfies never;
      return panic("Unhandled correspondence source");
  }
};

/**
 * Whether the reader must be warned that the sender may not be who the
 * message says. DMARC answers for the address the reader sees, so its answer
 * stands: a forwarded message fails SPF and still passes DMARC. Without one,
 * a failed SPF or DKIM is the only sign there is. A check that could not run
 * is no failure.
 */
export const senderUnconfirmed = ({
  dkim,
  dmarc,
  spf,
}: Pick<CorrespondenceAuthentication, CorrespondenceAuthCheck>): boolean => {
  switch (dmarc) {
    case "pass":
      return false;
    case "fail":
      return true;
    case "none":
    case "unknown":
      return spf === "fail" || dkim === "fail";
    default:
      dmarc satisfies never;
      return panic("Unknown DMARC result");
  }
};
