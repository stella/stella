// parser-output-unchanged: the adapter definition is imported from its own module; parsed output is unchanged.
// parser-output-unchanged: [coe-echr] a failed source total keeps the refusal behind it; no decision it builds changes.
import { panic, Result } from "better-result";
import * as v from "valibot";

import { publisherRequestIntervalMs } from "@stll/case-law-adapters/publisher-policy";
import { adapterCatch } from "@stll/case-law-adapters/utils";
import {
  excludedSourceSurface,
  PUBLISHER_REQUEST,
  type ReconciliationBuildOutcome,
  SOURCE_TOTAL_PROBE_FAILURE,
  type SourceSurfaceCensus,
  type SourceSurfaceDisposition,
  sourceTotalProbeFailed,
  sourceTotalRead,
  type StoredRawReparseInput,
  storedSourceSurface,
  type SyncPage,
  type UnreadListedItem,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { defineSourceAdapter } from "@stll/case-law-ingestion-core/source-adapter-definition";
import { SOURCE_RAW_ENVELOPE_CONTENT_TYPE } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { INGESTION_STOP_KIND } from "@stll/legal-atlas/ingestion-cycle";
import { DAY_IN_MS, Temporal } from "@stll/time";

import {
  ECHR_KEY,
  HUDOC_DOCUMENT_PAGE,
  HUDOC_LIST_PAGE_SIZE,
  hudocFailure,
  listHudocWindowPage,
  readHudoc,
  readHudocTotal,
  readHudocWindowPage,
} from "./coe-echr-listing";
import {
  buildHudocDecision,
  buildHudocQuarantine,
  ECHR_LANGUAGE,
  HUDOC_FIELDS,
  HUDOC_LANGUAGE,
  HUDOC_QUARANTINE_PAYLOAD,
  HUDOC_RAW_PART,
  HUDOC_ROW,
  HUDOC_TEXT_STATE,
  hudocDecisionKind,
  hudocDocumentUrl,
  type HudocLanguage,
  hudocQuarantineRevision,
  type HudocRow,
  isHudocPlaceholder,
  listHudocSourceFields,
  readHudocEnvelope,
  readHudocRow,
  reparseHudocRaw,
  resolveHudocItemId,
} from "./coe-echr-record";

const FIRST_MONTH = "1959-01";
const CRAWL_PAGE_SIZE = 12;
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04];
const PDF_SIGNATURE = [0x25, 0x50, 0x44, 0x46, 0x2d];

const SOURCE_SURFACES = [
  "query-row",
  "decision-download",
  "decision-html",
  "portal-page",
  "decision-pdf",
  "communicated-cases",
  "legal-summaries",
  "advisory-opinions",
  "press-releases",
  "commission-decisions-and-reports",
  "screening-panel-decisions",
  "committee-of-ministers-resolutions",
  "non-official-language-translations",
] as const;

const sourceSurfaces = {
  surfaces: {
    "query-row": storedSourceSurface(HUDOC_RAW_PART.LISTING),
    "decision-download": storedSourceSurface(HUDOC_RAW_PART.DOCUMENT),
    "decision-html": excludedSourceSurface(
      "The conversion HTML renders the DOCX with fewer structural annotations. Text published exclusively in another rendition is tracked as a per-record no-DOCX outcome.",
    ),
    "portal-page": excludedSourceSurface(
      "The HUDOC viewer combines the query metadata and the conversion body.",
    ),
    "decision-pdf": excludedSourceSurface(
      "A paginated rendering of the judgment or decision, whose named paragraph styles and footnote references are available in DOCX.",
    ),
    "communicated-cases": excludedSourceSurface(
      "The communicated cases collection contains notices requesting observations from governments.",
    ),
    "legal-summaries": excludedSourceSurface(
      "The legal summaries collection contains editorial summaries.",
    ),
    "advisory-opinions": excludedSourceSurface(
      "Advisory opinions answer requests under a separate jurisdiction and form their own collection.",
    ),
    "press-releases": excludedSourceSurface(
      "The press releases collection contains announcements about the Court's proceedings.",
    ),
    "commission-decisions-and-reports": excludedSourceSurface(
      "The European Commission of Human Rights was a separate adjudicative body.",
    ),
    "screening-panel-decisions": excludedSourceSurface(
      "Protocol No. 9 Screening Panel decisions constitute a separate pre-Protocol No. 11 collection.",
    ),
    "committee-of-ministers-resolutions": excludedSourceSurface(
      "Resolutions of the Committee of Ministers concern a separate institution.",
    ),
    "non-official-language-translations": excludedSourceSurface(
      "Translations outside the Court's two official languages are published separately, with the original decision linked by ECLI.",
    ),
  } as const satisfies Record<
    (typeof SOURCE_SURFACES)[number],
    SourceSurfaceDisposition
  >,
} as const satisfies SourceSurfaceCensus;

