import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  type SbirkaFiling,
  SbirkaUnreadablePageError,
} from "@stll/business-registries/sbirka";
import { sha256Hex } from "@stll/sha256/bun";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  createSbirkaClient,
  createSbirkaFilingsCache,
} from "@/api/lib/business-registries/sbirka-access";
import {
  deliverSbirkaFiling,
  listSbirkaFilingPage,
  type SbirkaFilingDependencies,
} from "@/api/lib/business-registries/sbirka-filings";
import { LIST_SBIRKA_FILINGS_PROJECTION } from "@/api/lib/business-registries/sbirka-tool-contract";
import { parseStrippingUndeclaredKeys } from "@/api/lib/chat/tool-output-degrade";
import { fileDeliverySchema } from "@/api/lib/file-delivery/delivery";
import { FileScanFailedError } from "@/api/lib/file-scan/scan-upload";
import { replayResponses } from "@/api/mcp/__fixtures__/external-source/replay";
import { DOCUMENT_TOOL_SET } from "@/api/mcp/document-tools";
import { parseProvenance } from "@/api/tests/fixture-provenance";
import { advisoryExecutionRows } from "@/api/tests/fixtures/aggregate-lock-order";
import { authorizedMcpContextForTest } from "@/api/tests/helpers/authorized-mcp-context";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { mcpToolHandler } from "@/api/tests/helpers/mcp-tool-args";
import { sbirkaGlobalFetch } from "@/api/tests/helpers/sbirka-global-fetch";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";
import {
  createScopedDbMock,
  selectDeliveryReader,
} from "@/api/tests/scoped-db-mock";

const fixtureRoot = `${import.meta.dir}/../../../../../packages/business-registries/src/sbirka/__fixtures__/`;

const organizationId = toSafeId<"organization">("org_fixture");
const userId = toSafeId<"user">("user_fixture");
const ICO = "99000008";
const FILING_ID = "cz-sbirka:90000001:10001:70001";
const DETAIL_URL =
  "https://or.justice.cz/ias/ui/vypis-sl-detail?dokument=90000001&subjektId=10001&spis=70001";
const DOWNLOAD_URL =
  "https://or.justice.cz/ias/content/download?id=11111111111111111111111111111111";
const XHTML =
  '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Výroční zpráva za rok 2025</p></body></html>';
const XHTML_FILENAME = "99990000LHOTICE00042-2025-12-31-1-cs.xhtml";

const unreachableDb = scopedDbDouble(() =>
  panic("A register read must not reach the database before delivery"),
);

const caller = (dependencies: SbirkaFilingDependencies) => ({
  organizationId,
  userId,
  permit: grantThirdPartyOutboundPermit(),
  dependencies,
});

const readFixture = async (file: string) => {
  const path = `${fixtureRoot}${file}`;
  const bytes = await Bun.file(path).bytes();
  const provenance = parseProvenance(
    await Bun.file(`${path}.provenance.json`).text(),
  );
  expect(provenance).toMatchObject({
    capture: "synthetic",
    sha256: sha256Hex(bytes),
  });
  return new TextDecoder().decode(bytes);
};

const replayClient = () =>
  createSbirkaClient({
    sha256Hex,
    send: sbirkaGlobalFetch,
    reserveRequest: async () => ({ allowed: true }),
  });

const filingAt = (index: number, filedOn = "2026-03-10") =>
  ({
    id: `cz-sbirka:${String(90_000_000 + index)}:10001:70001`,
    reference: `B 99999/SL${String(300 + index)}/MSPH`,
    types: ["výroční zpráva"],
    note: null,
    createdOn: null,
    receivedOn: null,
    filedOn,
    pages: 1,
    hasDigitalCopy: true,
    sourceUrl: `https://or.justice.cz/ias/ui/vypis-sl-detail?dokument=${String(90_000_000 + index)}&subjektId=10001&spis=70001`,
  }) satisfies SbirkaFiling;

const listed = (filings: readonly SbirkaFiling[]) =>
  caller({ listSbirkaFilings: async () => Result.ok([...filings]) });

