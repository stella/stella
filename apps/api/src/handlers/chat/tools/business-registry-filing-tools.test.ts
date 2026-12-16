import { PDF, StandardFonts } from "@libpdf/core";
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import {
  SbirkaCompanyNotFoundError,
  type SbirkaFiling,
} from "@stll/business-registries/sbirka";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import { toSafeId } from "@/api/lib/branded-types";
import {
  BUSINESS_REGISTRY_DISPATCH,
  type RegistryHandler,
} from "@/api/lib/business-registries/dispatch";
import type { SbirkaFilingDependencies } from "@/api/lib/business-registries/sbirka-filings";
import { createChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import type { FileDelivery } from "@/api/lib/file-delivery/delivery";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { scopedDbDouble } from "@/api/tests/helpers/test-transaction";

import type { ChatThirdPartyBoundary } from "../third-party-boundary";
import {
  createBusinessRegistryFilingTools,
  LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL,
  READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL,
} from "./business-registry-tools";
import { businessRegistryFilingToolsForTurn } from "./chat-tools";

const FILING = {
  id: "cz-sbirka:90000001:10001:70001",
  reference: "B 99999/SL315/MSPH",
  types: ["účetní závěrka [2025]", "výroční zpráva [2025]"],
  note: "ve formátu XHTML",
  createdOn: "2025-12-31",
  receivedOn: "2026-07-08",
  filedOn: "2026-07-13",
  pages: null,
  hasDigitalCopy: true,
  sourceUrl:
    "https://or.justice.cz/ias/ui/vypis-sl-detail?dokument=90000001&subjektId=10001&spis=70001",
} satisfies SbirkaFiling;
const DELIVERY_URL =
  "https://files.example.test/v1/file-content/delivery/annual-report";
const FIXTURE_TIME = "2026-12-02T11:50:00.000Z";
const PDF_TEXT = "Annual financial statement 2025";
const PDF_FILENAME = "Vyrocni zprava 2025.pdf";

const SESSION_SOURCE: SignedDownloadSource = {
  kind: "request",
  sessionId: "fixture-session",
};

const toolOptions = (
  dependencies: SbirkaFilingDependencies,
  enabledHandlers: readonly RegistryHandler[] = [
    BUSINESS_REGISTRY_DISPATCH.ares,
  ],
) => ({
  enabledHandlers,
  organizationId: toSafeId<"organization">("fixture-org"),
  userId: toSafeId<"user">("fixture-user"),
  scopedDb: scopedDbDouble(async () =>
    panic("Delivery is replaced in these tests"),
  ),
  refRegistry: createChatRefRegistry(),
  downloadSource: SESSION_SOURCE,
  dependencies,
});

const tools = (
  dependencies: SbirkaFilingDependencies,
  enabledHandlers?: readonly RegistryHandler[],
) =>
  createBusinessRegistryFilingTools(toolOptions(dependencies, enabledHandlers));

const reading = (
  fileName: string,
  contentType: "application/pdf" | "application/xhtml+xml",
  bytes: Uint8Array<ArrayBuffer>,
  text: NonNullable<FileDelivery["text"]>,
): SbirkaFilingDependencies => ({
  sbirkaClientForActor: () => ({
    findSubject: async () => Result.ok("10001"),
    listFilings: async () => Result.ok([FILING]),
    resolveFiling: async () =>
      Result.ok({
        id: FILING.id,
        reference: FILING.reference,
        sourceUrl: FILING.sourceUrl,
        attachments: [
          {
            id: `cz-sbirka-attachment:${"1".repeat(64)}`,
            filename: fileName,
            pages: null,
            advertisedSizeBytes: null,
            downloadUrl:
              "https://or.justice.cz/ias/content/download?id=11111111111111111111111111111111",
          },
        ],
      }),
    download: async () =>
      Result.ok({
        bytes,
        contentType,
        filename: fileName,
        sha256: sha256Hex(bytes),
        retrievedAt: FIXTURE_TIME,
      }),
  }),
  storeFileDelivery: async (options) => {
    expect(options).toMatchObject({
      fileName,
      contentType,
      includeText: true,
      source: SESSION_SOURCE,
      sourceUrl: FILING.sourceUrl,
    });
    return Result.ok({
      delivery: {
        fileName: options.fileName,
        contentType: options.contentType,
        sizeBytes: options.bytes.byteLength,
        sha256: sha256Hex(options.bytes),
        downloadUrl: DELIVERY_URL,
        expiresAt: FIXTURE_TIME,
        source_url: FILING.sourceUrl,
        text,
      },
      uploadId: toSafeId<"fileComparisonUpload">(
        "019c4000-0000-7000-8000-000000000001",
      ),
    });
  },
});

const CONTEXT = { emitCustomEvent: () => undefined };

const list = async (dependencies: SbirkaFilingDependencies, ico: string) => {
  const execute =
    tools(dependencies)[LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL]?.execute ??
    panic("Expected an executable filing list tool");
  return await execute({ ico }, CONTEXT);
};

const fetchFiling = async (
  dependencies: SbirkaFilingDependencies,
  filingId: string,
  abortSignal?: AbortSignal,
) => {
  const execute =
    tools(dependencies)[READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL]?.execute ??
    panic("Expected an executable filing fetch tool");
  return await execute(
    { filingId },
    abortSignal === undefined ? CONTEXT : { ...CONTEXT, abortSignal },
  );
};

const ANONYMIZED: ChatThirdPartyBoundary = asTestRaw({ type: "anonymized" });

describe("Czech filing chat tools", () => {
  test("are offered only beside the Czech company register", () => {
    expect(Object.keys(tools({}, [BUSINESS_REGISTRY_DISPATCH.brreg]))).toEqual(
      [],
    );
    expect(Object.keys(tools({})).toSorted()).toEqual([
      LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL,
      READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL,
    ]);
  });

  test("a turn gets them only with the Czech register, raw text and no source scope", () => {
    const offered = (
      options: Partial<
        Parameters<typeof businessRegistryFilingToolsForTurn>[0]
      > = {},
    ) =>
      Object.keys(
        businessRegistryFilingToolsForTurn({
          ...toolOptions({}),
          sourceScopes: [],
          thirdPartyBoundary: { type: "raw" },
          ...options,
        }),
      );
    expect(offered()).toHaveLength(2);
    expect(
      offered({ enabledHandlers: [BUSINESS_REGISTRY_DISPATCH.brreg] }),
    ).toEqual([]);
    expect(offered({ thirdPartyBoundary: ANONYMIZED })).toEqual([]);
    expect(
      offered({ sourceScopes: [{ kind: "registry", registry: "ares" }] }),
    ).toEqual([]);
  });

  test("a stopped turn downloads, scans and stores nothing", async () => {
    const turn = new AbortController();
    const touched: string[] = [];
    const pdf = new TextEncoder().encode("%PDF-1.7\n%%EOF");
    const base = reading(PDF_FILENAME, "application/pdf", pdf, {
      status: "available",
      content: PDF_TEXT,
      nextCursor: null,
    });
    const client =
      base.sbirkaClientForActor ?? panic("Expected a register client");
    const rejection = await rejectionOf(
      fetchFiling(
        {
          sbirkaClientForActor: (options) => {
            const inner = client(options);
            return {
              ...inner,
              resolveFiling: async (filingId) => {
                const resolved = await inner.resolveFiling(filingId);
                turn.abort();
                return resolved;
              },
              download: async (...args) => {
                touched.push("download");
                return await inner.download(...args);
              },
            };
          },
          scanUpload: async () => {
            touched.push("scan");
            return panic("A stopped turn must not scan");
          },
          storeFileDelivery: async () => {
            touched.push("store");
            return panic("A stopped turn must not store");
          },
        },
        FILING.id,
        turn.signal,
      ),
    );
    expect(ChatToolError.is(rejection)).toBe(true);
    expect(touched).toEqual([]);
  });

  test("list a company's filings in the projected shape", async () => {
    const listed = await list(
      { listSbirkaFilings: async () => Result.ok([FILING]) },
      "99000008",
    );
    expect(listed).toEqual({
      filings: [
        {
          id: FILING.id,
          reference: FILING.reference,
          types: FILING.types,
          note: FILING.note,
          createdOn: FILING.createdOn,
          receivedOn: FILING.receivedOn,
          filedOn: FILING.filedOn,
          pages: null,
          hasDigitalCopy: true,
          source_url: FILING.sourceUrl,
        },
      ],
      total: 1,
      nextCursor: null,
    });
  });

  test("fetch a PDF filing with its text window", async () => {
    const pdf = PDF.create();
    pdf.addPage({ width: 612, height: 792 }).drawText(PDF_TEXT, {
      x: 72,
      y: 740,
      size: 18,
      font: StandardFonts.Helvetica,
    });
    const bytes = new Uint8Array(await pdf.save());
    const delivered = await fetchFiling(
      reading(PDF_FILENAME, "application/pdf", bytes, {
        status: "available",
        content: PDF_TEXT,
        nextCursor: null,
      }),
      FILING.id,
    );
    expect(delivered).toMatchObject({
      fileName: PDF_FILENAME,
      downloadUrl: DELIVERY_URL,
      source_url: FILING.sourceUrl,
      text: { status: "available", content: PDF_TEXT },
    });
  });

  test("fetch an XHTML filing without a text layer", async () => {
    const delivered = await fetchFiling(
      reading(
        "99990000LHOTICE00042-2025-12-31-1-cs.xhtml",
        "application/xhtml+xml",
        new TextEncoder().encode(
          '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Výroční zpráva</p></body></html>',
        ),
        { status: "unsupported_format" },
      ),
      FILING.id,
    );
    expect(delivered).toMatchObject({
      downloadUrl: DELIVERY_URL,
      text: { status: "unsupported_format" },
    });
  });

  test("a missing company reads as a not-found envelope the model can act on", async () => {
    const rejection = await rejectionOf(
      list(
        {
          listSbirkaFilings: async () =>
            Result.err(
              new SbirkaCompanyNotFoundError({ message: "No company" }),
            ),
        },
        "99000008",
      ),
    );
    const error = ChatToolError.is(rejection)
      ? rejection
      : panic("Expected a chat tool error");
    expect(error.kind).toBe("not-found");
    expect(JSON.parse(error.message)).toMatchObject({
      error: { code: "company_not_found", hint: expect.any(String) },
    });
  });
});
