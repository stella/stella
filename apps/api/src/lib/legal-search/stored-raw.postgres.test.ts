import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { DECISION_SUPPLEMENT_KIND } from "@stll/case-law-ingestion-core/decision-supplement-kind";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";

import {
  caseLawCorpusPackRefs,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
} from "@/api/db/schema";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import { createSafeId } from "@/api/lib/branded-types";
import { zstdCompress } from "@/api/lib/compression";
import {
  CorpusMemberDigestMismatchError,
  CorpusMemberTombstonedError,
} from "@/api/lib/errors/tagged-errors";
import { recordCorpusPackRefsTx } from "@/api/lib/legal-search/case-law-corpus-upload-intents";
import {
  RAW_LAYOUT_MODE,
  reconcileCaseLawRawLayoutPage,
} from "@/api/lib/legal-search/case-law-raw-layout";
import { sweepCaseLawRawDecision } from "@/api/lib/legal-search/case-law-raw-sweeps";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import type { PackedCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  CORPUS_PAYLOAD_MEMBER_KINDS,
  corpusMemberDigest,
  decodePackFooter,
} from "@/api/lib/legal-search/corpus-pack";
import {
  planCorpusPacks,
  putCorpusPacks,
} from "@/api/lib/legal-search/corpus-pack-writer";
import { corpusPayloadFrames } from "@/api/lib/legal-search/corpus-payload-frames";
import {
  deleteCorpusDocument,
  readCorpusBytesAt,
} from "@/api/lib/legal-search/corpus-storage";
import { selectCorpusTombstones } from "@/api/lib/legal-search/corpus-tombstones";
import {
  createStoredRawS3Reader,
  StoredRawBudgetError,
} from "@/api/lib/legal-search/stored-raw";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  cloneCaseLawSchema,
  dropCaseLawSchema,
  insertIngestSource,
  schemaScopedDb,
} from "@/api/tests/helpers/case-law-ingest-schema";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

const databaseUrl = process.env["DATABASE_URL"];

