import { PLAIN_TEXT_MIME_TYPE } from "@stll/api-contract/mime-types";

import { buildDeliveryTree } from "@/features/correspondence/delivery-upload";

export const DELIVERY_DETAILS_LIMIT = 16_384;

// Portal Informacyjny 3.0 §5.1, "Szczegóły doręczenia". The copied
// details identify the folder. Only the original PDF is an EPOK receipt.
const IDENTIFIER = /^Identyfikator\s*:\s*([A-Z]{2}\/D\/[0-9]{10})$/u;
const SIGNATURE =
  /^Sygnatura(?: akt)?\s*:\s*([\p{L}\p{N}][\p{L}\p{N} .()-]{0,60}\/\d{2,4}(?:\/[\p{L}\p{N}.-]{1,12})?)$/u;

export const readDelivery = (details: string) => {
  if (details.length > DELIVERY_DETAILS_LIMIT) {
    return null;
  }
  // Copying a portal table can put the value below its label.
  const lines = details
    .replace(
      /^(Identyfikator|Sygnatura(?: akt)?)[ \t]*:[ \t]*(?:\r\n?|\n)/gmu,
      "$1: ",
    )
    .split(/\r\n?|\n/u)
    .map((line) => line.trim().replace(/\s+/gu, " "));
  const identifiers = lines.filter((line) => /^Identyfikator\b/u.test(line));
  const signatures = lines.filter((line) => /^Sygnatura\b/u.test(line));
  if (identifiers.length !== 1 || signatures.length !== 1) {
    return null;
  }
  const id = identifiers.at(0)?.match(IDENTIFIER)?.[1];
  const signature = signatures.at(0)?.match(SIGNATURE)?.[1];
  if (!id || !signature) {
    return null;
  }
  const folder = `${signature} · ${id}`.replaceAll("/", "-");
  return { folder, details };
};

export const deliveryTree = (
  { folder, details }: NonNullable<ReturnType<typeof readDelivery>>,
  originals: [File, ...File[]],
) => {
  const copy = new File([details], `PI ${folder}.txt`, {
    type: PLAIN_TEXT_MIME_TYPE,
  });
  return buildDeliveryTree(folder, [copy, ...originals]);
};
