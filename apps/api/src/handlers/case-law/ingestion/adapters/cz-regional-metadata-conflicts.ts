import type { PublisherMetadataConflict } from "@stll/api-contract/case-law-publisher-metadata-conflicts";
import { ecliCourtCodeOf } from "@stll/api-contract/court-citation-aliases";
import {
  directoryCourtById,
  readPrintedCourt,
} from "@stll/api-contract/court-identity";
import { DECISION_DOCKET_GRAMMARS } from "@stll/api-contract/decision-docket-grammar";
import { normalizeWordHyphens } from "@stll/legal-ast/word-hyphens";
import { normalizeUnicode } from "@stll/text-normalize";
import { parsePlainDate } from "@stll/time";

type PublisherFields = {
  caseNumber: string | null | undefined;
  court: string | null | undefined;
  decisionDate: string | null | undefined;
  ecli: string | null | undefined;
};

type CourtObservation = { value: string; key: string };
type OpeningDate = NonNullable<
  Extract<
    PublisherMetadataConflict,
    { kind: "issuing-court-conflict" }
  >["openingDate"]
>;

const collapseSpace = (value: string): string =>
  value.replace(/\s+/gu, " ").trim();

const courtKey = (name: string): string =>
  collapseSpace(normalizeUnicode(name, "NFC"))
    .replace(/\s*[-–—]\s*/gu, " – ")
    .toLocaleLowerCase("cs");

const observedCourt = (
  value: string,
  name: string | undefined,
): CourtObservation | undefined =>
  name === undefined ? undefined : { value, key: courtKey(name) };

const printedCourt = (value: string): CourtObservation | undefined => {
  const reading = readPrintedCourt("CZE", value);
  return observedCourt(
    value,
    reading.type === "court" ? reading.court.name : undefined,
  );
};

const surfaceCourt = ({
  court,
  ecli,
}: PublisherFields): CourtObservation | undefined => {
  if (court?.trim()) {
    return (
      printedCourt(court) ??
      observedCourt(
        court,
        directoryCourtById("CZE", court.trim().toUpperCase())?.name,
      )
    );
  }
  const code = ecliCourtCodeOf("CZE", ecli);
  return code !== undefined && ecli
    ? observedCourt(ecli, directoryCourtById("CZE", code)?.name)
    : undefined;
};

/** A branch name narrows its parent court; two separately named branches disagree. */
const equivalentCourt = (left: string, right: string): boolean =>
  left === right ||
  left.startsWith(`${right} – pobočka `) ||
  right.startsWith(`${left} – pobočka `);

const ISSUER_ACTION = / rozhodl(?:a|o|y)?\b/iu;
const ISSUER_AT_SITTING =
  / v(?:e)? (?:veřejném|neveřejném) zasedání konaném dne (?<day>\d{1,2})\.\s*(?<month>\d{1,2})\.\s*(?<year>\d{4}) (?:projednal|rozhodl)(?:a|o|y)?\b/iu;

const openingIssuer = (
  line: string,
): { court: CourtObservation; openingDate?: OpeningDate } | undefined => {
  const printed = collapseSpace(
    normalizeUnicode(normalizeWordHyphens(line), "NFC"),
  );
  const sitting = ISSUER_AT_SITTING.exec(printed);
  const decision = ISSUER_ACTION.exec(printed);
  const opening =
    sitting !== null && (decision === null || sitting.index < decision.index)
      ? sitting
      : decision;
  if (opening === null) {
    return undefined;
  }
  // The entire subject before the issuing verb must name one court. A court
  // mentioned after some other subject or verb is never opening evidence.
  const court = printedCourt(printed.slice(0, opening.index));
  if (court === undefined) {
    return undefined;
  }
  const { day, month, year } = opening.groups ?? {};
  const date =
    day === undefined || month === undefined || year === undefined
      ? null
      : parsePlainDate(
          `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`,
        );
  return {
    court,
    ...(date === null || date.year < 1
      ? {}
      : {
          openingDate: {
            kind: "sitting",
            surface: "body-opening",
            value: date.toString(),
          },
        }),
  };
};

type Evidence = PublisherMetadataConflict["evidence"][number];
type StructuredEvidence = Extract<Evidence, { surface: "listing" | "detail" }>;