const lastClosedDay = () =>
  Temporal.Now.plainDateISO("UTC").subtract({ days: 1 });
const firstLanguage = "ENG";
const lastLanguage = "FRE";
const sliceKey = (
  month: Temporal.PlainYearMonth | string,
  language: HudocLanguage,
) => `${month.toString()}:${language}`;
const SLICE = /^(?<month>\d{4}-\d{2}):(?<language>ENG|FRE)$/u;

const readSlice = (slice: string) => {
  const coordinates = SLICE.exec(slice)?.groups;
  const parsed = v.safeParse(HUDOC_LANGUAGE, coordinates?.["language"]);
  const month = coordinates?.["month"];
  if (month === undefined || !parsed.success) {
    return Result.err(
      hudocFailure("Invalid HUDOC reconciliation slice", slice),
    );
  }
  return Result.try({
    try: () => ({
      month: Temporal.PlainYearMonth.from(month),
      language: parsed.output,
    }),
    catch: adapterCatch(ECHR_KEY, slice),
  });
};

const WORD_MEDIA = "MS WORD";
const HUDOC_TEXT_STATE_METADATA_KEY = "hudocTextState";
const HUDOC_ACCEPTED_ABSENCE = [
  HUDOC_TEXT_STATE.PLACEHOLDER,
  HUDOC_TEXT_STATE.NON_DOCX,
  HUDOC_TEXT_STATE.ABSENT,
] as const;
const HUDOC_DETAIL_RECHECK_AGE_DAYS = 7;
const HUDOC_DETAIL_RECHECK_LIMIT = 12;

const declaredNonWord = ({ columns }: HudocRow): boolean => {
  const application = columns.application?.trim();
  return (
    application !== undefined &&
    application !== "" &&
    application !== "NULL" &&
    application !== WORD_MEDIA
  );
};

const absentStateOf = (row: HudocRow) => {
  if (isHudocPlaceholder(row)) {
    return HUDOC_TEXT_STATE.PLACEHOLDER;
  }
  return declaredNonWord(row)
    ? HUDOC_TEXT_STATE.NON_DOCX
    : HUDOC_TEXT_STATE.ABSENT;
};