if (!databaseUrl || process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true") {
  describe.skip("packed raw lifecycle (postgres)", () => {
    test("requires the gated PostgreSQL runner", () => {});
  });
} else {
  // timeout: clone and drop the case-law schema around each Postgres and S3 lifecycle.
  test.each(["distinct parse pointer", "no parse pointer"])(
    "packed payloads are refused at redaction commit with %s",
    async (parsedState) => {
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        const { db } = openClient();
        const schemaName = `raw_pack_${Bun.randomUUIDv7().replaceAll("-", "")}`;
        await cloneCaseLawSchema(db, schemaName);
        const store = startFakeS3();
        try {
          const scopedDb = schemaScopedDb(db, schemaName);
          const sourceId = createSafeId<"caseLawSource">();
          const decisionId = createSafeId<"caseLawDecision">();
          const survivorId = createSafeId<"caseLawDecision">();
          const supplementId = createSafeId<"caseLawDecision">();
          const parsedId = createSafeId<"caseLawDecision">();
          const identityId = createSafeId<"caseLawDecision">();
          const decisionText = "Rozsudek soudu. ".repeat(256);
          const envelope = new TextEncoder().encode(decisionText);
          const empty = new Uint8Array();
          const member = (documentId: string, bytes: Uint8Array) =>
            ({
              documentId,
              bytes: zstdCompress(bytes),
              contentHash: corpusMemberDigest(bytes),
              kind: "raw",
            }) as const;
          const raw = member(decisionId, envelope);
          const canonical = {
            text: decisionText,
            sections: [],
            ast: EMPTY_AST,
          };
          const frames = await corpusPayloadFrames(canonical);
          const contentHash = corpusContentHash(canonical);
          const { packs, locations } = (
            await planCorpusPacks({
              jurisdiction: "CZE",
              documents: [
                [
                  raw,
                  ...CORPUS_PAYLOAD_MEMBER_KINDS.map((kind) => ({
                    documentId: decisionId,
                    bytes: frames[kind],
                    contentHash,
                    kind,
                  })),
                ],
                [member(survivorId, empty)],
                [member(supplementId, envelope)],
                [member(parsedId, envelope)],
                [member(identityId, envelope)],
              ],
            })
          ).unwrap();
          const pack = packs.at(0) ?? panic("Missing raw pack");
          const {
            raw: packed,
            text,
            sections,
            ast,
          } = locations.get(decisionId) ?? panic("Missing packed decision");
          if (
            packed === undefined ||
            text === undefined ||
            sections === undefined ||
            ast === undefined
          ) {
            panic("Packed decision is missing a payload");
          }
          const canonicalMembers = [
            { location: text, frame: frames.text },
            { location: sections, frame: frames.sections },
            { location: ast, frame: frames.ast },
          ];
          const canonicalKeys = {
            textKey: formatCorpusLocation(text),
            sectionsKey: formatCorpusLocation(sections),
            astKey: formatCorpusLocation(ast),
            contentHash,
          };
          const survivor =
            locations.get(survivorId)?.raw ?? panic("Missing survivor member");
          const supplement =
            locations.get(supplementId)?.raw ??
            panic("Missing supplement member");
          const parsed =
            locations.get(parsedId)?.raw ?? panic("Missing parse member");
          const identity =
            locations.get(identityId)?.raw ?? panic("Missing identity member");
          const address = formatCorpusLocation(packed);
          const survivorAddress = formatCorpusLocation(survivor);
          const supplementAddress = formatCorpusLocation(supplement);
          const identityAddress = formatCorpusLocation(identity);
          const parsedAddress =
            parsedState === "distinct parse pointer"
              ? formatCorpusLocation(parsed)
              : null;
          const footer = (await decodePackFooter(pack.bytes)).unwrap();
          expect(
            footer.members.find(
              ({ documentId, kind }) =>
                documentId === decisionId && kind === "raw",
            ),
          ).toMatchObject({
            kind: "raw",
            contentHash: corpusMemberDigest(envelope),
            sha256: corpusMemberDigest(raw.bytes),
          });
          expect(
            pack.bytes.slice(packed.offset, packed.offset + packed.length),
          ).toEqual(raw.bytes);
          (await putCorpusPacks({ packs })).unwrap();
          await insertIngestSource(scopedDb, sourceId);
          await scopedDb(async (tx) => {
            await tx.insert(caseLawDecisions).values(
              [
                {
                  id: decisionId,
                  caseNumber: "4 As 52/2022",
                  textS3Key: canonicalKeys.textKey,
                  normalizedS3Key: canonicalKeys.sectionsKey,
                  astS3Key: canonicalKeys.astKey,
                  contentHash: canonicalKeys.contentHash,
                  sourceRawS3Key: address,
                  parsedSourceRawS3Key: parsedAddress,
                  parsedSourceHash:
                    parsedAddress === null ? null : raw.contentHash,
                  parsedSourceHashVersion: parsedAddress === null ? null : 1,
                },
                {
                  id: survivorId,
                  caseNumber: "4 As 53/2022",
                  sourceRawS3Key: survivorAddress,
                },
              ].map((row) => ({
                ...row,
                sourceId,
                country: "CZE",
                language: "cs",
                court: "Nejvyšší správní soud",
              })),
            );
            await tx.insert(caseLawDecisionSourceIdentities).values({
              sourceId,
              decisionId,
              sourceDocumentId: "4-as-52-2022",
              sourceRawS3Key: identityAddress,
            });
            await tx.insert(caseLawDecisionSupplements).values({
              sourceId,
              decisionId,
              sourceDocumentId: "4-as-52-2022-reasons",
              kind: DECISION_SUPPLEMENT_KIND.REASONS,
              caseNumber: "4 As 52/2022",
              court: "Nejvyšší správní soud",
              language: "cs",
              judgmentDecisionTypes: [],
              documentAst: EMPTY_AST,
              sourceHash: raw.contentHash,
              mergedSourceHash: raw.contentHash,
              metadata: {},
              observedAt: new Date("2022-10-17T10:00:00Z"),
              sourceRawS3Key: supplementAddress,
            });
            await tx.insert(caseLawCorpusPackRefs).values([
              {
                decisionId,
                kind: "raw",
                packKey: pack.packKey,
                location: address,
              },
              {
                decisionId: survivorId,
                kind: "raw",
                packKey: pack.packKey,
                location: survivorAddress,
              },
            ]);
            await recordCorpusPackRefsTx(tx, [{ decisionId, written: null }]);
            expect(
              await tx
                .select({ kind: caseLawCorpusPackRefs.kind })
                .from(caseLawCorpusPackRefs),
            ).toEqual([{ kind: "raw" }, { kind: "raw" }]);
            await recordCorpusPackRefsTx(tx, [
              { decisionId, written: canonicalKeys },
            ]);
          });
          const readTombstones = (addresses: readonly string[]) =>
            scopedDb(async (tx) => await selectCorpusTombstones(tx, addresses));
          const read = createStoredRawS3Reader(
            undefined,
            undefined,
            readTombstones,
          );
          const readCanonical = (location: PackedCorpusLocation) =>
            readCorpusBytesAt({
              location,
              maxBytes: location.length,
              signal: AbortSignal.timeout(10_000),
              readTombstones,
            });
          for (const { location, frame } of canonicalMembers) {
            expect(await readCanonical(location)).toEqual(frame);
          }
          expect((await read(address)).unwrap()).toEqual(envelope);
          expect((await read(survivorAddress, 0)).unwrap()).toEqual(empty);
          const corrupted = await read(
            formatCorpusLocation({ ...packed, sha256: "0".repeat(64) }),
          );
          expect(
            Result.isError(corrupted) &&
              CorpusMemberDigestMismatchError.is(corrupted.error.cause),
          ).toBe(true);
          const oversized = await read(address, raw.bytes.byteLength);
          expect(
            Result.isError(oversized) &&
              StoredRawBudgetError.is(oversized.error.cause),
          ).toBe(true);
          const erasedAddresses = [address, identityAddress, supplementAddress];
          if (parsedAddress !== null) {
            expect(parsedAddress).not.toBe(address);
            erasedAddresses.push(parsedAddress);
          }
          const deniedBeforeSweep: string[] = [];
          const deniedBeforeDelete: string[] = [];
          const erasure = await redactCaseLawDecision({
            decisionId,
            scopedDb,
            reason: "takedown",
            prepareSupplementHolders: async () => Result.ok(undefined),
            deleteCorpus: async (keys, options) => {
              const requestsBeforeRefusal = store.requests.length;
              for (const { location } of canonicalMembers) {
                const denied = await Result.tryPromise({
                  try: async () => await readCanonical(location),
                  catch: (cause) => cause,
                });
                if (
                  denied.isErr() &&
                  CorpusMemberTombstonedError.is(denied.error) &&
                  denied.error.refusal === "erased"
                ) {
                  deniedBeforeDelete.push(formatCorpusLocation(location));
                }
              }
              expect(store.requests).toHaveLength(requestsBeforeRefusal);
              return await deleteCorpusDocument(keys, options);
            },
            sweepRaw: async (options) => {
              const requestsBeforeRefusal = store.requests.length;
              for (const erased of erasedAddresses) {
                const denied = await read(erased);
                if (
                  denied.isErr() &&
                  CorpusMemberTombstonedError.is(denied.error.cause) &&
                  denied.error.cause.refusal === "erased"
                ) {
                  deniedBeforeSweep.push(erased);
                }
              }
              expect(store.requests).toHaveLength(requestsBeforeRefusal);
              return await sweepCaseLawRawDecision(options);
            },
          });
          expect(deniedBeforeDelete).toEqual(
            canonicalMembers.map(({ location }) =>
              formatCorpusLocation(location),
            ),
          );
          expect(deniedBeforeSweep).toEqual(erasedAddresses);
          expect(erasure.unwrap().type).toBe("redacted");
          expect(
            store.requests.some(
              ({ method, key }) => method === "DELETE" && key === pack.packKey,
            ),
          ).toBe(false);
          expect((await read(survivorAddress, 0)).unwrap()).toEqual(empty);
          const layout = await reconcileCaseLawRawLayoutPage({
            scopedDb,
            limit: 10,
            cursor: null,
            mode: RAW_LAYOUT_MODE.PLAN,
            signal: AbortSignal.timeout(10_000),
          });
          expect(layout.counts.packed).toBe(1);
          expect(layout.counts.dangling).toBe(0);
        } finally {
          store.stop();
          await dropCaseLawSchema(db, schemaName);
        }
      });
    },
    30_000,
  );
}