const chronologyEvidence = (
  surface: "listing" | "detail",
  { decisionDate, caseNumber }: PublisherFields,
): StructuredEvidence[] => {
  if (!decisionDate || !caseNumber) {
    return [];
  }
  const date = parsePlainDate(decisionDate);
  const docketYear = DECISION_DOCKET_GRAMMARS.CZE.filingYear(caseNumber);
  return date !== null &&
    date.year > 0 &&
    docketYear.type === "known" &&
    date.year < docketYear.year
    ? [
        { surface, value: decisionDate },
        { surface, value: caseNumber },
      ]
    : [];
};

type ListingDetailComparison = {
  field: Extract<
    PublisherMetadataConflict,
    { kind: "listing-detail-disagreement" }
  >["field"];
  listing: string | null | undefined;
  detail: string | null | undefined;
  differs: boolean;
};

const conflictingFields = ({
  listing,
  detail,
  listingCourt,
  detailCourt,
}: {
  listing: PublisherFields;
  detail: PublisherFields;
  listingCourt: CourtObservation | undefined;
  detailCourt: CourtObservation | undefined;
}): ListingDetailComparison[] => {
  const listingDocket = DECISION_DOCKET_GRAMMARS.CZE.parse(
    listing.caseNumber ?? "",
  );
  const detailDocket = DECISION_DOCKET_GRAMMARS.CZE.parse(
    detail.caseNumber ?? "",
  );
  return [
    {
      field: "court",
      listing: listingCourt?.value,
      detail: detailCourt?.value,
      differs:
        listingCourt !== undefined &&
        detailCourt !== undefined &&
        !equivalentCourt(listingCourt.key, detailCourt.key),
    },
    {
      field: "decisionDate",
      listing: listing.decisionDate,
      detail: detail.decisionDate,
      differs: listing.decisionDate?.trim() !== detail.decisionDate?.trim(),
    },
    {
      field: "ecli",
      listing: listing.ecli,
      detail: detail.ecli,
      differs:
        listing.ecli?.trim().toUpperCase() !==
        detail.ecli?.trim().toUpperCase(),
    },
    {
      field: "caseNumber",
      listing: listing.caseNumber,
      detail: detail.caseNumber,
      differs:
        listingDocket !== null &&
        detailDocket !== null &&
        listingDocket.canonical !== detailDocket.canonical,
    },
  ];
};

export const czRegionalPublisherMetadataConflicts = ({
  listing,
  detail,
  opening,
}: {
  listing: PublisherFields;
  detail: PublisherFields;
  opening: string | readonly string[];
}): PublisherMetadataConflict[] => {
  const conflicts: PublisherMetadataConflict[] = [];
  const listingCourt = surfaceCourt(listing);
  const detailCourt = surfaceCourt(detail);
  for (const comparison of conflictingFields({
    listing,
    detail,
    listingCourt,
    detailCourt,
  })) {
    const {
      field,
      listing: listedValue,
      detail: detailedValue,
      differs,
    } = comparison;
    if (listedValue?.trim() && detailedValue?.trim() && differs) {
      conflicts.push({
        kind: "listing-detail-disagreement",
        field,
        evidence: [
          { surface: "listing", value: listedValue },
          { surface: "detail", value: detailedValue },
        ],
      });
    }
  }

  const openingParagraphs = typeof opening === "string" ? [opening] : opening;
  let issuer: ReturnType<typeof openingIssuer>;
  for (const line of openingParagraphs) {
    issuer = openingIssuer(line);
    if (issuer !== undefined) {
      break;
    }
  }
  if (issuer !== undefined) {
    const evidence: Evidence[] = [];
    if (
      listingCourt !== undefined &&
      !equivalentCourt(listingCourt.key, issuer.court.key)
    ) {
      evidence.push({ surface: "listing", value: listingCourt.value });
    }
    if (
      detailCourt !== undefined &&
      !equivalentCourt(detailCourt.key, issuer.court.key)
    ) {
      evidence.push({ surface: "detail", value: detailCourt.value });
    }
    if (evidence.length > 0) {
      evidence.push({ surface: "body-opening", value: issuer.court.value });
      conflicts.push({
        kind: "issuing-court-conflict",
        field: "court",
        evidence,
        ...(issuer.openingDate === undefined
          ? {}
          : { openingDate: issuer.openingDate }),
      });
    }
  }
  const evidence = [
    ...chronologyEvidence("listing", listing),
    ...chronologyEvidence("detail", detail),
  ];
  if (evidence.length > 0) {
    conflicts.push({
      kind: "decision-date-precedes-docket-year",
      field: "decisionDate",
      evidence,
    });
  }
  return conflicts;
};