const readDocument = async (
  row: HudocRow,
  signal?: AbortSignal,
  mode: "listing" | "detail-recheck" = "listing",
) =>
  await Result.gen(async function* () {
    if (mode === "listing" && isHudocPlaceholder(row)) {
      return Result.ok({
        type: "decision",
        decision: await buildHudocDecision(row, {
          type: HUDOC_TEXT_STATE.PLACEHOLDER,
        }),
      } as const);
    }
    const itemId =
      resolveHudocItemId(row) ??
      panic("Validated HUDOC row must have a document identity");
    const outcome = yield* Result.await(
      readHudoc(hudocDocumentUrl(itemId), HUDOC_DOCUMENT_PAGE, signal),
    );
    switch (outcome.type) {
      case "present": {
        const { value: bytes } = outcome;
        const text = ZIP_SIGNATURE.every((byte, index) => bytes[index] === byte)
          ? ({ type: "docx", bytes: outcome.value } as const)
          : {
              type: PDF_SIGNATURE.every((byte, index) => bytes[index] === byte)
                ? HUDOC_TEXT_STATE.NON_DOCX
                : HUDOC_TEXT_STATE.UNREADABLE,
              response: outcome.value,
            };
        return Result.ok({
          type: "decision",
          decision: await buildHudocDecision(row, text),
        } as const);
      }
      case "absent":
        return Result.ok({
          type: "decision",
          decision: await buildHudocDecision(row, {
            type: absentStateOf(row),
          }),
        } as const);
      case "unavailable": {
        const listing = await buildHudocDecision(row, {
          type: HUDOC_TEXT_STATE.UNREADABLE,
        });
        return Result.ok({
          type: "unread",
          unread: {
            listing: {
              ...listing,
              sourceDocumentId: itemId,
              isListingOnly: true,
            },
            outcome,
          } satisfies UnreadListedItem,
        } as const);
      }
      default:
        outcome satisfies never;
        return panic("Unexpected HUDOC document response");
    }
  });

const readReconciledDocument = async (
  row: HudocRow,
  signal?: AbortSignal,
  mode?: "detail-recheck",
): Promise<ReconciliationBuildOutcome> => {
  const result = await readDocument(row, signal, mode);
  if (result.isErr()) {
    return await Promise.reject(result.error);
  }
  const read = result.value;
  // A served document is one observation and is stored even when the parser
  // cannot read it, so a parser fix can replay its bytes. The row stays
  // listing-only and is not held, and the textless recheck asks again. Only a
  // read that obtained nothing leaves nothing to store.
  return read.type === "decision"
    ? { type: "built", decision: read.decision }
    : { type: "detail-unavailable" };
};

const recheckStoredHudocDocument = async (
  stored: StoredRawReparseInput,
  signal?: AbortSignal,
): Promise<ReconciliationBuildOutcome> => {
  if (stored.contentType !== SOURCE_RAW_ENVELOPE_CONTENT_TYPE) {
    return { type: "unkeyable" };
  }
  const parts = readHudocEnvelope(stored.raw);
  const listing = readHudocRow(parts?.[HUDOC_RAW_PART.LISTING] ?? "");
  if (listing.isErr() || !listing.value.success) {
    return { type: "unkeyable" };
  }
  const row = listing.value.output;
  if (
    resolveHudocItemId(row) !== stored.sourceDocumentId ||
    ECHR_LANGUAGE[row.columns.languageisocode] !== stored.language ||
    hudocDecisionKind(row) === undefined
  ) {
    return { type: "unkeyable" };
  }
  return await readReconciledDocument(row, signal, "detail-recheck");
};

const CRAWL_CURSOR = v.object({
  date: v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/u)),
  language: HUDOC_LANGUAGE,
  page: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  count: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  after: v.optional(v.string()),
});

