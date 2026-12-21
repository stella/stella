import { Result } from "better-result";
import { setTimeout as delay } from "node:timers/promises";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { AdapterFetchError } from "@stll/case-law-ingestion-core/adapter-fetch-error";
import { PUBLISHER_REQUEST } from "@stll/case-law-ingestion-core/ingestion-types";
import { withPublisherReadIo } from "@stll/case-law-ingestion-core/public-read-io-hook";
import { restrictOutboundUrl } from "@stll/case-law-ingestion-core/restrict-outbound-url";
import {
  assemblePdfParagraphs,
  extractPdfLines,
} from "@stll/case-law-parsers/pdf-bands";
import { compareCodeUnit } from "@stll/collation";
import { readBodyWithIdleDeadline } from "@stll/fetch/body-reader";
import { sha256Hex } from "@stll/sha256/bun";

import {
  type LegislationSourceAdapter,
  type LegislationSyncPage,
  PL_ELI,
} from "@/api/lib/legal-search/legislation-ingestion-types";

const ORIGIN = "https://api.sejm.gov.pl";
const hostPolicy = { type: "exact-origin", origins: [ORIGIN] } as const;
export const polishEliId = v.pipe(
  v.string(),
  v.regex(/^(?:DU|MP)\/[1-9]\d{3}\/[1-9]\d{0,6}$/u),
);
const references = v.pipe(
  v.array(v.object({ id: polishEliId })),
  v.minLength(1),
);
const workSchema = v.object({
  ELI: polishEliId,
  title: v.pipe(v.string(), v.nonEmpty()),
  type: v.string(),
  references: v.object({ "Inf. o tekście jednolitym": references }),
});
const noticeSchema = v.object({
  ELI: polishEliId,
  legalStatusDate: apiDateSchema,
  promulgation: apiDateSchema,
  displayAddress: v.pipe(v.string(), v.trim(), v.nonEmpty()),
  references: v.object({ "Tekst jednolity dla aktu": references }),
  texts: v.array(v.object({ type: v.string(), fileName: v.string() })),
});
const cursorSchema = v.object({
  work: polishEliId,
  notice: v.optional(polishEliId),
});
const polishEliConfig = v.object({
  works: v.pipe(
    v.array(polishEliId),
    v.minLength(1),
    v.maxLength(500),
    v.check((items) => new Set(items).size === items.length),
  ),
});

const INTERVAL_MS = 1000;
const pause = async (signal: AbortSignal) =>
  await delay(INTERVAL_MS, undefined, { signal });

const fetchBytes = async (
  url: string,
  signal: AbortSignal,
  cursor: string | null,
) => {
  const target = restrictOutboundUrl({
    hostPolicy,
    rawUrl: url,
    pathPrefixes: ["/eli/acts/"],
  });
  if (!target) {
    return new AdapterFetchError({
      adapterKey: PL_ELI,
      cursor,
      message: "Unexpected Sejm ELI URL",
    });
  }
  const response = await withPublisherReadIo(
    async (io) =>
      await io.fetchStream(target, {
        signal,
        timeout: { type: "total", ms: 30_000 },
        redirect: "error",
      }),
  );
  if (response.status !== 200) {
    await response.body?.cancel();
    return new AdapterFetchError({
      adapterKey: PL_ELI,
      cursor,
      httpStatus: response.status,
      message: "Sejm ELI request failed",
    });
  }
  return await readBodyWithIdleDeadline(response, {
    signal,
    idleMs: 10_000,
    maxBytes: target.pathname.endsWith(".pdf")
      ? 16 * 1024 * 1024
      : 2 * 1024 * 1024,
  });
};

const pdfText = async (bytes: Uint8Array) =>
  assemblePdfParagraphs(await extractPdfLines(bytes))
    .map((runs) => runs.map((run) => run.text).join(""))
    .join("\n\n")
    .trim();

const json = (bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));

/** One consolidation notice per checkpoint. The T publication is frozen.
 * The U file can change after the notice and cannot stand in for it. */
