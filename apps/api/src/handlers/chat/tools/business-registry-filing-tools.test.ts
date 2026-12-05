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
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  createBusinessRegistryFilingTools,
  LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL,
  READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL,
} from "./business-registry-tools";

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

const tools = (
  dependencies: SbirkaFilingDependencies,
  enabledHandlers: readonly RegistryHandler[] = [
    BUSINESS_REGISTRY_DISPATCH.ares,
  ],
) =>
  createBusinessRegistryFilingTools({
    enabledHandlers,
    organizationId: toSafeId<"organization">("fixture-org"),
    userId: toSafeId<"user">("fixture-user"),
    scopedDb: asTestRaw(() => panic("Delivery is replaced in these tests")),
    refRegistry: createChatRefRegistry(),
    dependencies,
  });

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
) => {
  const execute =
    tools(dependencies)[READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL]?.execute ??
    panic("Expected an executable filing fetch tool");
  return await execute({ filingId }, CONTEXT);
};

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