const crawl = async (cursor: string | null, signal?: AbortSignal) =>
  await Result.gen(async function* () {
    const closed = lastClosedDay();
    const position = v.parse(
      CRAWL_CURSOR,
      cursor === null
        ? { date: closed.toString(), language: firstLanguage, page: 0 }
        : JSON.parse(cursor),
    );
    const day = Temporal.PlainDate.from(position.date);
    if (Temporal.PlainDate.compare(day, closed) > 0) {
      return Result.ok({
        decisions: [],
        nextCursor: cursor,
        publisherRequest: PUBLISHER_REQUEST.NONE,
      } satisfies SyncPage);
    }
    const window = { from: day, to: day, language: position.language };
    const listed = yield* Result.await(
      readHudocWindowPage({
        window,
        page: position.page,
        pageSize: CRAWL_PAGE_SIZE,
        signal,
      }),
    );
    const first = listed.rows.find(
      ({ indexedId }) => indexedId !== undefined,
    )?.indexedId;
    const changed =
      position.page > 0 &&
      (position.count !== listed.count ||
        listed.rows.length === 0 ||
        (position.after !== undefined &&
          first !== undefined &&
          first <= position.after));
    if (changed) {
      return Result.ok({
        decisions: [],
        nextCursor: JSON.stringify({
          date: position.date,
          language: position.language,
          page: 0,
        }),
        publisherRequest: PUBLISHER_REQUEST.ANSWERED,
      } satisfies SyncPage);
    }

    const decisions: SyncPage["decisions"] = [];
    const unreadItems: UnreadListedItem[] = [];
    for (const item of listed.rows) {
      if (item.type === "quarantine") {
        decisions.push(buildHudocQuarantine(item.payload));
        continue;
      }
      const read = yield* Result.await(readDocument(item.row, signal));
      if (read.type === "decision") {
        decisions.push(read.decision);
      } else {
        unreadItems.push(read.unread);
      }
    }
    const more = position.page + 1 < listed.totalPages;
    const nextLanguage =
      position.language === firstLanguage ? lastLanguage : firstLanguage;
    const next = more
      ? {
          date: position.date,
          language: position.language,
          page: position.page + 1,
          count: listed.count,
          after: listed.rows.findLast(
            ({ indexedId }) => indexedId !== undefined,
          )?.indexedId,
        }
      : {
          date:
            nextLanguage === firstLanguage
              ? day.add({ days: 1 }).toString()
              : position.date,
          language: nextLanguage,
          page: 0,
        };
    return Result.ok({
      decisions,
      unreadItems,
      nextCursor: JSON.stringify(next),
      sourceUrl: listed.sourceUrl,
      publisherRequest: PUBLISHER_REQUEST.ANSWERED,
    } satisfies SyncPage);
  });

