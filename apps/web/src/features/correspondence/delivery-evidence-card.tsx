import { useTranslations } from "use-intl";

import type { DeliveryEvidence } from "@stll/api-contract/signature";

import { EnvelopeCard, EnvelopeField } from "./envelope-field";

// Keep the event URI and the stated time zone intact. An ERDS event may
// describe a rejection or relay, so it does not establish a delivery date.
export const DeliveryEvidenceCard = ({
  evidence: { evidenceId, eventId, eventTime, messageId },
}: {
  evidence: DeliveryEvidence;
}) => {
  const t = useTranslations();
  return (
    <EnvelopeCard>
      <h3 className="col-span-full text-sm font-medium">
        {t("correspondence.dataBox.deliveryEvents")} · {t("common.unverified")}
      </h3>
      <EnvelopeField label={t("common.reference")}>
        <bdi>{evidenceId}</bdi>
      </EnvelopeField>
      {messageId !== null && (
        <EnvelopeField label={t("correspondence.dataBox.messageId")}>
          <bdi>{messageId}</bdi>
        </EnvelopeField>
      )}
      <EnvelopeField label={t("common.type")}>
        <bdi>{eventId}</bdi>
      </EnvelopeField>
      <EnvelopeField label={t("common.date")}>
        <bdi dir="ltr">{eventTime}</bdi>
      </EnvelopeField>
    </EnvelopeCard>
  );
};
