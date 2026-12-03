import * as v from "valibot";

import {
  classifyCourtCode,
  getEventLabel,
  parseInfoSoudDate,
  resolveCourtCodeAlias,
} from "@stll/infosoud";
import type {
  CaseEvent,
  CaseSearchResult,
  CaseSearchResultWithHearings,
  HearingEvent,
  RelatedCase,
} from "@stll/infosoud";

import { LIMITS } from "@/api/lib/limits";

type CaseMark = {
  bcVec: number;
  cisloSenatu: number;
  druhVeci: string;
  organizace: string;
  rocnik: number;
};

const nullableText = v.nullable(v.string());
const nullableBoolean = v.nullable(v.boolean());

export const INFO_SOUD_LOOKUP_OUTPUT = v.strictObject({
  caseMark: v.string(),
  court: v.string(),
  courtCode: v.string(),
  eventCount: v.number(),
  events: v.pipe(
    v.array(
      v.strictObject({
        cancelled: v.boolean(),
        caseMark: v.string(),
        courtCode: v.string(),
        date: nullableText,
        isRelatedCase: v.boolean(),
        label: v.string(),
        order: v.number(),
        type: v.string(),
      }),
    ),
    v.maxLength(LIMITS.infoSoudEventsMax),
  ),
  eventsTruncated: v.boolean(),
  hearings: v.pipe(
    v.array(
      v.strictObject({
        cancelled: nullableBoolean,
        date: nullableText,
        hearingType: nullableText,
        judge: nullableText,
        private: nullableBoolean,
        result: nullableText,
        room: nullableText,
        scheduledAt: nullableText,
        time: nullableText,
      }),
    ),
    v.maxLength(LIMITS.infoSoudHearingsMax),
  ),
  hearingsTruncated: v.boolean(),
  parentCourt: nullableText,
  relatedCases: v.pipe(
    v.array(
      v.strictObject({
        caseMark: v.string(),
        courtCode: v.string(),
      }),
    ),
    v.maxLength(LIMITS.infoSoudRelatedCasesMax),
  ),
  relatedCasesTruncated: v.boolean(),
  status: nullableText,
  statusDate: nullableText,
  validTo: nullableText,
});

type InfoSoudLookupResult = v.InferOutput<typeof INFO_SOUD_LOOKUP_OUTPUT>;

const formatCaseMark = ({
  bcVec,
  cisloSenatu,
  druhVeci,
  organizace,
  rocnik,
}: CaseMark): string =>
  `${cisloSenatu} ${druhVeci} ${bcVec}/${rocnik}${organizace ? ` ${organizace}` : ""}`;

const isSameCaseMark = (
  result: CaseSearchResult,
  event: Pick<CaseEvent, "znackaId">,
  primaryCourtCode: string | null,
): boolean =>
  // Supreme Court events can omit the senate even when the proceeding supplies it.
  (event.znackaId.cisloSenatu === result.cislo ||
    (event.znackaId.cisloSenatu === 0 &&
      result.typOrganizace.toLowerCase() === "ns" &&
      classifyCourtCode(event.znackaId.organizace) === "NS")) &&
  event.znackaId.druhVeci.toUpperCase() === result.druh.toUpperCase() &&
  event.znackaId.bcVec === result.bcVec &&
  event.znackaId.rocnik === result.rocnik &&
  (primaryCourtCode === null || event.znackaId.organizace === primaryCourtCode);

const inferPrimaryCourtCode = (result: CaseSearchResult): string | null =>
  result.udalosti
    .find(
      (event) =>
        event.znackaId.cisloSenatu === result.cislo &&
        event.znackaId.druhVeci === result.druh &&
        event.znackaId.bcVec === result.bcVec &&
        event.znackaId.rocnik === result.rocnik &&
        event.znackaId.organizace.trim().length > 0,
    )
    ?.znackaId.organizace.trim() ?? null;

const mapCaseEvent = (
  result: CaseSearchResult,
  event: CaseEvent,
  primaryCourtCode: string | null,
): InfoSoudLookupResult["events"][number] => {
  const isRelatedCase = !isSameCaseMark(result, event, primaryCourtCode);
  return {
    cancelled: event.zruseno,
    caseMark: formatCaseMark(
      isRelatedCase
        ? event.znackaId
        : { ...event.znackaId, cisloSenatu: result.cislo },
    ),
    courtCode: event.znackaId.organizace,
    date: parseInfoSoudDate(event.datum).isoDate,
    isRelatedCase,
    label: getEventLabel(event.udalost) ?? event.udalost,
    order: event.poradi,
    type: event.udalost,
  };
};

const mapRelatedCase = (
  relatedCase: RelatedCase,
): InfoSoudLookupResult["relatedCases"][number] => ({
  caseMark: formatCaseMark(relatedCase),
  courtCode: relatedCase.organizace,
});

const mapHearing = (
  hearing: HearingEvent,
): InfoSoudLookupResult["hearings"][number] => ({
  cancelled: hearing.jednaniZruseno,
  date: parseInfoSoudDate(hearing.datum).isoDate,
  hearingType: hearing.druhJednani,
  private: hearing.neverejneJednani,
  result: hearing.vysledek,
  room: hearing.jednaciSin,
  scheduledAt: [hearing.datum, hearing.cas].filter(Boolean).join(" ") || null,
  time: hearing.cas || null,
  judge: hearing.resitel,
});

type MapInfoSoudResultInput = {
  lookupResult: CaseSearchResultWithHearings;
  selectedCourtCode: string;
};

export const mapInfoSoudResult = ({
  lookupResult,
  selectedCourtCode,
}: MapInfoSoudResultInput): InfoSoudLookupResult => {
  const caseResult = lookupResult.case;
  const hearingsResult = lookupResult.hearings;
  const primaryCourtCode = inferPrimaryCourtCode(caseResult);

  return {
    caseMark: `${caseResult.cislo} ${caseResult.druh} ${caseResult.bcVec}/${caseResult.rocnik}`,
    court: caseResult.organizace,
    courtCode: primaryCourtCode ?? resolveCourtCodeAlias(selectedCourtCode),
    eventCount: caseResult.udalosti.length,
    events: caseResult.udalosti
      .slice(0, LIMITS.infoSoudEventsMax)
      .map((event) => mapCaseEvent(caseResult, event, primaryCourtCode)),
    eventsTruncated: caseResult.udalosti.length > LIMITS.infoSoudEventsMax,
    hearings: hearingsResult.udalosti
      .slice(0, LIMITS.infoSoudHearingsMax)
      .map(mapHearing),
    hearingsTruncated:
      hearingsResult.udalosti.length > LIMITS.infoSoudHearingsMax,
    parentCourt: caseResult.nadrizenaOrganizace,
    relatedCases: caseResult.navazneVeci
      .slice(0, LIMITS.infoSoudRelatedCasesMax)
      .map(mapRelatedCase),
    relatedCasesTruncated:
      caseResult.navazneVeci.length > LIMITS.infoSoudRelatedCasesMax,
    status: caseResult.stav,
    statusDate: parseInfoSoudDate(caseResult.stavDatum).isoDate,
    validTo: caseResult.platneK || null,
  };
};
