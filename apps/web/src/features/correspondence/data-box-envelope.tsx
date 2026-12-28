import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type {
  CorrespondenceDataBoxContactMatches,
  CorrespondenceDataBoxContacts,
} from "@stll/api-contract/correspondence";
import type {
  DataBoxEnvelope as Envelope,
  DataBoxMessageStatus,
  DataBoxParty,
} from "@stll/api-contract/data-box";
import { Heading } from "@stll/ui/heading";

import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";

import { DATA_BOX_DIRECTION_LABEL_KEYS } from "./data-box-direction";
import { EnvelopeCard, EnvelopeField as Field } from "./envelope-field";

const ACCEPTANCE_LABEL_KEYS = {
  accepted_by_fiction: "correspondence.dataBox.acceptedByFiction",
  accepted_by_login: "correspondence.dataBox.acceptedByLogin",
} as const satisfies Record<
  Extract<DataBoxMessageStatus, "accepted_by_fiction" | "accepted_by_login">,
  TranslationKey
>;

const Party = ({
  party,
  contacts,
}: {
  party: DataBoxParty;
  contacts: CorrespondenceDataBoxContactMatches | null;
}) => {
  const t = useTranslations();
  return (
    <span className="flex flex-col gap-0.5">
      {party.name && <bdi dir="auto">{party.name}</bdi>}
      <bdi className="text-muted-foreground font-mono text-xs" dir="ltr">
        {party.boxId}
      </bdi>
      {contacts?.matches.map((contact) => (
        <Link
          className="text-xs underline-offset-2 hover:underline"
          key={contact.contactId}
          params={{ contactId: contact.contactId }}
          to="/contacts/$contactId"
        >
          <bdi dir="auto">
            {t("correspondence.dataBox.contact", { name: contact.displayName })}
          </bdi>
        </Link>
      ))}
      {contacts?.hasMore && (
        <span className="text-muted-foreground text-xs">
          {t("correspondence.dataBox.moreContacts")}
        </span>
      )}
    </span>
  );
};

const references = (party: DataBoxParty) =>
  [party.referenceNumber, party.fileMark].filter((value) => value !== null);

/** When it reached the box and when it counts as served: these decide
 *  deadlines. */
export const DataBoxDates = ({ envelope }: { envelope: Envelope }) => {
  const t = useTranslations();
  const format = useFormatter();
  const formatTime = (value: string) =>
    format.dateTime(new Date(value), MEDIUM_DATE_SHORT_TIME_FORMAT);
  const acceptance =
    envelope.status === "accepted_by_fiction" ||
    envelope.status === "accepted_by_login"
      ? ACCEPTANCE_LABEL_KEYS[envelope.status]
      : null;
  return (
    <>
      {envelope.deliveredAt && (
        <Field label={t("correspondence.dataBox.deliveredAt")}>
          {formatTime(envelope.deliveredAt)}
        </Field>
      )}
      {envelope.acceptedAt && (
        <Field label={t("correspondence.dataBox.acceptedAt")}>
          {formatTime(envelope.acceptedAt)}
          {acceptance && (
            <>
              {/* Without a space the last Arabic letter of the time joins on. */}{" "}
              <span className="text-muted-foreground ms-1 text-xs">
                {t(acceptance)}
              </span>
            </>
          )}
        </Field>
      )}
    </>
  );
};

/** What the file states beside its parties and its dates. */
export const DataBoxFacts = ({ envelope }: { envelope: Envelope }) => {
  const t = useTranslations();
  const senderReferences = references(envelope.sender);
  const recipientReferences = references(envelope.recipient);
  return (
    <>
      {senderReferences.length > 0 && (
        <Field label={t("correspondence.dataBox.senderReference")}>
          <bdi dir="auto">{senderReferences.join(" · ")}</bdi>
        </Field>
      )}
      {recipientReferences.length > 0 && (
        <Field label={t("correspondence.dataBox.recipientReference")}>
          <bdi dir="auto">{recipientReferences.join(" · ")}</bdi>
        </Field>
      )}
      <Field label={t("correspondence.dataBox.messageId")}>
        <bdi className="font-mono" dir="ltr">
          {envelope.messageId}
        </bdi>
      </Field>
      {envelope.personalDelivery === true && (
        <Field label={t("correspondence.dataBox.delivery")}>
          {t("correspondence.dataBox.personalDelivery")}
        </Field>
      )}
    </>
  );
};

type DataBoxPartiesProps = {
  contacts: CorrespondenceDataBoxContacts | null;
  envelope: Envelope;
};

/** Each box with its contacts, and whom the message is meant for. */
export const DataBoxParties = ({ contacts, envelope }: DataBoxPartiesProps) => {
  const t = useTranslations();
  return (
    <>
      <Field label={t("emailViewer.from")}>
        <Party contacts={contacts?.sender ?? null} party={envelope.sender} />
      </Field>
      <Field label={t("correspondence.dataBox.recipient")}>
        <Party
          contacts={contacts?.recipient ?? null}
          party={envelope.recipient}
        />
        {envelope.toHands && (
          <span className="text-muted-foreground mt-1 block text-xs">
            <bdi dir="auto">
              {t("correspondence.dataBox.toHands", { name: envelope.toHands })}
            </bdi>
          </span>
        )}
      </Field>
    </>
  );
};

/**
 * A data-box message's envelope as stated in its `.zfo` file, with the
 * contacts whose data boxes list the sender or recipient box when the record
 * carries them; without them the envelope renders without contact links.
 */
export const DataBoxEnvelope = ({
  envelope,
  contacts,
  titleKey = "correspondence.dataBox.statedInFile",
}: DataBoxPartiesProps & {
  titleKey?:
    | "correspondence.dataBox.statedInFile"
    | "correspondence.dataBox.deliveryReceipt";
}) => {
  const t = useTranslations();
  const direction = DATA_BOX_DIRECTION_LABEL_KEYS[envelope.directionBasis];
  return (
    <EnvelopeCard>
      <div className="col-span-full space-y-1">
        <Heading level={2} variant="label">
          {t(titleKey)}
        </Heading>
        {direction !== null && (
          <p className="text-muted-foreground text-xs">{t(direction)}</p>
        )}
      </div>
      <DataBoxParties contacts={contacts} envelope={envelope} />
      <DataBoxDates envelope={envelope} />
      <DataBoxFacts envelope={envelope} />
    </EnvelopeCard>
  );
};