export const coeEchrAdapter = defineSourceAdapter({
  key: ECHR_KEY,
  documentStage: "inline",
  language: "en",
  minRequestIntervalMs: publisherRequestIntervalMs(ECHR_KEY),
  pageTimeoutMs: 120_000,
  maxSyncPages: 8,
  sourceSurfaces,
  sourceFields: {
    status: "declared",
    fields: HUDOC_FIELDS,
    listSourceFields: listHudocSourceFields,
  },
  reparseStoredRaw: reparseHudocRaw,
  async getTotalCount(signal) {
    const request = await Result.tryPromise({
      try: async () => await readHudocTotal(signal),
      catch: adapterCatch(ECHR_KEY, null),
    });
    const counted = request.andThen((result) => result);
    if (counted.isOk()) {
      return sourceTotalRead(counted.value);
    }
    if (counted.error.stopKind === INGESTION_STOP_KIND.PUBLISHER_REFUSAL) {
      return await Promise.reject(counted.error);
    }
    return sourceTotalProbeFailed(
      SOURCE_TOTAL_PROBE_FAILURE.UNREADABLE_PAYLOAD,
      counted.error,
    );
  },
  reconciliation: {
    publisherRefusalHoldMs: 7 * DAY_IN_MS,
    firstSlice: sliceKey(FIRST_MONTH, firstLanguage),
    sliceOf: (now) =>
      sliceKey(
        Temporal.Instant.fromEpochMilliseconds(now.getTime())
          .toZonedDateTimeISO("UTC")
          .toPlainDate()
          .subtract({ days: 1 })
          .toPlainYearMonth(),
        lastLanguage,
      ),
    nextSlice(slice) {
      const { month, language } = readSlice(slice).unwrap(
        "HUDOC slice traversal receives coordinates produced by its slice walk",
      );
      const next =
        language === firstLanguage
          ? sliceKey(month, lastLanguage)
          : sliceKey(month.add({ months: 1 }), firstLanguage);
      return next > sliceKey(lastClosedDay().toPlainYearMonth(), lastLanguage)
        ? null
        : next;
    },
    previousSlice(slice) {
      const { month, language } = readSlice(slice).unwrap(
        "HUDOC slice traversal receives coordinates produced by its slice walk",
      );
      const previous =
        language === lastLanguage
          ? sliceKey(month, firstLanguage)
          : sliceKey(month.subtract({ months: 1 }), lastLanguage);
      return previous < sliceKey(FIRST_MONTH, firstLanguage) ? null : previous;
    },
    tipWindowDays: 4,
    heldRequiresDetail: true,
    heldWithoutDocument: {
      metadataKey: HUDOC_TEXT_STATE_METADATA_KEY,
      reasons: [...HUDOC_ACCEPTED_ABSENCE, HUDOC_TEXT_STATE.QUARANTINE],
    },
    textlessHeldRecheck: {
      metadataKey: HUDOC_TEXT_STATE_METADATA_KEY,
      values: [...HUDOC_ACCEPTED_ABSENCE, HUDOC_TEXT_STATE.UNREADABLE],
      minimumAgeDays: HUDOC_DETAIL_RECHECK_AGE_DAYS,
      perWorkUnitLimit: HUDOC_DETAIL_RECHECK_LIMIT,
      buildDecisionFromStored: recheckStoredHudocDocument,
    },
    storedListingRevisionKey: "hudoc",
    revisionOf(payload) {
      const parsed = v.safeParse(HUDOC_ROW, payload);
      if (!parsed.success) {
        const quarantined = v.safeParse(HUDOC_QUARANTINE_PAYLOAD, payload);
        return quarantined.success
          ? hudocQuarantineRevision(quarantined.output)
          : null;
      }
      const { rank: _rank, ...fields } = parsed.output.columns;
      return fields;
    },
    async listSlicePage({ slice, page, signal }) {
      const coordinates = readSlice(slice);
      if (coordinates.isErr()) {
        return await Promise.reject(coordinates.error);
      }
      const { month, language } = coordinates.value;
      const from = month.toPlainDate({ day: 1 });
      const monthEnd = month.toPlainDate({ day: month.daysInMonth });
      const closed = lastClosedDay();
      if (Temporal.PlainDate.compare(from, closed) > 0) {
        return await Promise.reject(
          hudocFailure("HUDOC reconciliation slice has not begun", slice),
        );
      }
      const to =
        Temporal.PlainDate.compare(monthEnd, closed) > 0 ? closed : monthEnd;
      const listed = await listHudocWindowPage({
        window: { from, to, language },
        page,
        pageSize: HUDOC_LIST_PAGE_SIZE,
        signal,
      });
      return {
        items: listed.rows.map((item) => ({
          identity: {
            type: "document",
            sourceDocumentId: item.sourceDocumentId,
          },
          payload: item.type === "keyed" ? item.row : item.payload,
        })),
        publisherCount: listed.count,
        totalPages: listed.totalPages,
      };
    },
    async buildDecision(payload, signal): Promise<ReconciliationBuildOutcome> {
      const quarantined = v.safeParse(HUDOC_QUARANTINE_PAYLOAD, payload);
      if (quarantined.success) {
        return {
          type: "built",
          decision: buildHudocQuarantine(quarantined.output),
        };
      }
      const parsed = v.safeParse(HUDOC_ROW, payload);
      if (
        !parsed.success ||
        hudocDecisionKind(parsed.output) === undefined ||
        resolveHudocItemId(parsed.output) === undefined
      ) {
        return { type: "unkeyable" };
      }
      return await readReconciledDocument(parsed.output, signal);
    },
  },
  async fetchPage(cursor, _config, signal) {
    const fetched = await Result.tryPromise({
      try: async () => await crawl(cursor, signal),
      catch: adapterCatch(ECHR_KEY, cursor),
    });
    return fetched.andThen((result) => result);
  },
});
