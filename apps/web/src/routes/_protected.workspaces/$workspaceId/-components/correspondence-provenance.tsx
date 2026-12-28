import { useTranslations } from "use-intl";

import type { CorrespondenceDeliveryProvenance } from "@stll/api-contract/correspondence";

import { correspondenceProvenancePresentation } from "./correspondence-provenance.logic";
import { OriginalSignature } from "./original-signature";

/** Who brought a delivered message in. */
export const CorrespondenceProvenance = ({
  record,
}: {
  record: CorrespondenceDeliveryProvenance;
}) => {
  const t = useTranslations();
  const { origin, signatureDomain } =
    correspondenceProvenancePresentation(record);
  return (
    origin.type === "delivery" && (
      <div className="flex flex-col gap-1 text-sm">
        <span className="wrap-anywhere">
          {t.rich(origin.label, {
            sender: origin.sender,
            address: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
          })}
        </span>
        <OriginalSignature domain={signatureDomain} />
      </div>
    )
  );
};