export const createPolishEliAdapter = (
  read = fetchBytes,
  extract = pdfText,
  wait = pause,
) =>
  ({
    key: PL_ELI,
    name: "Sejm RP – ELI",
    outboundHostPolicy: hostPolicy,
    minRequestIntervalMs: INTERVAL_MS,
    pageTimeoutMs: 120_000,
    maxSyncPages: 12,
    reconciliation: {
      type: "unsupported",
      reason:
        "Work-specific ELI reference lists have no publication slice cursor.",
    },
    getTotalCount: async () =>
      await Promise.resolve({ type: "no-count-endpoint" } as const),
    fetchPage: async (cursor, config, signal?: AbortSignal) => {
      const failure = (message: string, cause?: unknown) =>
        new AdapterFetchError({ adapterKey: PL_ELI, cursor, message, cause });
      const page = await Result.tryPromise({
        try: async (): Promise<
          Result<LegislationSyncPage, AdapterFetchError>
        > => {
          const { works } = v.parse(polishEliConfig, config);
          const resume =
            cursor === null ? null : v.parse(cursorSchema, JSON.parse(cursor));
          const workId = resume?.work ?? works.at(0);
          if (!workId || !works.includes(workId)) {
            return Result.err(failure("Unknown ELI work"));
          }
          const deadline = signal ?? AbortSignal.timeout(120_000);
          const base = `${ORIGIN}/eli/acts`;
          const workBytes = await read(`${base}/${workId}`, deadline, cursor);
          if (AdapterFetchError.is(workBytes)) {
            return Result.err(workBytes);
          }
          const rawWork = json(workBytes);
          const work = v.parse(workSchema, rawWork);
          if (work.ELI !== workId) {
            return Result.err(failure("ELI work mismatch"));
          }
          // The journal and four-digit year form a fixed-width prefix.
          const notices = [
            ...new Set(
              work.references["Inf. o tekście jednolitym"].map((ref) => ref.id),
            ),
          ].toSorted(
            (left, right) =>
              compareCodeUnit(left.slice(0, 7), right.slice(0, 7)) ||
              left.length - right.length ||
              compareCodeUnit(left, right),
          );
          const noticeId = resume?.notice ?? notices.at(0);
          if (!noticeId || !notices.includes(noticeId)) {
            return Result.err(failure("Missing ELI consolidation"));
          }
          const sourceUrl = `${base}/${noticeId}`;
          await wait(deadline);
          const noticeBytes = await read(sourceUrl, deadline, cursor);
          if (AdapterFetchError.is(noticeBytes)) {
            return Result.err(noticeBytes);
          }
          const rawNotice = json(noticeBytes);
          const notice = v.parse(noticeSchema, rawNotice);
          if (
            notice.ELI !== noticeId ||
            !notice.references["Tekst jednolity dla aktu"].some(
              (ref) => ref.id === workId,
            )
          ) {
            return Result.err(failure("ELI notice mismatch"));
          }
          const files = notice.texts.filter((file) => file.type === "T");
          const fileName = files.at(0)?.fileName;
          if (
            files.length !== 1 ||
            !fileName ||
            !/^[A-Za-z0-9_-]+\.pdf$/u.test(fileName)
          ) {
            return Result.err(failure("Expected one consolidated ELI PDF"));
          }
          const documentUrl = `${sourceUrl}/text/T/${fileName}`;
          await wait(deadline);
          const bytes = await read(documentUrl, deadline, cursor);
          if (AdapterFetchError.is(bytes)) {
            return Result.err(bytes);
          }
          const fulltext = await extract(bytes);
          if (!fulltext.trim()) {
            return Result.err(failure("Empty ELI PDF"));
          }
          const sourceRaw = JSON.stringify({
            work: rawWork,
            notice: rawNotice,
            pdfBase64: Buffer.from(
              bytes.buffer,
              bytes.byteOffset,
              bytes.byteLength,
            ).toString("base64"),
          });
          const next = notices.at(notices.indexOf(noticeId) + 1);
          const following = works.at(works.indexOf(workId) + 1);
          const day = notice.legalStatusDate;
          let nextCursor: string | null = null;
          if (next) {
            nextCursor = JSON.stringify({ work: workId, notice: next });
          } else if (following) {
            nextCursor = JSON.stringify({ work: following });
          }
          return Result.ok({
            publisherRequest: PUBLISHER_REQUEST.ANSWERED,
            nextCursor,
            documents: [
              {
                eli: `/eli/pl/${workId}`,
                title: work.title,
                documentType: work.type,
                country: "POL",
                status: "unknown",
                language: "pl",
                // A legal-status date attests one day. The next publication is
                // not evidence that no amendment took effect in the meantime.
                version: {
                  type: "consolidation",
                  validFrom: day,
                  end: { type: "last-day-in-force", on: day },
                },
                expression: { publisherId: `${PL_ELI}:${noticeId}` },
                identifiers: [workId, notice.displayAddress],
                metadata: {
                  coverage: "dated-snapshot",
                  legalStatusDate: day,
                  promulgation: notice.promulgation,
                  noticeId,
                },
                fulltext,
                sourceUrl,
                documentUrl,
                sourceRaw,
                sourceRawContentType: "application/json",
                rawHash: sha256Hex(sourceRaw),
              },
            ],
          } as const satisfies LegislationSyncPage);
        },
        catch: (cause) =>
          AdapterFetchError.is(cause)
            ? cause
            : failure("Could not read Sejm ELI consolidation", cause),
      });
      return page.isErr() ? Result.err(page.error) : page.value;
    },
  }) as const satisfies LegislationSourceAdapter;

export const polishEliAdapter = createPolishEliAdapter();