const replayRead = async (
  detail: string,
  dependencies: SbirkaFilingDependencies,
  scopedDb = unreachableDb,
) =>
  await replayResponses(
    [
      {
        sourceUrl: DETAIL_URL,
        body: detail,
        contentType: "text/html; charset=utf-8",
      },
      {
        sourceUrl: DOWNLOAD_URL,
        body: XHTML,
        contentType: "application/xhtml+xml",
      },
    ],
    async () =>
      await deliverSbirkaFiling({
        ...caller({ sbirkaClientForActor: replayClient, ...dependencies }),
        filingId: FILING_ID,
        includeText: false,
        scopedDb,
        signal: AbortSignal.any([]),
        source: { kind: "background", reason: "fixture" },
      }),
  );

describe("Czech Collection of Deeds reads", () => {
  test("a register listing replays into the declared page shape", async () => {
    const search = await readFixture("search-company.html");
    const filings = await readFixture("filings-company.html");
    const page = await replayResponses(
      [
        {
          sourceUrl: `https://or.justice.cz/ias/ui/rejstrik-$firma?ico=${ICO}`,
          body: search,
          contentType: "text/html; charset=utf-8",
        },
        {
          sourceUrl:
            "https://or.justice.cz/ias/ui/vypis-sl-firma?subjektId=10001",
          body: filings,
          contentType: "text/html; charset=utf-8",
        },
      ],
      async () =>
        await listSbirkaFilingPage({
          ...caller({
            listSbirkaFilings: createSbirkaFilingsCache({
              now: () => 0,
              createClient: replayClient,
            }),
          }),
          ico: ICO,
        }),
    );
    const value = page.unwrap();
    expect(value.filings).toHaveLength(3);
    expect(value.filings.at(0)?.source_url).toMatch(
      /^https:\/\/or\.justice\.cz\/ias\/ui\/vypis-sl-detail\?/u,
    );
    const parsed = parseStrippingUndeclaredKeys(
      LIST_SBIRKA_FILINGS_PROJECTION,
      value,
    ).unwrap();
    expect(parsed.undeclaredPaths).toEqual([]);
  });

  test("a filing replays into the shared file delivery", async () => {
    const detail = await readFixture("detail-xhtml.html");
    const delivery = {
      fileName: XHTML_FILENAME,
      contentType: "application/xhtml+xml" as const,
      sizeBytes: Buffer.byteLength(XHTML),
      sha256: sha256Hex(XHTML),
      downloadUrl: "https://files.example.test/delivered-filing",
      expiresAt: "2026-12-02T11:50:00.000Z",
      source_url: DETAIL_URL,
    };
    const result = await replayRead(detail, {
      storeFileDelivery: async ({
        bytes,
        contentType,
        fileName,
        sourceUrl,
      }) => {
        expect({
          sha256: sha256Hex(bytes),
          contentType,
          fileName,
          sourceUrl,
        }).toEqual({
          sha256: delivery.sha256,
          contentType: delivery.contentType,
          fileName: delivery.fileName,
          sourceUrl: delivery.source_url,
        });
        return Result.ok({
          delivery,
          uploadId: toSafeId<"fileComparisonUpload">(
            "019c4000-0000-7000-8000-000000000001",
          ),
        });
      },
    });
    expect(result.unwrap()).toEqual(delivery);
    const parsed = parseStrippingUndeclaredKeys(
      fileDeliverySchema,
      result.unwrap(),
    ).unwrap();
    expect(parsed.undeclaredPaths).toEqual([]);
  });

  test("pages by limit, filters by ids, and refuses a cursor from another listing", async () => {
    const filings = [1, 2, 3].map((index) => filingAt(index));
    const first = (
      await listSbirkaFilingPage({ ...listed(filings), ico: ICO, limit: 2 })
    ).unwrap();
    expect(first.filings.map(({ id }) => id)).toEqual(
      filings.slice(0, 2).map(({ id }) => id),
    );
    const cursor = first.nextCursor ?? panic("A first page needs a cursor");
    const second = (
      await listSbirkaFilingPage({
        ...listed(filings),
        ico: ICO,
        limit: 2,
        cursor,
      })
    ).unwrap();
    expect(second).toMatchObject({ total: 3, nextCursor: null });
    expect(second.filings.map(({ id }) => id)).toEqual(
      filings.slice(2).map(({ id }) => id),
    );

    const other = await listSbirkaFilingPage({
      ...listed(filings),
      ico: ICO,
      limit: 2,
      cursor,
      year: 2025,
    });
    expect(Result.isError(other) && other.error).toMatchObject({
      status: 400,
      code: "validation_error",
    });

    const one = (
      await listSbirkaFilingPage({
        ...listed(filings),
        ico: ICO,
        ids: [filings[1]?.id ?? panic("fixture")],
      })
    ).unwrap();
    expect(one).toMatchObject({ total: 1, nextCursor: null });
    expect(one.filings.map(({ id }) => id)).toEqual(
      filings.slice(1, 2).map(({ id }) => id),
    );
  });

  test("a register page the read cannot use says not to retry", async () => {
    const result = await listSbirkaFilingPage({
      ...caller({
        listSbirkaFilings: async () =>
          Result.err(
            new SbirkaUnreadablePageError({
              message: "The page lacks its results",
            }),
          ),
      }),
      ico: ICO,
    });
    expect(Result.isError(result) && result.error).toMatchObject({
      status: 502,
      code: "upstream_unavailable",
      hint: "Don't retry; open the Collection of Deeds on the official register.",
      retryable: false,
    });
  });

  test("an unavailable scanner stores nothing and asks for the same fetch again", async () => {
    const result = await replayRead(await readFixture("detail-xhtml.html"), {
      scanUpload: async () =>
        Result.err(
          new FileScanFailedError({ message: "File security scan is busy" }),
        ),
      storeFileDelivery: () => panic("An unscanned file must not be delivered"),
    });
    expect(Result.isError(result) && result.error).toMatchObject({
      status: 503,
      message: "File security scan is unavailable",
      hint: "Fetch the same filing again; nothing was stored.",
    });
  });

  test("a filing with several attachments returns the choices before downloading", async () => {
    const attachments = ["financial-statements.xhtml", "annual-report.pdf"].map(
      (filename) => ({
        id: `cz-sbirka-attachment:${sha256Hex(JSON.stringify([filename, 1]))}`,
        filename,
        pages: null,
        advertisedSizeBytes: null,
        downloadUrl: DOWNLOAD_URL,
      }),
    );
    const result = await deliverSbirkaFiling({
      ...caller({
        sbirkaClientForActor: () => ({
          ...replayClient(),
          resolveFiling: async () =>
            Result.ok({
              id: FILING_ID,
              reference: "B 99999/SL315/MSPH",
              sourceUrl: DETAIL_URL,
              attachments,
            }),
          download: () => panic("An ambiguous choice must not download"),
        }),
      }),
      filingId: FILING_ID,
      scopedDb: unreachableDb,
      signal: AbortSignal.any([]),
      source: { kind: "background", reason: "fixture" },
    });
    const refusal = Result.isError(result)
      ? result.error
      : panic("An ambiguous attachment must be refused");
    expect(refusal).toMatchObject({
      status: 409,
      code: "attachment_required",
      attachments: attachments.map(({ filename, id }) => ({
        attachmentId: id,
        fileName: filename,
      })),
      issues: undefined,
    });
    expect(JSON.stringify(refusal)).not.toContain("/ias/content/download");
  });

  test("register work stays constant as a company's filings and attachments grow", async () => {
    const measure = async (size: number) => {
      let upstreamRequests = 0;
      let deliveries = 0;
      const filings = Array.from({ length: size * 4 }, (_, index) =>
        filingAt(index, "2026-04-04"),
      );
      const page = await listSbirkaFilingPage({
        ...caller({
          listSbirkaFilings: createSbirkaFilingsCache({
            now: () => 0,
            createClient: () => ({
              findSubject: async () => {
                upstreamRequests += 1;
                return await Promise.resolve(Result.ok("10001"));
              },
              listFilings: async () => {
                upstreamRequests += 1;
                return await Promise.resolve(Result.ok(filings));
              },
            }),
          }),
        }),
        ico: ICO,
        year: 2026,
      });
      const attachments = Array.from({ length: size }, (_, index) => ({
        id: `cz-sbirka-attachment:${index.toString(16).padStart(64, "0")}`,
        filename: `priloha-${String(index)}.xhtml`,
        pages: null,
        advertisedSizeBytes: null,
        downloadUrl: DOWNLOAD_URL,
      }));
      const selected = attachments.at(-1) ?? panic("fixture");
      const bytes = new TextEncoder().encode(XHTML);
      const delivered = await deliverSbirkaFiling({
        ...caller({
          sbirkaClientForActor: () => ({
            ...replayClient(),
            resolveFiling: async () => {
              upstreamRequests += 1;
              return await Promise.resolve(
                Result.ok({
                  id: FILING_ID,
                  reference: "B 99999/SL315/MSPH",
                  sourceUrl: DETAIL_URL,
                  attachments,
                }),
              );
            },
            download: async (attachment) => {
              expect(attachment.id).toBe(selected.id);
              upstreamRequests += 1;
              return await Promise.resolve(
                Result.ok({
                  bytes,
                  filename: selected.filename,
                  contentType: "application/xhtml+xml" as const,
                  sha256: sha256Hex(bytes),
                  retrievedAt: "2026-12-02T10:00:00.000Z",
                }),
              );
            },
          }),
          storeFileDelivery: async () => {
            deliveries += 1;
            return await Promise.resolve(
              Result.ok({
                delivery: {
                  fileName: selected.filename,
                  contentType: "application/xhtml+xml",
                  sizeBytes: bytes.byteLength,
                  sha256: sha256Hex(bytes),
                  downloadUrl: "https://files.example.test/delivered-filing",
                  expiresAt: "2026-12-02T11:00:00.000Z",
                },
                uploadId: toSafeId<"fileComparisonUpload">(
                  "019c4000-0000-7000-8000-000000000001",
                ),
              }),
            );
          },
        }),
        filingId: FILING_ID,
        attachmentId: selected.id,
        includeText: false,
        scopedDb: unreachableDb,
        signal: AbortSignal.any([]),
        source: { kind: "background", reason: "fixture" },
      });
      return {
        rows: page.unwrap().filings.length,
        delivered: Result.isOk(delivered),
        upstreamRequests,
        deliveries,
      };
    };
    const expected = {
      rows: 30,
      delivered: true,
      upstreamRequests: 4,
      deliveries: 1,
    };
    expect(await measure(10)).toEqual(expected);
    expect(await measure(200)).toEqual(expected);
  });

  test("a fetched filing can be saved into a matter", async () => {
    const storage = startFakeS3();
    try {
      let uploadId: string | undefined;
      const database = createScopedDbMock({
        execute: async (statement: unknown) =>
          advisoryExecutionRows(statement) ?? [
            {
              organization_rows: 0,
              organization_bytes: 0,
              user_rows: 0,
              user_bytes: 0,
            },
          ],
        insert: () => ({
          values: async (row: { id: string }) => {
            uploadId = row.id;
          },
        }),
        query: {
          fileComparisonUploads: {
            findFirst: async () =>
              uploadId === undefined ? undefined : { id: uploadId },
          },
        },
        select: selectDeliveryReader,
      });
      const delivery = (
        await replayRead(
          await readFixture("detail-xhtml.html"),
          {},
          database.scopedDb,
        )
      ).unwrap();

      const matterId = toSafeId<"workspace">(
        "00000000-0000-4000-8000-000000000001",
      );
      const entityId = toSafeId<"entity">(
        "00000000-0000-4000-8000-000000000002",
      );
      const saved = await mcpToolHandler(
        DOCUMENT_TOOL_SET,
        "save_document",
      )({
        args: { download_url: delivery.downloadUrl, matter_id: matterId },
        context: authorizedMcpContextForTest({
          ...database,
          accessibleWorkspaceIds: [matterId],
          accessibleWorkspaceIdSet: new Set([matterId]),
          accessibleWorkspaceStatusById: new Map([[matterId, "active"]]),
          accessibleWorkspaces: [{ id: matterId, status: "active" }],
          grantedScopes: ["stella:documents_write", "stella:read"],
          memberRole: "owner",
          organizationId,
          userId,
          userEmail: "fixture@example.test",
          recordAuditEvent: async () => {},
          thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
          testDependencies: {
            createEntityFromBufferOnce: async (input) => {
              expect(input).toMatchObject({
                workspaceId: matterId,
                fileName: XHTML_FILENAME,
                mimeType: "application/xhtml+xml",
              });
              expect(new TextDecoder().decode(input.buffer)).toBe(XHTML);
              return Result.ok({
                entityId,
                entityVersionId: toSafeId<"entityVersion">(
                  "00000000-0000-4000-8000-000000000003",
                ),
                fieldId: toSafeId<"field">(
                  "00000000-0000-4000-8000-000000000004",
                ),
                fileName: input.fileName,
                renamed: false,
              });
            },
          },
        }),
      });
      expect(saved).toMatchObject({ status: "success", data: { entityId } });
      expect(storage.requests.map(({ method }) => method)).toEqual([
        "PUT",
        "HEAD",
        "GET",
      ]);
    } finally {
      storage.stop();
    }
  });
});
